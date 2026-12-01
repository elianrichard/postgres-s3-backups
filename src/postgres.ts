import { spawn } from "child_process";

import { redact, sleep } from "./util.js";

/** Seconds libpq waits for a TCP connection before giving up (per attempt). */
const CONNECT_TIMEOUT_SECONDS = 10;
/** How long pg_dump waits for table locks before failing instead of hanging. */
const LOCK_WAIT_TIMEOUT = "5min";

type RunResult = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };

/**
 * Run a command without a shell. stdin is closed so nothing can ever block
 * waiting for interactive input (e.g. a password prompt), and the child is
 * killed if the signal aborts.
 */
const run = (command: string, args: string[], signal?: AbortSignal): Promise<RunResult> =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PGCONNECT_TIMEOUT: process.env.PGCONNECT_TIMEOUT ?? String(CONNECT_TIMEOUT_SECONDS),
        PGAPPNAME: process.env.PGAPPNAME ?? "postgres-s3-backups",
      },
    });

    let stdout = "";
    let stderr = "";
    let killTimer: NodeJS.Timeout | undefined;

    child.stdout.on("data", (chunk) => {
      // keep memory bounded; we only ever need the tail of the output
      stdout = (stdout + chunk).slice(-1_000_000);
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-100_000);
    });

    const onAbort = () => {
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 5000);
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (error) => {
      signal?.removeEventListener("abort", onAbort);
      clearTimeout(killTimer);
      reject(
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? new Error(`${command} is not installed or not on PATH`)
          : error
      );
    });

    child.on("close", (code, exitSignal) => {
      signal?.removeEventListener("abort", onAbort);
      clearTimeout(killTimer);

      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }

      resolve({ code, signal: exitSignal, stdout, stderr });
    });
  });

const describeFailure = (what: string, result: RunResult) => {
  const reason = result.signal ? `killed by ${result.signal}` : `exit code ${result.code}`;
  const details = redact(result.stderr.trim() || result.stdout.trim());
  return new Error(`${what} failed (${reason})${details ? `:\n${details}` : ""}`);
};

export const getPgDumpVersion = async () => {
  const result = await run("pg_dump", ["--version"]);
  return result.stdout.trim();
};

/**
 * Wait until the server accepts connections. Railway's private network can
 * take a few seconds to resolve after a container boots, so transient
 * failures are retried until `timeoutSeconds` elapses.
 */
export const waitForDatabase = async (
  databaseUrl: string,
  timeoutSeconds: number,
  signal?: AbortSignal
) => {
  console.log("Checking database is reachable...");

  const deadline = Date.now() + timeoutSeconds * 1000;
  let delay = 1000;
  let last: RunResult | undefined;

  for (let attempt = 1; ; attempt++) {
    last = await run("pg_isready", ["--dbname", databaseUrl, "--timeout", "5"], signal);

    // 0 = accepting connections
    if (last.code === 0) {
      console.log("Database is accepting connections");
      return;
    }

    // 3 = invalid parameters; retrying will never help
    if (last.code === 3) {
      throw describeFailure("Connecting to the database", last);
    }

    if (Date.now() + delay > deadline) break;

    const status = redact(last.stdout.trim() || last.stderr.trim() || `exit code ${last.code}`);
    console.log(`Database not ready yet (attempt ${attempt}: ${status}); retrying in ${delay / 1000}s...`);

    await sleep(delay, signal);
    delay = Math.min(delay * 2, 10_000);
  }

  const status = redact(last.stdout.trim() || last.stderr.trim());
  throw new Error(
    `Database did not accept connections within ${timeoutSeconds}s` +
      (status ? ` (${status})` : "") +
      ". Check BACKUP_DATABASE_URL, that the database is running, and that both services " +
      "are in the same Railway project/environment when using a private (.railway.internal) host."
  );
};

/** Dump the database in pg_dump's compressed custom format. */
export const dumpToFile = async ({
  databaseUrl,
  filePath,
  extraOptions,
  signal,
}: {
  databaseUrl: string;
  filePath: string;
  extraOptions: string[];
  signal?: AbortSignal;
}) => {
  console.log("Dumping database to file...");

  const result = await run(
    "pg_dump",
    [
      "--format=custom",
      "--no-password",
      `--lock-wait-timeout=${LOCK_WAIT_TIMEOUT}`,
      `--file=${filePath}`,
      ...extraOptions,
      "--dbname",
      databaseUrl,
    ],
    signal
  );

  if (result.code !== 0) {
    const error = describeFailure("pg_dump", result);

    if (/server version mismatch/i.test(result.stderr)) {
      error.message +=
        "\n\nThe database server is newer than the pg_dump client in this image. " +
        "Set the PG_VERSION build variable to the server's major version (or newer) and redeploy.";
    }

    throw error;
  }

  // pg_dump may emit warnings while still succeeding; surface them.
  if (result.stderr.trim()) {
    console.warn(`pg_dump warnings:\n${redact(result.stderr.trim())}`);
  }

  console.log("Database dumped to file");
};

/**
 * Ensure the archive is readable by pg_restore and isn't empty, so a corrupt
 * or truncated file is never uploaded (and never triggers retention).
 */
export const verifyArchive = async (filePath: string, signal?: AbortSignal) => {
  const result = await run("pg_restore", ["--list", filePath], signal);

  if (result.code !== 0) {
    throw describeFailure("Verifying backup archive with pg_restore", result);
  }

  const entries = result.stdout.split("\n").filter((line) => line.trim() && !line.startsWith(";"));

  if (entries.length === 0) {
    console.warn("Warning: backup archive contains no objects. Is the database empty?");
  }

  console.log(`Backup archive is valid (${entries.length} TOC entries)`);
};
