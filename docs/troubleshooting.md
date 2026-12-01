# Troubleshooting

Every failure exits with a non-zero status and logs a message saying what went wrong. Passwords are redacted from the output. If `WEBHOOK_URL` is set, the same message is sent there.

## Configuration errors (at startup)

| Message | Fix |
| --- | --- |
| `Invalid environment variables: - X: Missing value or empty string` | Set the variable `X`. |
| `BACKUP_DATABASE_URL contains an unresolved Railway reference` | The `${{Service.VAR}}` reference points at a service or variable that doesn't exist. Check the spelling and case of the service name. |
| `BACKUP_DATABASE_URL is not a valid URL` | Percent-encode special characters in the password, e.g. `@` → `%40`, `#` → `%23`, `/` → `%2F`, `:` → `%3A`. |
| `AWS_S3_ENDPOINT must be a full URL` | Add the protocol: `https://...` |
| `BACKUP_CRON_SCHEDULE "..." is not a valid cron expression` | Use standard cron syntax, e.g. `0 5 * * *` for 05:00 UTC daily. [crontab.guru](https://crontab.guru) helps. |
| `BACKUP_OPTIONS must not contain "--format..."` | Remove the option. The job always writes custom-format archives. |

## Database errors

**`Database did not accept connections within 60s`**

- Check the host and port in `BACKUP_DATABASE_URL`.
- Private `*.railway.internal` hosts only resolve from services in the **same project and environment**. To reach a database elsewhere, use its public URL (`DATABASE_PUBLIC_URL`).
- If the database is slow to start, for example after a restart or when it wakes from sleep, raise `DB_READY_TIMEOUT_SECONDS`.

**`password authentication failed` / `no password supplied`**

The password is wrong or missing. The job never prompts for a password, so a URL without one fails right away. Older versions waited forever in this case.

**`database "x" does not exist`**

Check the path segment of the URL (`.../railway`).

**`server version mismatch`**

`pg_dump` can only back up servers of its own major version or older. Set the `PG_VERSION` service variable to your server's major version, or newer, and redeploy. Check the server version with `SELECT version();`.

**`pg_dump: error: query failed: ERROR: permission denied for table ...`**

The database user can't read every table. Use a user with read access to everything, or exclude those tables with `BACKUP_OPTIONS="--exclude-table=..."`.

**`could not obtain lock on relation` / `Backup timed out`**

Another transaction held a conflicting lock, such as a long migration or `VACUUM FULL`. `pg_dump` waits up to 5 minutes for locks. Schedule backups away from maintenance windows, or raise `BACKUP_TIMEOUT_MINUTES` for very large databases.

## Storage errors

Each S3 error comes with a hint. The common ones:

| Error | Likely cause |
| --- | --- |
| `NoSuchBucket` | The bucket name is wrong, the bucket doesn't exist, or the endpoint or region points at a different provider or account. |
| `InvalidAccessKeyId` / `SignatureDoesNotMatch` | Wrong credentials, often a stray character from copy and paste. Leading and trailing whitespace and quotes are trimmed automatically. |
| `AccessDenied` | The key lacks `s3:PutObject`, or `s3:ListBucket`/`s3:DeleteObject` when retention is on. |
| `PermanentRedirect` / `AuthorizationHeaderMalformed` | `AWS_S3_REGION` doesn't match the bucket's region. |
| `the request socket did not establish a connection` | The endpoint is unreachable. Check `AWS_S3_ENDPOINT`. |
| `InvalidRequest ... Content-MD5 OR x-amz-checksum` | The bucket has Object Lock. Set `SUPPORT_OBJECT_LOCK=true`. |
| Errors mentioning checksums or `aws-chunked` on an S3-compatible provider | Make sure `SUPPORT_OBJECT_LOCK` is off unless you need it. Some providers don't support the extra checksum headers. |

## A failed run keeps restarting / repeated alerts

A failed run exits with code 1. Railway's default restart policy is *On Failure* (up to 10 restarts), so a bad config or wrong password can cause a burst of reruns. For single-shot cron services, set **Settings → Restart Policy → Never**. The next scheduled run will try again.

## Railway cron runs overlap or are skipped

Railway skips a cron run if the previous one is still running. Every run here has a hard deadline (`BACKUP_TIMEOUT_MINUTES`, default 60), so a stuck run can't block later ones for more than an hour. Make sure the deadline is shorter than your cron interval.

## Getting more detail

- `pg_dump` warnings are always logged, even when the backup succeeds.
- To see what `pg_dump` is doing, add `--verbose` to `BACKUP_OPTIONS`.
