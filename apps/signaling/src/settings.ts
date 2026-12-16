// SPDX-License-Identifier: Apache-2.0
// Admin-editable runtime settings, persisted to a JSON file so they survive restarts.
// The file holds AI provider keys, so it is written readable by the server user only.
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  DEFAULT_NOTES_MODELS,
  DEFAULT_TRANSCRIBE_MODELS,
  KEYLESS_PROVIDERS,
  NOTES_PROVIDERS,
  TRANSCRIBE_PROVIDERS,
  type AiSettings,
  type NotesProvider,
  type TranscribeProvider,
} from '@mirror/egress';

export interface AiProviderSetting {
  provider: string;
  /** Empty means the provider's default model. */
  model: string;
  apiKey: string;
  /** Optional ISO 639-1 hint for transcription. */
  language: string;
  /** Server address for a self-hosted provider; empty otherwise. */
  baseUrl?: string;
}

export interface Settings {
  /** Whether participants may start recording. Recordings already running are not stopped. */
  recordingEnabled: boolean;
  /** Null turns the step off. Notes need transcription. */
  ai: { transcribe: AiProviderSetting | null; notes: AiProviderSetting | null };
}

/** What browsers see: everything except the keys. */
export interface PublicSettings {
  recordingEnabled: boolean;
  ai: {
    transcribe: (Omit<AiProviderSetting, 'apiKey'> & { hasKey: boolean; hasPassword: boolean }) | null;
    notes: (Omit<AiProviderSetting, 'apiKey'> & { hasKey: boolean; hasPassword: boolean }) | null;
  };
}

/** A partial change. For a provider: null turns it off; apiKey left out keeps the saved key. */
export interface SettingsPatch {
  recordingEnabled?: boolean;
  ai?: {
    transcribe?: Partial<AiProviderSetting> | null;
    notes?: Partial<AiProviderSetting> | null;
  };
}

function hide(p: AiProviderSetting | null) {
  if (!p) return null;
  const { apiKey, ...rest } = p;
  let hasPassword = false;
  if (rest.baseUrl) {
    // A password in the address is as secret as a key; the user name may stay.
    const u = new URL(rest.baseUrl);
    hasPassword = Boolean(u.password);
    u.password = '';
    rest.baseUrl = u.toString().replace(/\/$/, '');
  }
  return { ...rest, hasKey: Boolean(apiKey), hasPassword };
}

function cleanBaseUrl(raw: string, saved: string | undefined): string {
  const value = raw.trim();
  if (!value) throw new Error('enter the address of your Whisper server, such as https://whisper.example.com');
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new Error('the Whisper server address must be a full URL, such as https://whisper.example.com');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('the Whisper server address must start with https://');
  // The browser never sees a saved password, so an address with the same user and no password keeps it.
  if (saved && u.username && !u.password) {
    const old = new URL(saved);
    if (old.username === u.username && old.host === u.host) u.password = old.password;
  }
  u.search = '';
  u.hash = '';
  return u.toString().replace(/\/$/, '');
}

function cleanProvider(
  kind: 'transcription' | 'notes',
  allowed: readonly string[],
  next: Partial<AiProviderSetting>,
  saved: AiProviderSetting | null,
  fallbackKey: (provider: string) => string,
): AiProviderSetting {
  const provider = String(next.provider ?? saved?.provider ?? '');
  if (!allowed.includes(provider)) {
    throw new Error(`${kind} provider must be one of ${allowed.join(', ')}`);
  }
  const sameProvider = saved?.provider === provider;
  const apiKey =
    next.apiKey !== undefined ? String(next.apiKey).trim() : sameProvider ? saved!.apiKey : fallbackKey(provider);
  const keyless = KEYLESS_PROVIDERS.includes(provider);
  if (!apiKey && !keyless) throw new Error(`an API key is required for ${kind} with ${provider}`);
  const baseUrl = keyless
    ? cleanBaseUrl(String(next.baseUrl ?? (sameProvider ? saved!.baseUrl : '') ?? ''), sameProvider ? saved!.baseUrl : undefined)
    : undefined;
  const language = String(next.language ?? (sameProvider ? saved!.language : '') ?? '').trim().toLowerCase();
  if (language && !/^[a-z]{2,3}$/.test(language)) throw new Error('language must be a two-letter code such as "en"');
  return {
    provider,
    model: String(next.model ?? (sameProvider ? saved!.model : '') ?? '').trim(),
    apiKey,
    language,
    ...(baseUrl ? { baseUrl } : {}),
  };
}

