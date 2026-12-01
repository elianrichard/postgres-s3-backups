import { CronJob } from "cron";

import { backup } from "./backup.js";
import { ConfigError, loadConfig, type Config } from "./env.js";
import { notify } from "./notify.js";
import { getPgDumpVersion } from "./postgres.js";
import { formatDuration, formatError, redact } from "./util.js";

console.log(`Node.js ${process.version}`);

let config: Config;
try {
  config = loadConfig();
} catch (error) {
  const message = error instanceof ConfigError ? error.message : formatError(error);
  console.error(`Configuration error: ${message}`);
  await notify(process.env.WEBHOOK_URL?.trim(), {
    status: "failure",
    message: `Configuration error: ${message}`,
  });
  process.exit(1);
}

/** "host/dbname" for logs and notifications; never includes credentials. */
const databaseLabel = (() => {
  try {
    const url = new URL(config.BACKUP_DATABASE_URL);
    return `${url.hostname}${url.port ? `:${url.port}` : ""}${url.pathname}`;
  } catch {
    return "database";
  }
})();

try {
  console.log(await getPgDumpVersion());
} catch (error) {
  console.error(formatError(error));
  process.exit(1);
}

console.log(
  [
    `Database: ${databaseLabel}`,
    `Destination: s3://${config.AWS_S3_BUCKET}/${config.BUCKET_SUBFOLDER ? `${config.BUCKET_SUBFOLDER}/` : ""}`,
    `Mode: ${config.SINGLE_SHOT_MODE ? "single shot" : `cron (${config.BACKUP_CRON_SCHEDULE}, UTC)`}`,
    `Retention: ${config.BACKUP_RETENTION_DAYS > 0 ? `${config.BACKUP_RETENTION_DAYS} day(s)` : "disabled"}`,
    `Timeout: ${config.BACKUP_TIMEOUT_MINUTES} minute(s)`,
    `Webhook: ${config.WEBHOOK_URL ? "enabled" : "disabled"}`,
  ].join(" | ")
);

let current: { controller: AbortController; done: Promise<boolean> } | undefined;

const runBackup = async (): Promise<boolean> => {
  if (current) {
    console.warn("Previous backup is still running; skipping this run.");
    return false;
  }

  const controller = new AbortController();
  const timeoutMs = config.BACKUP_TIMEOUT_MINUTES * 60 * 1000;
  const timer = setTimeout(
    () =>
      controller.abort(
        new Error(
          `Backup timed out after ${config.BACKUP_TIMEOUT_MINUTES} minute(s) and was aborted. ` +
            "Increase BACKUP_TIMEOUT_MINUTES if your database legitimately takes longer."
        )
      ),
    timeoutMs
  );

  const started = Date.now();

  const done = (async () => {
    try {
      const result = await backup(config, controller.signal);
      const durationMs = Date.now() - started;
      console.log(`Backup finished in ${formatDuration(durationMs)}`);

      if (config.WEBHOOK_ON_SUCCESS || result.warnings.length > 0) {
        await notify(config.WEBHOOK_URL, {
          status: "success",
          message: result.warnings.length
            ? "Backup uploaded, but with warnings."
            : "Backup uploaded successfully.",
          database: databaseLabel,
          key: result.key,
          size: result.size,
          durationMs,
          warnings: result.warnings,
        });
      }

      return true;
    } catch (error) {
      const message = formatError(error);
      const durationMs = Date.now() - started;
      console.error(`Backup failed after ${formatDuration(durationMs)}:\n${message}`);

      await notify(config.WEBHOOK_URL, {
        status: "failure",
        message,
        database: databaseLabel,
        durationMs,
      });

      return false;
    } finally {
      clearTimeout(timer);
    }
  })();

  current = { controller, done };
  try {
    return await done;
  } finally {
    current = undefined;
  }
};

const shutdown = async (signal: NodeJS.Signals) => {
  console.log(`Received ${signal}, shutting down...`);

  if (current) {
    current.controller.abort(new Error(`Backup interrupted by ${signal}`));
    // give the run a moment to kill pg_dump, abort the upload and clean up
    await Promise.race([current.done, new Promise((r) => setTimeout(r, 10_000))]);
  }

  process.exit(signal === "SIGINT" ? 130 : 143);
};

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

process.on("unhandledRejection", (reason) => {
  console.error(`Unhandled rejection: ${formatError(reason)}`);
});

if (config.SINGLE_SHOT_MODE) {
  console.log("Single shot mode: running one backup, then exiting.");
  const ok = await runBackup();
  // Exit explicitly so lingering sockets can never keep a Railway cron run alive.
  process.exit(ok ? 0 : 1);
}

if (config.RUN_ON_STARTUP) {
  console.log("Running backup on startup...");
  await runBackup();
}

const job = CronJob.from({
  cronTime: config.BACKUP_CRON_SCHEDULE,
  onTick: async () => {
    await runBackup();
    console.log(`Next backup scheduled for ${job.nextDate().toISO()}`);
  },
  start: true,
  timeZone: "UTC",
  waitForCompletion: true,
  errorHandler: (error) => console.error(`Cron error: ${redact(String(error))}`),
});

console.log(`Backup cron scheduled. Next backup at ${job.nextDate().toISO()}`);
