// SPDX-License-Identifier: Apache-2.0
// Purpose: recording lifecycle after a session stops: per-person files, a queued room file, then upload and delete.
export { loadEgressConfig, type ComposeMode, type EgressConfig, type S3Config } from './config.ts';
export {
  CHUNK_SECONDS,
  DEFAULT_NOTES_MODELS,
  DEFAULT_TRANSCRIBE_MODELS,
  KEYLESS_PROVIDERS,
  needsWav,
  NOTES_PROVIDERS,
  TRANSCRIBE_PROVIDERS,
  transcribe,
  writeNotes,
  type NotesProvider,
  type ProviderConfig,
  type Segment,
  type TranscribeProvider,
} from './ai.ts';
export {
  startTranscribeQueue,
  transcriptText,
  type AiSettings,
  type TranscribeQueue,
  type TranscriptLine,
} from './transcribe-queue.ts';
export { inWindow, startComposeQueue, type ComposeQueue, type ComposeQueueOptions } from './compose-queue.ts';
export { freeBytes } from './disk.ts';
export {
  composeRoom,
  finalizeRoom,
  updateManifest,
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
