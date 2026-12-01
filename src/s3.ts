import {
  S3Client,
  S3ClientConfig,
  PutObjectCommandInput,
  ListObjectsV2Command,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { createReadStream } from "fs";

import type { Config } from "./env.js";
import { formatError } from "./util.js";

export const createS3Client = (config: Config) => {
  const options: S3ClientConfig = {
    region: config.AWS_S3_REGION,
    forcePathStyle: config.AWS_S3_FORCE_PATH_STYLE,
    credentials: {
      accessKeyId: config.AWS_ACCESS_KEY_ID,
      secretAccessKey: config.AWS_SECRET_ACCESS_KEY,
    },
    maxAttempts: 3,
    // Without these the SDK can wait indefinitely on a dead endpoint.
    requestHandler: {
      connectionTimeout: 10_000,
      requestTimeout: 120_000,
    },
  };

  // Newer AWS SDKs add CRC32 checksums to every request by default, which a
  // number of S3-compatible providers reject. Only send them when needed:
  // Object Lock buckets require an integrity checksum on every upload.
  if (!config.SUPPORT_OBJECT_LOCK) {
    options.requestChecksumCalculation = "WHEN_REQUIRED";
    options.responseChecksumValidation = "WHEN_REQUIRED";
  }

  if (config.AWS_S3_ENDPOINT) {
    console.log(`Using custom S3 endpoint: ${config.AWS_S3_ENDPOINT}`);
    options.endpoint = config.AWS_S3_ENDPOINT;
  }

  const client = new S3Client(options);

  if (config.SUPPORT_OBJECT_LOCK) {
    // Multipart uploads with checksums must list each part's checksum in
    // CompleteMultipartUpload. lib-storage takes it from the UploadPart
    // response, but some S3-compatible providers don't echo it back. Fall
    // back to the checksum the SDK computed and sent with the part.
    client.middlewareStack.add(
      (next, context) => async (args) => {
        const result = await next(args);

        if (context.commandName === "UploadPartCommand") {
          const output = result.output as { ChecksumCRC32?: string };
          const headers = (args.request as { headers?: Record<string, string> } | undefined)?.headers;
          const sent = headers?.["x-amz-checksum-crc32"];

          if (!output.ChecksumCRC32 && sent) output.ChecksumCRC32 = sent;
        }

        return result;
      },
      { step: "finalizeRequest", name: "fillMissingPartChecksum" }
    );
  }

  return client;
};

export const objectKey = (config: Config, filename: string) =>
  config.BUCKET_SUBFOLDER ? `${config.BUCKET_SUBFOLDER}/${filename}` : filename;

export const uploadToS3 = async ({
  client,
  config,
  key,
  filePath,
  signal,
}: {
  client: S3Client;
  config: Config;
  key: string;
  filePath: string;
  signal?: AbortSignal;
}) => {
  console.log(`Uploading backup to s3://${config.AWS_S3_BUCKET}/${key} ...`);

  const params: PutObjectCommandInput = {
    Bucket: config.AWS_S3_BUCKET,
    Key: key,
    Body: createReadStream(filePath),
    ContentType: "application/octet-stream",
  };

  if (config.SUPPORT_OBJECT_LOCK) {
    // Applied to the single PUT or to every multipart part.
    params.ChecksumAlgorithm = "CRC32";
  }

  const upload = new Upload({ client, params, queueSize: 4, partSize: 16 * 1024 * 1024 });

  const onAbort = () => void upload.abort().catch(() => undefined);
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await upload.done();
  } catch (error) {
    if (signal?.aborted) throw signal.reason;

    const message = formatError(error);
    const hint = describeS3Error(error);
    throw new Error(`Upload to S3 failed: ${message}${hint ? `\n${hint}` : ""}`);
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }

  console.log("Backup uploaded to S3");
};

