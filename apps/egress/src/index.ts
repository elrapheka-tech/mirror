// SPDX-License-Identifier: Apache-2.0
// Purpose: recording lifecycle after a session stops: per-person files, a queued room file, then upload and delete.
export { loadEgressConfig, type ComposeMode, type EgressConfig, type S3Config } from './config.ts';
export { inWindow, startComposeQueue, type ComposeQueue, type ComposeQueueOptions } from './compose-queue.ts';
export { freeBytes } from './disk.ts';
export {
  composeRoom,
  finalizeRoom,
  recoverIncompleteRooms,
  readManifest,
  writeManifest,
  type ComposeJob,
  type FinalizeInput,
  type Manifest,
  type ManifestFile,
} from './finalize.ts';
export { runCleanup, type CleanupOptions, type CleanupResult, type Uploader } from './cleanup.ts';
export { createS3Uploader } from './s3.ts';
export { startCleanupScheduler, type SchedulerOptions } from './scheduler.ts';
