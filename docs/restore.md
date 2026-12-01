# Restoring a Postgres backup

Backups are written in the `pg_dump` **custom format** (`.dump`). This format is compressed, can be restored in parallel, and lets you restore single tables or schemas.

## Prerequisites

- `pg_restore` at least as new as the `pg_dump` that created the backup. The image ships PostgreSQL 18 client tools by default. On macOS run `brew install libpq`; on Debian or Ubuntu install `postgresql-client-18` from the [PGDG apt repo](https://www.postgresql.org/download/linux/debian/).
- The connection string of the database to restore into.

## 1. Download the backup

Use your provider's dashboard, or the AWS CLI:

```bash
# AWS S3
aws s3 ls s3://my-bucket/production/
aws s3 cp s3://my-bucket/production/backup-2026-01-31T05-00-00-000Z.dump .

# S3-compatible providers: add --endpoint-url
aws s3 cp --endpoint-url https://<account>.r2.cloudflarestorage.com \
  s3://my-bucket/backup-2026-01-31T05-00-00-000Z.dump .
```

## 2. Inspect it (optional)

```bash
pg_restore --list backup.dump | head -50
```

## 3. Restore

**Into a new, empty database** (safest, and lets you check the data before switching over):

```bash
createdb --maintenance-db "postgresql://user:pass@host:5432/postgres" restored
pg_restore --no-owner --no-acl --jobs 4 \
  --dbname "postgresql://user:pass@host:5432/restored" backup.dump
```

**Over an existing database.** This drops and recreates every object in the backup:

```bash
pg_restore --clean --if-exists --no-owner --no-acl \
  --dbname "postgresql://user:pass@host:5432/railway" backup.dump
```

Notes:

- `--no-owner --no-acl` skip ownership and grants. This is usually what you want when you restore into a different server or user, such as a new Railway Postgres service.
- `--jobs N` restores N tables in parallel. It's much faster for large databases.
- `--exit-on-error` stops at the first error instead of carrying on.

### Restore a single table

```bash
pg_restore --no-owner --data-only --table orders \
  --dbname "postgresql://user:pass@host:5432/railway" backup.dump
```

### Convert to plain SQL

```bash
pg_restore --file backup.sql backup.dump
```

## Restoring on Railway

1. In the Railway dashboard, open your Postgres service → **Variables**, and copy `DATABASE_PUBLIC_URL`. The private `*.railway.internal` URL only works from inside Railway.
2. Run the `pg_restore` command above from your machine with that URL.

For large databases, run the restore from a temporary service in the same Railway project and use the private URL. It's faster and avoids egress costs.

## Older `.tar.gz` backups

Versions before 1.0 produced gzip-compressed tar-format archives. Decompress them first, then restore as normal:

```bash
gunzip -c backup-2024-01-31T05-00-00-000Z.tar.gz > backup.tar
pg_restore --clean --if-exists --no-owner --no-acl --dbname "$DATABASE_URL" backup.tar
```

## Test your backups

Schedule a regular restore drill. Restore the latest backup into a scratch database and run a few sanity checks, such as row counts on your key tables. A backup that has never been restored is untested.
