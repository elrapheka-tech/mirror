// SPDX-License-Identifier: Apache-2.0
// AI providers for recordings: speech-to-text, and meeting notes written from the transcript.
//
// Transcription goes to providers with an audio API: OpenAI, Gemini, Grok (xAI), Mistral, and
// MiniMax, or a self-hosted whisper.cpp server. The Claude API has no audio input, so Anthropic
// is offered for notes only. Each adapter returns timed segments; callers add the offset of the
// chunk within the recording.
import Anthropic from '@anthropic-ai/sdk';

export const TRANSCRIBE_PROVIDERS = ['openai', 'gemini', 'xai', 'mistral', 'minimax', 'whisper'] as const;
export const NOTES_PROVIDERS = ['openai', 'gemini', 'xai', 'mistral', 'minimax', 'anthropic'] as const;
export type TranscribeProvider = (typeof TRANSCRIBE_PROVIDERS)[number];
export type NotesProvider = (typeof NOTES_PROVIDERS)[number];

/** Models used when an admin leaves the model blank. Providers rename models; any of these can be overridden. */
export const DEFAULT_TRANSCRIBE_MODELS: Record<TranscribeProvider, string> = {
  // whisper-1 is the OpenAI model that returns segment timestamps.
  openai: 'whisper-1',
  gemini: 'gemini-flash-latest',
  xai: 'grok-voice-transcribe-2.0',
  mistral: 'voxtral-mini-transcribe-3',
  minimax: 'asr-1.0',
  // whisper.cpp serves whichever model it was started with; this is only a label.
  whisper: 'whisper.cpp',
};
export const DEFAULT_NOTES_MODELS: Record<NotesProvider, string> = {
  openai: 'gpt-5-mini',
  gemini: 'gemini-flash-latest',
  xai: 'grok-4',
  mistral: 'mistral-medium-latest',
  minimax: 'MiniMax-M2',
  anthropic: 'claude-opus-5-5',
};

/** Longest audio sent in one request. MiniMax caps a request at 500 s; 8 minutes suits every provider. */
export const CHUNK_SECONDS = 480;

export interface ProviderConfig<P extends string> {
  provider: P;
  model: string;
  apiKey: string;
  /** Optional ISO 639-1 hint, e.g. "en". */
  language?: string;
  /** Server address, for self-hosted providers. May carry user:password for basic auth. */
  baseUrl?: string;
}

/** Self-hosted providers that need no key. */
export const KEYLESS_PROVIDERS: readonly string[] = ['whisper'];

/**
 * whisper.cpp only reads 16 kHz WAV unless its server runs with --convert, so audio for it is
 * decoded first. Decoding Opus is cheap next to the transcription itself.
 */
export function needsWav(provider: TranscribeProvider): boolean {
  return provider === 'whisper';
}

/** Splits user:password out of a URL, since fetch refuses URLs that carry credentials. */
export function serverUrl(baseUrl: string, pathname: string): { url: string; headers: Record<string, string> } {
  const u = new URL(baseUrl);
  const headers: Record<string, string> = {};
  if (u.username || u.password) {
    const pair = `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`;
    headers.authorization = `Basic ${Buffer.from(pair).toString('base64')}`;
    u.username = '';
    u.password = '';
  }
  u.pathname = u.pathname.replace(/\/+$/, '') + pathname;
  return { url: u.toString(), headers };
}

/** Whisper's stand-ins for silence and noise, which are not speech. */
const NON_SPEECH = /^[\s.]*(\[[^\]]*\]|\([^)]*\)|\*[^*]*\*)?[\s.]*$/;

export interface Segment {
  /** Seconds from the start of the audio sent. */
  start: number;
  end: number;
  text: string;
}

export interface AudioInput {
  data: Buffer;
  /** File name with extension; several APIs detect the format from it. */
  name: string;
  mime: string;
  durationSec: number;
}

const TIMEOUT_MS = 10 * 60_000;

async function request(url: string, init: RequestInit, what: string): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
        continue;
      }
      throw new Error(`${what}: ${(err as Error).message}`);
    }
    if (res.ok) return res;
    // Rate limits and server errors are worth a retry; anything else is a configuration problem.
    if ((res.status === 429 || res.status >= 500) && attempt < 2) {
      const wait = Number(res.headers.get('retry-after')) * 1000 || 3000 * (attempt + 1);
      await new Promise((r) => setTimeout(r, Math.min(wait, 60_000)));
      continue;
    }
    const body = (await res.text().catch(() => '')).slice(0, 300).replace(/\s+/g, ' ');
    throw new Error(`${what} returned ${res.status}${body ? `: ${body}` : ''}`);
  }
}

