import { envsafe, str, bool, num } from "envsafe";
import { CronTime } from "cron";

import { addSecret, parseArgs } from "./util.js";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/**
 * Railway (and humans) occasionally leave stray whitespace or wrapping quotes
 * around values pasted into the variables editor. Normalise them up front so
 * `" postgres://..."` or `"'my-bucket'"` don't cause confusing failures later.
 */
const normalizeEnv = (raw: NodeJS.ProcessEnv): Record<string, string> => {
  const out: Record<string, string> = {};

  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;

    let v = value.trim();
    if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.at(-1) === v[0]) {
      v = v.slice(1, -1).trim();
    }

    out[key] = v;
  }

  return out;
};

// Notes on envsafe semantics:
// - With a non-empty `default` and no `allowEmpty`, an empty value falls back
//   to the default (what users expect when a template variable is left blank).
// - `allowEmpty: true` is only used for values whose default is "".
const readEnv = (env: Record<string, string>) =>
  envsafe(
    {
      AWS_ACCESS_KEY_ID: str({ desc: "AWS access key ID." }),
      AWS_SECRET_ACCESS_KEY: str({ desc: "AWS secret access key." }),
      AWS_S3_BUCKET: str({ desc: "Bucket to upload backups to." }),
      AWS_S3_REGION: str({ desc: "Bucket region, use `auto` if unknown." }),
      BACKUP_DATABASE_URL: str({
        desc: "The connection string of the database to backup.",
      }),
      BACKUP_CRON_SCHEDULE: str({
        desc: "The cron schedule to run the backup on.",
        default: "0 5 * * *",
      }),
      AWS_S3_ENDPOINT: str({
        desc: "The S3 custom endpoint you want to use.",
        default: "",
        allowEmpty: true,
      }),
      AWS_S3_FORCE_PATH_STYLE: bool({
        desc: "Use path style for the endpoint instead of the default subdomain style, useful for MinIO",
        default: false,
      }),
      RUN_ON_STARTUP: bool({
        desc: "Run a backup on startup of this application",
        default: false,
      }),
      BACKUP_FILE_PREFIX: str({
        desc: "Prefix to the file name",
        default: "backup",
      }),
      BUCKET_SUBFOLDER: str({
        desc: "A subfolder to place the backup files in",
        default: "",
        allowEmpty: true,
      }),
      SINGLE_SHOT_MODE: bool({
        desc: "Run a single backup on start and exit when completed",
        default: false,
      }),
      SUPPORT_OBJECT_LOCK: bool({
        desc: "Send checksums with uploads so buckets with Object Lock accept them",
        default: false,
      }),
      BACKUP_OPTIONS: str({
        desc: "Extra pg_dump options.",
        default: "",
        allowEmpty: true,
      }),
      BACKUP_RETENTION_DAYS: num({
        desc: "Delete backups older than this many days after a successful backup. 0 disables.",
        default: 0,
      }),
      BACKUP_TIMEOUT_MINUTES: num({
        desc: "Abort a backup run that takes longer than this.",
        default: 60,
      }),
      DB_READY_TIMEOUT_SECONDS: num({
        desc: "How long to wait for the database to accept connections before failing.",
        default: 60,
      }),
      WEBHOOK_URL: str({
        desc: "Slack, Discord or generic webhook notified when a backup fails.",
        default: "",
        allowEmpty: true,
      }),
      WEBHOOK_ON_SUCCESS: bool({
        desc: "Also notify the webhook when a backup succeeds.",
        default: false,
      }),
    },
    {
      env,
      reporter: ({ errors }) => {
        const lines = Object.entries(errors).map(
          ([key, err]) => `  - ${key}: ${err instanceof Error ? err.message : String(err)}`
        );
        throw new ConfigError(`Invalid environment variables:\n${lines.join("\n")}`);
      },
    }
  );

/** pg_dump options this app controls; overriding them would break the backup. */
const RESERVED_PG_DUMP_OPTIONS = [
  ["-f", "--file"],
  ["-d", "--dbname"],
  ["-F", "--format"],
  ["-w", "--no-password"],
  ["-W", "--password"],
];

const validatePgDumpOptions = (options: string[]) => {
  for (const option of options) {
    for (const [short, long] of RESERVED_PG_DUMP_OPTIONS) {
      const isShort = option === short || (option.startsWith(short) && !option.startsWith("--"));
      const isLong = option === long || option.startsWith(`${long}=`);

      if (isShort || isLong) {
        throw new ConfigError(
          `BACKUP_OPTIONS must not contain "${option}": ${long} is managed by the backup job ` +
            `(backups are always written in pg_dump's custom format).`
        );
      }
    }
  }
};

