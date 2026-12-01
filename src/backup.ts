import { mkdtemp, rm, stat } from "fs/promises";
import { filesize } from "filesize";
import path from "path";
import os from "os";

import type { Config } from "./env.js";
import { dumpToFile, verifyArchive, waitForDatabase } from "./postgres.js";
import { applyRetention, createS3Client, objectKey, uploadToS3 } from "./s3.js";

export type BackupResult = {
  key: string;
  size: string;
  warnings: string[];
};

export const backupFilename = (prefix: string, date = new Date()) =>
  `${prefix}-${date.toISOString().replace(/[:.]+/g, "-")}.dump`;

export const backup = async (config: Config, signal: AbortSignal): Promise<BackupResult> => {
  console.log("Initiating DB backup...");

  // A private temp dir per run: no collisions between runs and one rm cleans it all up.
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "pg-backup-"));
  const filename = backupFilename(config.BACKUP_FILE_PREFIX);
  // BACKUP_FILE_PREFIX may contain "/" (acting as a folder in the bucket);
  // keep the local file flat.
  const filePath = path.join(tempDir, filename.replace(/[/\\]/g, "_"));
  const warnings: string[] = [];

  try {
    await waitForDatabase(config.BACKUP_DATABASE_URL, config.DB_READY_TIMEOUT_SECONDS, signal);

    await dumpToFile({
      databaseUrl: config.BACKUP_DATABASE_URL,
      filePath,
      extraOptions: config.pgDumpOptions,
      signal,
    });

    await verifyArchive(filePath, signal);

    const { size: bytes } = await stat(filePath);
    const size = filesize(bytes);
    console.log(`Backup file size: ${size}`);

    const client = createS3Client(config);
    const key = objectKey(config, filename);

    try {
      await uploadToS3({ client, config, key, filePath, signal });

      const retention = await applyRetention({ client, config, keepKey: key, signal });
      for (const error of retention.errors) {
        console.warn(`Retention warning: ${error}`);
        warnings.push(`Retention: ${error}`);
      }
    } finally {
      client.destroy();
    }

    console.log("DB backup complete");
    return { key, size, warnings };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch((error) =>
      console.warn(`Failed to remove temporary files in ${tempDir}: ${error.message}`)
    );
  }
};