export class SettingsStore {
  private file: string;
  private current: Settings;

  constructor(file: string, defaults: Settings) {
    this.file = file;
    this.current = structuredClone(defaults);
  }

  /** Loads the saved file; missing file means "use the env defaults". */
  async load(): Promise<void> {
    try {
      const saved = JSON.parse(await readFile(this.file, 'utf8')) as Partial<Settings>;
      if (typeof saved.recordingEnabled === 'boolean') this.current.recordingEnabled = saved.recordingEnabled;
      if (saved.ai && typeof saved.ai === 'object') {
        if ('transcribe' in saved.ai) this.current.ai.transcribe = saved.ai.transcribe ?? null;
        if ('notes' in saved.ai) this.current.ai.notes = saved.ai.notes ?? null;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`[signaling] ignoring unreadable settings file ${this.file}: ${(err as Error).message}`);
      }
    }
  }

  get(): Settings {
    return structuredClone(this.current);
  }

  public(): PublicSettings {
    return {
      recordingEnabled: this.current.recordingEnabled,
      ai: { transcribe: hide(this.current.ai.transcribe), notes: hide(this.current.ai.notes) },
    };
  }

  /** Provider settings with default models filled in, as the AI queue uses them. */
  resolvedAi(): AiSettings {
    const { transcribe, notes } = this.current.ai;
    return {
      transcribe: transcribe
        ? {
            provider: transcribe.provider as TranscribeProvider,
            model: transcribe.model || DEFAULT_TRANSCRIBE_MODELS[transcribe.provider as TranscribeProvider],
            apiKey: transcribe.apiKey,
            language: transcribe.language || undefined,
            baseUrl: transcribe.baseUrl || undefined,
          }
        : null,
      // Notes are written from the transcript, so they only run when transcription is on.
      notes:
        transcribe && notes
          ? {
              provider: notes.provider as NotesProvider,
              model: notes.model || DEFAULT_NOTES_MODELS[notes.provider as NotesProvider],
              apiKey: notes.apiKey,
            }
          : null,
    };
  }

  async update(patch: SettingsPatch): Promise<Settings> {
    const next = structuredClone(this.current);
    if (patch.recordingEnabled !== undefined) {
      if (typeof patch.recordingEnabled !== 'boolean') throw new Error('recordingEnabled must be a boolean');
      next.recordingEnabled = patch.recordingEnabled;
    }
    if (patch.ai) {
      if (patch.ai.transcribe !== undefined) {
        next.ai.transcribe =
          patch.ai.transcribe === null
            ? null
            : cleanProvider('transcription', TRANSCRIBE_PROVIDERS, patch.ai.transcribe, this.current.ai.transcribe, () => '');
      }
      if (patch.ai.notes !== undefined) {
        // Notes with the same provider as transcription may reuse its key.
        const transcribeKey = (provider: string) =>
          next.ai.transcribe?.provider === provider ? next.ai.transcribe.apiKey : '';
        next.ai.notes =
          patch.ai.notes === null
            ? null
            : cleanProvider('notes', NOTES_PROVIDERS, patch.ai.notes, this.current.ai.notes, transcribeKey);
      }
    }
    await mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    await rename(tmp, this.file);
    await chmod(this.file, 0o600).catch(() => undefined);
    this.current = next;
    return this.get();
  }
}
