// SPDX-License-Identifier: Apache-2.0
// Server-side helpers for app backends (Node, Workers, etc.). Never ship API_KEY to a browser.

export interface MintTokenOptions {
  /** Origin of the Mirror server, e.g. https://meet.example.com. */
  url: string;
  /** Mirror API_KEY; used as Bearer on POST /tokens. */
  apiKey: string;
  /** Room name matching [A-Za-z0-9_-]{1,48}. */
  room: string;
  /** Stable user id from your app; participants with the same identity are the same person. */
  identity: string;
  /** Display name shown to other participants. */
  name?: string;
  /** Token lifetime in seconds. Server clamps to 60..86400; default 3600. */
  ttlSec?: number;
  canPublish?: boolean;
  canSubscribe?: boolean;
  /** Custom fetch implementation. */
  fetch?: typeof fetch;
  /** Abort signal for the request. */
  signal?: AbortSignal;
}

export class MirrorServerError extends Error {
  status: number;
  code: string | undefined;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'MirrorServerError';
    this.status = status;
    this.code = code;
  }
}

/**
 * Mints a room token server-to-server with Mirror's API_KEY. Passing identity makes the token
 * non-guest (so the holder can start/stop recording if recordingAllowed), and lets a member's
 * token open the room for guests.
 */
export async function mintToken(options: MintTokenOptions): Promise<string> {
  const fetchFn = options.fetch ?? ((...args) => fetch(...args));
  const base = options.url.replace(/\/+$/, '');
  const res = await fetchFn(`${base}/tokens`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${options.apiKey}`,
    },
    body: JSON.stringify({
      room: options.room,
      identity: options.identity,
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...(options.ttlSec !== undefined ? { ttlSec: options.ttlSec } : {}),
      ...(options.canPublish !== undefined ? { canPublish: options.canPublish } : {}),
      ...(options.canSubscribe !== undefined ? { canSubscribe: options.canSubscribe } : {}),
    }),
    signal: options.signal,
  });
  const body = (await res.json().catch(() => ({}))) as {
    token?: string;
    error?: string;
    code?: string;
  };
  if (!res.ok || !body.token) {
    throw new MirrorServerError(res.status, body.error ?? `token request failed (${res.status})`, body.code);
  }
  return body.token;
}