function form(fields: Record<string, string | undefined>, audio: AudioInput): FormData {
  const fd = new FormData();
  for (const [key, value] of Object.entries(fields)) if (value) fd.append(key, value);
  // xAI requires the file part to come last; it does no harm elsewhere.
  fd.append('file', new Blob([new Uint8Array(audio.data)], { type: audio.mime }), audio.name);
  return fd;
}

/** Groups word timings into sentence-sized segments for providers that only return words. */
function wordsToSegments(words: { text: string; start: number; end: number }[]): Segment[] {
  const out: Segment[] = [];
  let current: Segment | null = null;
  for (const w of words) {
    const gap = current ? w.start - current.end : 0;
    if (!current || gap > 0.8 || current.text.length > 220 || /[.!?]$/.test(current.text)) {
      if (current) out.push(current);
      current = { start: w.start, end: w.end, text: w.text.trim() };
    } else {
      current.end = w.end;
      current.text = `${current.text} ${w.text.trim()}`;
    }
  }
  if (current) out.push(current);
  return out;
}

function whole(text: string, audio: AudioInput): Segment[] {
  const trimmed = text.trim();
  return trimmed ? [{ start: 0, end: audio.durationSec, text: trimmed }] : [];
}

export async function transcribe(cfg: ProviderConfig<TranscribeProvider>, audio: AudioInput): Promise<Segment[]> {
  const auth = { authorization: `Bearer ${cfg.apiKey}` };
  switch (cfg.provider) {
    case 'openai': {
      const segmented = cfg.model === 'whisper-1';
      const res = await request(
        'https://api.openai.com/v1/audio/transcriptions',
        {
          method: 'POST',
          headers: auth,
          body: form(
            {
              model: cfg.model,
              language: cfg.language,
              response_format: segmented ? 'verbose_json' : 'json',
              'timestamp_granularities[]': segmented ? 'segment' : undefined,
            },
            audio,
          ),
        },
        'OpenAI transcription',
      );
      const body = (await res.json()) as { text?: string; segments?: Segment[] };
      if (body.segments?.length) return body.segments.map((s) => ({ start: s.start, end: s.end, text: s.text.trim() }));
      return whole(body.text ?? '', audio);
    }
    case 'mistral': {
      const res = await request(
        'https://api.mistral.ai/v1/audio/transcriptions',
        {
          method: 'POST',
          headers: auth,
          body: form({ model: cfg.model, language: cfg.language, timestamp_granularities: 'segment' }, audio),
        },
        'Mistral transcription',
      );
      const body = (await res.json()) as { text?: string; segments?: Segment[] };
      if (body.segments?.length) return body.segments.map((s) => ({ start: s.start, end: s.end, text: s.text.trim() }));
      return whole(body.text ?? '', audio);
    }
    case 'xai': {
      const res = await request(
        'https://api.x.ai/v1/stt',
        {
          method: 'POST',
          headers: auth,
          body: form({ model: cfg.model, language: cfg.language, format: cfg.language ? 'true' : undefined }, audio),
        },
        'Grok transcription',
      );
      const body = (await res.json()) as { text?: string; words?: { text: string; start: number; end: number }[] };
      if (body.words?.length) return wordsToSegments(body.words);
      return whole(body.text ?? '', audio);
    }
    case 'minimax': {
      const res = await request(
        'https://api.minimax.io/v1/speech_to_text',
        {
          method: 'POST',
          headers: { ...auth, ...(cfg.language ? { language: cfg.language } : {}) },
          body: form({ model: cfg.model, response_format: 'verbose_json', timestamp_level: 'sentence' }, audio),
        },
        'MiniMax transcription',
      );
      const body = (await res.json()) as { text?: string; segments?: Segment[] };
      if (body.segments?.length) return body.segments.map((s) => ({ start: s.start, end: s.end, text: s.text.trim() }));
      return whole(body.text ?? '', audio);
    }
    case 'whisper': {
      if (!cfg.baseUrl) throw new Error('the Whisper server address is not set');
      const target = serverUrl(cfg.baseUrl, '/inference');
      // whisper.cpp has no auth of its own; a key, when set, is for the gateway in front of it.
      const headers = cfg.apiKey ? { ...target.headers, ...auth } : target.headers;
      const res = await request(
        target.url,
        {
          method: 'POST',
          headers,
          body: form(
            { response_format: 'verbose_json', temperature: '0.0', language: cfg.language, no_speech_thold: '0.6' },
            audio,
          ),
        },
        'Whisper server',
      );
      const body = (await res.json()) as {
        text?: string;
        error?: string;
        segments?: (Segment & { no_speech_prob?: number })[];
      };
      if (body.error) throw new Error(`Whisper server: ${body.error}`);
      const segments = (body.segments ?? [])
        .filter((s) => (s.no_speech_prob ?? 0) < 0.6)
        .map((s) => ({ start: s.start, end: s.end, text: s.text.replace(/\s+/g, ' ').trim() }))
        .filter((s) => !NON_SPEECH.test(s.text));
      if (body.segments) return segments;
      return NON_SPEECH.test(body.text ?? '') ? [] : whole(body.text ?? '', audio);
    }
    case 'gemini': {
      // Gemini has no transcription endpoint: the model listens to the audio and returns JSON.
      const language = cfg.language ? ` The speech is in the language with ISO code "${cfg.language}".` : '';
      const res = await request(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`,
        {
          method: 'POST',
          headers: { 'x-goog-api-key': cfg.apiKey, 'content-type': 'application/json' },
          body: JSON.stringify({
            contents: [
              {
                role: 'user',
                parts: [
                  { inline_data: { mime_type: audio.mime, data: audio.data.toString('base64') } },
                  {
                    text:
                      'Transcribe this recording of one meeting participant word for word.' +
                      language +
                      ' Split it into sentences. For each, give start and end times in seconds from the start of the audio.' +
                      ' Return an empty array if nobody speaks.',
                  },
                ],
              },
            ],
            generationConfig: {
              temperature: 0,
              responseMimeType: 'application/json',
              responseSchema: {
                type: 'ARRAY',
                items: {
                  type: 'OBJECT',
                  properties: { start: { type: 'NUMBER' }, end: { type: 'NUMBER' }, text: { type: 'STRING' } },
                  required: ['start', 'end', 'text'],
                },
              },
            },
          }),
        },
        'Gemini transcription',
      );
      const body = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
      const text = body.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '[]';
      const parsed = JSON.parse(text) as Segment[];
      return parsed
        .filter((s) => s.text?.trim())
        .map((s) => ({
          start: Math.max(0, Math.min(s.start, audio.durationSec)),
          end: Math.max(0, Math.min(s.end, audio.durationSec)),
          text: s.text.trim(),
        }));
    }
  }
}

const NOTES_SYSTEM =
  'You write meeting notes from a transcript. Each line of the transcript is "[time] Speaker: words". ' +
  'Write Markdown with these sections, in order: "## Summary" (three to six sentences), "## Decisions" (bullets), ' +
  '"## Action items" (bullets as "Owner: task", with a due date only when one was said), and "## Open questions" (bullets). ' +
  'Write "None." under a section that has nothing. Use only what the transcript says; do not invent names, dates, or numbers. ' +
  'Write in the language most of the meeting was held in.';

/** OpenAI-style chat completions, which OpenAI, xAI, Mistral, and MiniMax all accept. */
async function chatCompletion(url: string, cfg: ProviderConfig<NotesProvider>, transcript: string, what: string) {
  const res = await request(
    url,
    {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: cfg.model,
        messages: [
          { role: 'system', content: NOTES_SYSTEM },
          { role: 'user', content: transcript },
        ],
      }),
    },
    what,
  );
  const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  const text = body.choices?.[0]?.message?.content ?? '';
  // Reasoning models on some providers inline their thinking; keep only the notes.
  return text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
}

export async function writeNotes(cfg: ProviderConfig<NotesProvider>, transcript: string): Promise<string> {
  switch (cfg.provider) {
    case 'openai':
      return chatCompletion('https://api.openai.com/v1/chat/completions', cfg, transcript, 'OpenAI notes');
    case 'xai':
      return chatCompletion('https://api.x.ai/v1/chat/completions', cfg, transcript, 'Grok notes');
    case 'mistral':
      return chatCompletion('https://api.mistral.ai/v1/chat/completions', cfg, transcript, 'Mistral notes');
    case 'minimax':
      return chatCompletion('https://api.minimax.io/v1/chat/completions', cfg, transcript, 'MiniMax notes');
    case 'gemini': {
      const res = await request(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`,
        {
          method: 'POST',
          headers: { 'x-goog-api-key': cfg.apiKey, 'content-type': 'application/json' },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: NOTES_SYSTEM }] },
            contents: [{ role: 'user', parts: [{ text: transcript }] }],
          }),
        },
        'Gemini notes',
      );
      const body = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
      return (body.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '').trim();
    }
    case 'anthropic': {
      const client = new Anthropic({ apiKey: cfg.apiKey, timeout: TIMEOUT_MS });
      // Long transcripts can take a while; streaming avoids HTTP timeouts. A refused request is
      // retried server-side on a fallback model.
      const message = await client.beta.messages
        .stream({
          model: cfg.model,
          max_tokens: 16000,
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          system: NOTES_SYSTEM,
          messages: [{ role: 'user', content: transcript }],
        })
        .finalMessage();
      if (message.stop_reason === 'refusal') throw new Error('Anthropic declined to write notes for this transcript');
      return message.content
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('')
        .trim();
    }
  }
}
