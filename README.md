# Postgres S3 Backups

**Automated PostgreSQL backups to Amazon S3, Cloudflare R2, Backblaze B2, MinIO or any S3-compatible storage. Deploys in one click on Railway.**

[![Deploy on Railway](https://railway.app/button.svg)](https://railway.app/new/template/I4zGrH)

A small Node.js service that runs `pg_dump` on a schedule, checks the archive, uploads it to your bucket, deletes old backups and tells you when something breaks. It runs as a Railway cron job or as a long-running service with its own schedule.

## Features

- **Scheduled backups.** Use Railway's native cron, or the built-in scheduler.
- **Any S3-compatible storage.** Works with AWS S3, Cloudflare R2, Backblaze B2, MinIO, DigitalOcean Spaces, Wasabi, Hetzner and others. See the [provider guide](docs/providers.md).
- **Compressed, restorable archives.** Backups use the `pg_dump` custom format (`.dump`). Each one is checked with `pg_restore --list` before upload.
- **Retention.** Backups older than `BACKUP_RETENTION_DAYS` are deleted automatically.
- **Failure alerts.** Slack, Discord or any JSON webhook.
- **No silent hangs.** It never prompts for a password, uses connection and lock timeouts, and enforces a hard per-run deadline. A broken run fails fast, so it never blocks your next scheduled backup.
- **Clear errors.** A bad config is caught at startup with a message that says what to fix. Passwords are redacted from logs and alerts.
- **Object Lock support** for immutable, ransomware-resistant backups.

## Quick start (Railway)

1. Click **Deploy on Railway** above. You can also add this repo to an existing project as a new service.
2. Set the required variables:
   - `BACKUP_DATABASE_URL`: use a reference variable such as `${{Postgres.DATABASE_URL}}`
   - `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_S3_BUCKET`, `AWS_S3_REGION`
   - `AWS_S3_ENDPOINT` if you're not on AWS
3. Pick a scheduling mode:

   **Recommended: Railway cron.** Set `SINGLE_SHOT_MODE=true`. Then, in the service **Settings → Cron Schedule**, enter a schedule such as `0 5 * * *`. Railway starts the container on that schedule, the backup runs once and the container exits, so you only pay while it runs. Railway cron schedules are in UTC and runs must be at least 5 minutes apart. Also set **Settings → Restart Policy** to **Never**. Otherwise a failed run (exit code 1) can be restarted up to 10 times, and each restart sends another alert.

   **Built-in scheduler.** Leave `SINGLE_SHOT_MODE` unset and set `BACKUP_CRON_SCHEDULE`. The container stays up and backs up on that schedule.

4. Optional: set `BACKUP_RETENTION_DAYS=30` and `WEBHOOK_URL` so old backups are cleaned up and you hear about failures.
5. Deploy and check the logs for `DB backup complete`.

> **Tip:** run the first backup by hand to check your setup. With Railway cron, trigger the service manually. With the built-in scheduler, set `RUN_ON_STARTUP=true`.

## Configuration

All settings are environment variables. [`.env.example`](.env.example) lists every variable with an example value. Copy it as a starting point for local runs, or use it as a checklist when you set variables in Railway.

### Required

| Variable | Description |
| --- | --- |
| `BACKUP_DATABASE_URL` | Connection string of the database to back up, e.g. `postgresql://user:pass@host:5432/db`. Percent-encode special characters in the password. |
| `AWS_ACCESS_KEY_ID` | Access key ID. |
| `AWS_SECRET_ACCESS_KEY` | Secret access key (some providers call it an application key). |
| `AWS_S3_BUCKET` | Bucket name. The bucket must already exist. |
| `AWS_S3_REGION` | Bucket region, e.g. `us-east-1`. Use `auto` for Cloudflare R2. |

### Storage

| Variable | Default | Description |
| --- | --- | --- |
| `AWS_S3_ENDPOINT` | | Custom endpoint for S3-compatible providers, e.g. `https://<account>.r2.cloudflarestorage.com`. Must include `https://`. |
| `AWS_S3_FORCE_PATH_STYLE` | `false` | Use path-style URLs. Needed for MinIO and some self-hosted providers. |
| `BUCKET_SUBFOLDER` | | Folder (key prefix) to store backups in, e.g. `production/postgres`. |
| `BACKUP_FILE_PREFIX` | `backup` | File name prefix. Files are named `<prefix>-<ISO timestamp>.dump`. |
| `SUPPORT_OBJECT_LOCK` | `false` | Send CRC32 checksums with uploads. Required for buckets with Object Lock enabled. |

### Scheduling

| Variable | Default | Description |
| --- | --- | --- |
| `SINGLE_SHOT_MODE` | `false` | Run one backup and exit. Use this with Railway's native cron schedule. |
| `BACKUP_CRON_SCHEDULE` | `0 5 * * *` | Cron expression (UTC) for the built-in scheduler. Ignored in single-shot mode. |
| `RUN_ON_STARTUP` | `false` | Built-in scheduler only: also run a backup as soon as the service starts. |

### Retention, timeouts and alerts

| Variable | Default | Description |
| --- | --- | --- |
| `BACKUP_RETENTION_DAYS` | `0` (off) | After a successful backup, delete backups older than this many days. Only files matching this job's naming scheme in `BUCKET_SUBFOLDER` are ever deleted, and the newest backup is always kept. |
| `BACKUP_TIMEOUT_MINUTES` | `60` | Abort a run that takes longer than this. Raise it for very large databases. |
| `DB_READY_TIMEOUT_SECONDS` | `60` | How long to keep retrying while the database is unreachable before failing. |
| `WEBHOOK_URL` | | Notified when a backup fails. Slack and Discord webhook URLs are detected automatically. Any other URL gets a JSON `POST` (see [alerts](#alerts)). |
| `WEBHOOK_ON_SUCCESS` | `false` | Also notify on every successful backup. |

### pg_dump

| Variable | Default | Description |
| --- | --- | --- |
| `BACKUP_OPTIONS` | | Extra [`pg_dump` options](https://www.postgresql.org/docs/current/app-pgdump.html), e.g. `--exclude-table='audit_*' --no-owner`. Shell-style quoting is supported. `--format`, `--file` and `--dbname` are managed by the job and can't be overridden. |

### Build-time variables

These are Docker build arguments. Railway passes service variables with the same name to the build.

| Variable | Default | Description |
| --- | --- | --- |
| `PG_VERSION` | `18` | Major version of the PostgreSQL client tools. It must be **the same as or newer than** your database server's version. The default backs up Postgres 9.2–18, including 17, so most setups don't need to set it. |
| `NODE_VERSION` | `26` | Node.js version of the image. |

## Restoring a backup

```bash
# 1. Download the backup (or use your provider's dashboard)
aws s3 cp s3://my-bucket/backup-2026-01-31T05-00-00-000Z.dump .

# 2. Restore it into an empty or existing database
pg_restore --clean --if-exists --no-owner --no-acl \
  --dbname "postgresql://user:pass@host:5432/db" \
  backup-2026-01-31T05-00-00-000Z.dump
```

Your local `pg_restore` must be at least as new as the `pg_dump` that created the backup. See the [restore guide](docs/restore.md) for parallel restores, restoring single tables, restoring on Railway and restoring older `.tar.gz` backups.

**Test your restores regularly.** A backup you have never restored is only a hope.

## Alerts

`WEBHOOK_URL` accepts:

- **Slack** incoming webhooks (`https://hooks.slack.com/...`)
- **Discord** webhooks (`https://discord.com/api/webhooks/...`)
- **Anything else.** It receives a JSON `POST` with a `text` field, which works out of the box with Mattermost, Google Chat and Rocket.Chat. The body also includes structured fields:

```json
{
  "text": "🚨 *Postgres backup FAILED* — db.railway.internal:5432/railway ...",
  "event": "backup.failure",
  "status": "failure",
  "message": "pg_dump failed (exit code 1): ...",
  "database": "db.railway.internal:5432/railway",
  "durationMs": 1234,
  "timestamp": "2026-01-31T05:00:01.234Z"
}
```

A successful backup also sends an alert when retention cleanup had problems, for example when deletes are blocked by Object Lock.

## Troubleshooting

The most common problems and fixes are in [docs/troubleshooting.md](docs/troubleshooting.md). Quick hits:

- **`server version mismatch`**: the database is newer than the image's `pg_dump`. Set `PG_VERSION` to the server's major version and redeploy.
- **`Database did not accept connections within 60s`**: the URL, host or network is wrong. Private `*.railway.internal` hosts only resolve from services in the same project and environment.
- **`password authentication failed`**: check the password in `BACKUP_DATABASE_URL`, and percent-encode special characters.
- **`Backup timed out`**: the database is large or a table lock blocked `pg_dump`. Raise `BACKUP_TIMEOUT_MINUTES`.

## Upgrading from earlier versions

- Backups are now `.dump` files (`pg_dump` custom format) instead of `.tar.gz`. Restore them with `pg_restore` directly. Old `.tar.gz` backups still restore as described in the [restore guide](docs/restore.md), and retention cleans them up too.
- `BACKUP_OPTIONS` may no longer contain `--format`, `--file` or `--dbname`.
- With the built-in scheduler, a failed backup no longer crashes the service. It is logged, sent to `WEBHOOK_URL`, and the next scheduled run proceeds as normal.
- The default PostgreSQL client is now 18, which can back up any server from 9.2 to 18.

## Running locally

```bash
cp .env.example .env   # then fill it in
npm install
npm run build
node --env-file=.env dist/index.js
```

You need `pg_dump`, `pg_isready` and `pg_restore` on your `PATH`, or use Docker:

```bash
docker build -t postgres-s3-backups .
docker run --rm --env-file .env postgres-s3-backups
```

## Contributing

Issues and pull requests are welcome. Run `npm run build` before you open a PR.

## License

MIT