const describeS3Error = (error: unknown): string | undefined => {
  const name = (error as { name?: string })?.name ?? "";
  const code = (error as { code?: string })?.code ?? "";

  switch (name || code) {
    case "NoSuchBucket":
      return "Hint: check AWS_S3_BUCKET exists and AWS_S3_REGION / AWS_S3_ENDPOINT point at the right provider.";
    case "InvalidAccessKeyId":
    case "SignatureDoesNotMatch":
      return "Hint: check AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY.";
    case "AccessDenied":
      return "Hint: the access key needs s3:PutObject (and s3:ListBucket + s3:DeleteObject for retention) on this bucket.";
    case "PermanentRedirect":
    case "AuthorizationHeaderMalformed":
      return "Hint: AWS_S3_REGION does not match the bucket's region.";
    case "ENOTFOUND":
    case "ECONNREFUSED":
    case "TimeoutError":
      return "Hint: the S3 endpoint is unreachable. Check AWS_S3_ENDPOINT.";
    case "InvalidRequest":
      return "Hint: if the bucket has Object Lock enabled, set SUPPORT_OBJECT_LOCK=true.";
    default:
      return undefined;
  }
};

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Turn the timestamp embedded in a backup filename back into a Date.
 * Filenames look like `<prefix>-2024-01-31T05-00-00-123Z.dump` (or `.tar.gz`
 * for backups created by older versions of this job).
 */
export const parseBackupTimestamp = (key: string, config: Config): Date | undefined => {
  const pattern = new RegExp(
    `^${escapeRegExp(objectKey(config, config.BACKUP_FILE_PREFIX))}-` +
      `(\\d{4}-\\d{2}-\\d{2})T(\\d{2})-(\\d{2})-(\\d{2})-(\\d{3})Z\\.(?:dump|tar\\.gz)$`
  );

  const match = key.match(pattern);
  if (!match) return undefined;

  const [, date, hh, mm, ss, ms] = match;
  const parsed = new Date(`${date}T${hh}:${mm}:${ss}.${ms}Z`);

  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
};

/**
 * Delete backups older than BACKUP_RETENTION_DAYS. Only objects whose key
 * exactly matches this job's naming scheme are considered, the backup that was
 * just uploaded is never deleted, and failures are reported but never thrown
 * (the backup itself already succeeded).
 */
export const applyRetention = async ({
  client,
  config,
  keepKey,
  now = new Date(),
  signal,
}: {
  client: S3Client;
  config: Config;
  keepKey: string;
  now?: Date;
  signal?: AbortSignal;
}): Promise<{ deleted: string[]; errors: string[] }> => {
  const deleted: string[] = [];
  const errors: string[] = [];

  if (config.BACKUP_RETENTION_DAYS <= 0) return { deleted, errors };

  const cutoff = now.getTime() - config.BACKUP_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  console.log(
    `Applying retention: deleting backups older than ${config.BACKUP_RETENTION_DAYS} day(s) ` +
      `(before ${new Date(cutoff).toISOString()})...`
  );

  const expired: string[] = [];
  let continuationToken: string | undefined;

  try {
    do {
      const page = await client.send(
        new ListObjectsV2Command({
          Bucket: config.AWS_S3_BUCKET,
          Prefix: objectKey(config, `${config.BACKUP_FILE_PREFIX}-`),
          ContinuationToken: continuationToken,
        }),
        { abortSignal: signal }
      );

      for (const object of page.Contents ?? []) {
        if (!object.Key || object.Key === keepKey) continue;

        const timestamp = parseBackupTimestamp(object.Key, config);
        if (timestamp && timestamp.getTime() < cutoff) expired.push(object.Key);
      }

      continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (continuationToken);
  } catch (error) {
    errors.push(`Listing backups failed: ${formatError(error)}`);
    return { deleted, errors };
  }

  // Single-object deletes on purpose: DeleteObjects requires a Content-MD5 /
  // checksum header that several S3-compatible providers handle differently.
  for (const key of expired) {
    try {
      await client.send(new DeleteObjectCommand({ Bucket: config.AWS_S3_BUCKET, Key: key }), {
        abortSignal: signal,
      });
      deleted.push(key);
      console.log(`Deleted expired backup: ${key}`);
    } catch (error) {
      errors.push(`Deleting ${key} failed: ${formatError(error)}`);
    }
  }

  console.log(
    `Retention complete: ${deleted.length} deleted, ${errors.length} failed, ` +
      `${expired.length === 0 ? "nothing to delete" : `${expired.length} expired`}`
  );

  return { deleted, errors };
};
