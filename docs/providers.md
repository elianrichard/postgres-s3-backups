# Storage provider setup

Any S3-compatible storage works. Below are the settings for common providers. In every case, create the bucket first. The job does not create buckets.

The access key needs these permissions on the bucket:

- `s3:PutObject` to upload backups. Multipart uploads are used for files over 16 MB.
- `s3:ListBucket` and `s3:DeleteObject` only if `BACKUP_RETENTION_DAYS` is set.

## Amazon S3

| Variable | Value |
| --- | --- |
| `AWS_S3_REGION` | Bucket region, e.g. `eu-west-1` |
| `AWS_S3_ENDPOINT` | *(leave empty)* |

Minimal IAM policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": ["s3:PutObject", "s3:DeleteObject"], "Resource": "arn:aws:s3:::my-bucket/*" },
    { "Effect": "Allow", "Action": ["s3:ListBucket"], "Resource": "arn:aws:s3:::my-bucket" }
  ]
}
```

You can use an S3 lifecycle rule for retention instead of `BACKUP_RETENTION_DAYS`. Lifecycle rules can also move old backups to Glacier.

## Cloudflare R2

| Variable | Value |
| --- | --- |
| `AWS_S3_REGION` | `auto` |
| `AWS_S3_ENDPOINT` | `https://<account-id>.r2.cloudflarestorage.com` |

Create an API token under **R2 → Manage R2 API Tokens** with *Object Read & Write* on the bucket.

## Backblaze B2

| Variable | Value |
| --- | --- |
| `AWS_S3_REGION` | Region from the endpoint, e.g. `us-west-004` |
| `AWS_S3_ENDPOINT` | `https://s3.<region>.backblazeb2.com` |

Use an *application key* that has access to the bucket. The key ID goes in `AWS_ACCESS_KEY_ID`.

## MinIO (self-hosted)

| Variable | Value |
| --- | --- |
| `AWS_S3_REGION` | `us-east-1` (or your configured region) |
| `AWS_S3_ENDPOINT` | `https://minio.example.com` |
| `AWS_S3_FORCE_PATH_STYLE` | `true` |

## DigitalOcean Spaces

| Variable | Value |
| --- | --- |
| `AWS_S3_REGION` | e.g. `nyc3` |
| `AWS_S3_ENDPOINT` | `https://<region>.digitaloceanspaces.com` |

## Wasabi

| Variable | Value |
| --- | --- |
| `AWS_S3_REGION` | e.g. `eu-central-1` |
| `AWS_S3_ENDPOINT` | `https://s3.<region>.wasabisys.com` |

## Hetzner Object Storage

| Variable | Value |
| --- | --- |
| `AWS_S3_REGION` | e.g. `fsn1` |
| `AWS_S3_ENDPOINT` | `https://<location>.your-objectstorage.com` |

## Object Lock (immutable backups)

If the bucket has Object Lock or WORM retention enabled, set `SUPPORT_OBJECT_LOCK=true` so every upload carries the integrity checksum the provider requires.

Retention deletes are refused for locked objects. They are logged and reported to `WEBHOOK_URL` as warnings, and the backup itself still succeeds. In this setup, let the provider's lock period handle expiry and leave `BACKUP_RETENTION_DAYS` unset.
