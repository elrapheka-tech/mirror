// SPDX-License-Identifier: Apache-2.0
// Sending mail through a Postal mailer's HTTP API instead of SMTP, for both the server and the
// control plane.
//
// Hosts that block outgoing port 25 and 587 still allow HTTPS, so this is the path that works
// from a container behind a provider's egress rules. The message itself is built exactly as it
// would be for SMTP — nodemailer composes it, including the text/calendar part that gives mail
// clients their Accept and Decline buttons — and only the delivery changes: the finished RFC
// 5322 bytes go to `/api/v1/send/raw`, which puts them in the same queue an SMTP submission
// would have landed in. Sending the built message rather than subject and body fields is what
// keeps invitations identical on both paths.
import nodemailer from 'nodemailer';
import type { SendMailOptions } from 'nodemailer';

/** A Postal mail server to post messages to. */
export interface MailApiSetting {
  /** The mailer's address, e.g. https://mailer.example.com. */
  url: string;
  /** That mail server's API key, sent as X-Server-API-Key. */
  key: string;
}

/** The part of nodemailer's transporter this code uses, so either path can stand in. */
export interface MailTransport {
  sendMail(message: SendMailOptions): Promise<unknown>;
  close(): void;
}

const TIMEOUT_MS = 30_000;

/** Postal answers 200 whatever happens; the status field says whether the message was queued. */
interface PostalReply {
  status?: unknown;
  data?: { message?: unknown; code?: unknown; errors?: unknown };
}

/**
 * The mailer's address, with a pasted endpoint path trimmed off: the API documentation and
 * every curl example name `/api/v1/send/message`, so that is what lands in the field.
 */
export function cleanMailerUrl(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  url.pathname = url.pathname.replace(/\/api\/v1\/send\/(message|raw)\/*$/, '');
  url.search = '';
  url.hash = '';
  return url.toString().replace(/\/+$/, '');
}

function describe(reply: PostalReply): string {
  const code = typeof reply.data?.code === 'string' ? reply.data.code : String(reply.status);
  const message = typeof reply.data?.message === 'string' ? reply.data.message : '';
  const errors =
    !message && reply.data?.errors && typeof reply.data.errors === 'object'
      ? Object.entries(reply.data.errors as Record<string, unknown>)
          .map(([field, problem]) => `${field}: ${String(problem)}`)
          .join('; ')
      : '';
  const hint =
    code === 'InvalidServerAPIKey'
      ? ' Use a mail server’s own credential from Postal (that server > Credentials > API), not an organisation or user key.'
      : code === 'UnauthenticatedFromAddress'
        ? ' The From address has to be on a domain this mail server is allowed to send for.'
        : '';
  return `the mailer refused the message: ${message || errors || code} (${code}).${hint}`;
}

async function post(api: MailApiSetting, body: unknown): Promise<void> {
  const endpoint = `${api.url}/api/v1/send/raw`;
  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-server-api-key': api.key },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`${api.url} could not be reached: ${(err as Error).message}`);
  }
  const text = await res.text();
  let reply: PostalReply | null = null;
  try {
    reply = JSON.parse(text) as PostalReply;
  } catch {
    // Not JSON: a proxy or a wrong address answered, and the status code says more than the body.
  }
  if (!reply || typeof reply.status !== 'string') {
    throw new Error(
      `${endpoint} answered ${res.status} ${res.statusText}, which is not a mailer's reply. Check the mailer address.`,
    );
  }
  if (reply.status !== 'success') throw new Error(describe(reply));
}

/** A transport that builds each message as SMTP would, then posts the bytes to the mailer. */
export function apiTransport(api: MailApiSetting): MailTransport {
  // Builds the message and hands back the bytes rather than delivering them anywhere.
  const composer = nodemailer.createTransport({
    streamTransport: true,
    buffer: true,
    newline: 'windows',
  });
  return {
    async sendMail(message: SendMailOptions): Promise<unknown> {
      const built = await composer.sendMail(message);
      if (!built.envelope.from) throw new Error('the message has no From address');
      if (!built.envelope.to.length) throw new Error('the message has no recipient');
      await post(api, {
        mail_from: built.envelope.from,
        rcpt_to: built.envelope.to,
        data: Buffer.isBuffer(built.message)
          ? built.message.toString('base64')
          : Buffer.from(String(built.message)).toString('base64'),
        bounce: false,
      });
      return built;
    },
    close() {
      // Nothing is held open: each message is one HTTPS request.
    },
  };
}
