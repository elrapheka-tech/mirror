// SPDX-License-Identifier: Apache-2.0
// Accept and decline replies from calendar apps.
//
// When someone presses Accept in Gmail, Outlook, or Apple Mail, their calendar emails an
// iCalendar REPLY to the invitation's organizer address. With a reply mailbox set up in
// Settings > Server > Email, invitations name that mailbox as the organizer's address, and this
// reader checks it every minute over IMAP and records each answer on the meeting. Other mail in
// the mailbox is left alone (people's typed replies go to the organizer through Reply-To).
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';

import type { Response } from './meetings.ts';
import type { ReplyMailbox } from './settings.ts';

const POLL_MS = 60_000;

export interface CalendarReply {
  /** The meeting id: UIDs are <id>@<host>. */
  meetingId: string;
  attendee: string;
  response: Response;
}

const PARTSTAT: Record<string, Response> = { ACCEPTED: 'accepted', DECLINED: 'declined', TENTATIVE: 'tentative' };

/**
 * Reads METHOD:REPLY calendars. A reply for one occurrence (RECURRENCE-ID) is skipped: Mirror
 * keeps one answer per series.
 */
export function parseReply(ics: string): CalendarReply[] {
  const lines = ics.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  if (!lines.some((l) => /^METHOD:REPLY$/i.test(l.trim()))) return [];
  const out: CalendarReply[] = [];
  let event: { uid?: string; attendees: string[]; recurrenceId: boolean } | null = null;
  for (const line of lines) {
    if (/^BEGIN:VEVENT$/i.test(line)) event = { attendees: [], recurrenceId: false };
    else if (event && /^END:VEVENT$/i.test(line)) {
      const id = /^([0-9a-f-]{36})@/i.exec(event.uid ?? '')?.[1];
      if (id && !event.recurrenceId) {
        for (const a of event.attendees) {
          const stat = /;PARTSTAT=([A-Z-]+)/i.exec(a)?.[1]?.toUpperCase();
          const email = /:mailto:(.+)$/i.exec(a)?.[1]?.trim().toLowerCase();
          if (stat && email && PARTSTAT[stat]) out.push({ meetingId: id.toLowerCase(), attendee: email, response: PARTSTAT[stat] });
        }
      }
      event = null;
    } else if (event) {
      if (/^UID[:;]/i.test(line)) event.uid = line.slice(line.indexOf(':') + 1).trim();
      else if (/^ATTENDEE[:;]/i.test(line)) event.attendees.push(line);
      else if (/^RECURRENCE-ID[:;]/i.test(line)) event.recurrenceId = true;
    }
  }
  return out;
}

export class ReplyReader {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  /** Messages already looked at that were not calendar replies, so they are not parsed again. */
  private skipped = new Set<string>();
  private mailbox: () => ReplyMailbox | null;
  private apply: (reply: CalendarReply, from: string) => Promise<boolean>;
  lastError: string | null = null;
  lastCheck = 0;

  /** `apply` records an answer and says whether it matched an invitation. */
  constructor(mailbox: () => ReplyMailbox | null, apply: (reply: CalendarReply, from: string) => Promise<boolean>) {
    this.mailbox = mailbox;
    this.apply = apply;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.check(), POLL_MS);
    this.timer.unref();
    void this.check();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Reads new mail once. Returns how many answers were recorded. */
  async check(box = this.mailbox()): Promise<number> {
    if (!box || this.running) return 0;
    this.running = true;
    let recorded = 0;
    const client = connect(box);
    try {
      await client.connect();
      const lock = await client.getMailboxLock('INBOX');
      try {
        const uids = (await client.search({ seen: false }, { uid: true })) || [];
        const fresh = uids.filter((u) => !this.skipped.has(`${box.address}:${u}`));
        if (fresh.length) {
          const handled: number[] = [];
          for await (const msg of client.fetch(fresh, { uid: true, source: true }, { uid: true })) {
            if (!msg.source) continue;
            const mail = await simpleParser(msg.source);
            const from = mail.from?.value[0]?.address?.toLowerCase() ?? '';
            const calendars = [
              ...mail.attachments.filter((a) => /calendar|ics/i.test(a.contentType)).map((a) => a.content.toString('utf8')),
              ...(mail.text?.includes('BEGIN:VCALENDAR') ? [mail.text] : []),
            ];
            const replies = calendars.flatMap(parseReply);
            if (!replies.length) {
              this.skipped.add(`${box.address}:${msg.uid}`);
              continue;
            }
            for (const r of replies) if (await this.apply(r, from)) recorded++;
            handled.push(msg.uid);
          }
          if (handled.length) await client.messageFlagsAdd(handled, ['\\Seen'], { uid: true });
        }
      } finally {
        lock.release();
      }
      await client.logout();
      this.lastError = null;
    } catch (err) {
      this.lastError = (err as Error).message;
      console.warn(`[replies] ${box.address}: ${this.lastError}`);
      client.close();
    } finally {
      this.lastCheck = Date.now();
      this.running = false;
    }
    return recorded;
  }
}

function connect(box: ReplyMailbox): ImapFlow {
  return new ImapFlow({
    host: box.host,
    port: box.port,
    secure: box.security === 'tls',
    doSTARTTLS: box.security === 'starttls' ? true : undefined,
    auth: { user: box.username, pass: box.password },
    logger: false,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
  });
}

/** Checks that the mailbox can be opened, for the settings page. */
export async function testMailbox(box: ReplyMailbox): Promise<void> {
  const client = connect(box);
  try {
    await client.connect();
    await client.mailboxOpen('INBOX', { readOnly: true });
    await client.logout();
  } catch (err) {
    client.close();
    throw err;
  }
}