const validateDatabaseUrl = (value: string) => {
  if (value.includes("${{")) {
    throw new ConfigError(
      "BACKUP_DATABASE_URL contains an unresolved Railway reference (\"${{...}}\"). " +
        "Check the referenced service and variable name, e.g. ${{Postgres.DATABASE_URL}}."
    );
  }

  // libpq also accepts "host=... dbname=..." keyword strings; let pg_dump validate those.
  if (!/^postgres(ql)?:\/\//i.test(value)) {
    if (/^\w+\s*=/.test(value)) return;

    throw new ConfigError(
      "BACKUP_DATABASE_URL must be a postgres:// or postgresql:// connection string " +
        "(or a libpq keyword/value string)."
    );
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(
      "BACKUP_DATABASE_URL is not a valid URL. If the password contains special characters " +
        "such as @ : / ? # make sure they are percent-encoded."
    );
  }

  if (!url.hostname && !url.searchParams.get("host")) {
    throw new ConfigError("BACKUP_DATABASE_URL is missing a host.");
  }

  addSecret(url.password);
  try {
    addSecret(decodeURIComponent(url.password));
  } catch {
    // password isn't valid percent-encoding; the raw form is already registered
  }

  if (!url.password) {
    console.warn(
      "Warning: BACKUP_DATABASE_URL has no password. The backup will fail unless the " +
        "server allows passwordless access (pg_dump never prompts for one)."
    );
  }
};

const validateEndpoint = (value: string) => {
  if (!value) return;

  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error();
  } catch {
    throw new ConfigError(
      `AWS_S3_ENDPOINT must be a full URL including the protocol, e.g. https://${value.replace(/^\w+:\/\//, "")}`
    );
  }
};

const validateWebhook = (value: string) => {
  if (!value) return;

  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error();
  } catch {
    throw new ConfigError("WEBHOOK_URL must be a valid http(s) URL.");
  }
};

const validateCron = (value: string) => {
  try {
    new CronTime(value);
  } catch (error) {
    throw new ConfigError(
      `BACKUP_CRON_SCHEDULE "${value}" is not a valid cron expression ` +
        `(${error instanceof Error ? error.message : error}).`
    );
  }
};

export const loadConfig = (rawEnv: NodeJS.ProcessEnv = process.env) => {
  const env = readEnv(normalizeEnv(rawEnv));

  addSecret(env.AWS_SECRET_ACCESS_KEY);
  addSecret(env.WEBHOOK_URL);

  validateDatabaseUrl(env.BACKUP_DATABASE_URL);
  validateEndpoint(env.AWS_S3_ENDPOINT);
  validateWebhook(env.WEBHOOK_URL);

  if (!env.SINGLE_SHOT_MODE) validateCron(env.BACKUP_CRON_SCHEDULE);

  let pgDumpOptions: string[];
  try {
    pgDumpOptions = parseArgs(env.BACKUP_OPTIONS);
  } catch (error) {
    throw new ConfigError(`BACKUP_OPTIONS could not be parsed: ${(error as Error).message}`);
  }
  validatePgDumpOptions(pgDumpOptions);

  if (env.BACKUP_RETENTION_DAYS < 0 || !Number.isFinite(env.BACKUP_RETENTION_DAYS)) {
    throw new ConfigError("BACKUP_RETENTION_DAYS must be 0 (disabled) or a positive number.");
  }

  if (env.BACKUP_TIMEOUT_MINUTES <= 0 || !Number.isFinite(env.BACKUP_TIMEOUT_MINUTES)) {
    throw new ConfigError("BACKUP_TIMEOUT_MINUTES must be a positive number.");
  }

  if (env.DB_READY_TIMEOUT_SECONDS < 0 || !Number.isFinite(env.DB_READY_TIMEOUT_SECONDS)) {
    throw new ConfigError("DB_READY_TIMEOUT_SECONDS must be 0 or a positive number.");
  }

  return {
    ...env,
    BUCKET_SUBFOLDER: env.BUCKET_SUBFOLDER.replace(/^\/+|\/+$/g, ""),
    pgDumpOptions,
  };
};

export type Config = ReturnType<typeof loadConfig>;
