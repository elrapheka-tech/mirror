// SPDX-License-Identifier: Apache-2.0
// Meeting invitations by email, through the SMTP server or the mailer API an admin sets in
// Settings > Server.
//
// Every message carries the meeting as an iCalendar invitation (text/calendar; method=REQUEST
// or CANCEL), which mail clients show with accept and decline buttons and put in the calendar.
// Each recipient gets their own message.
import nodemailer from 'nodemailer';

import { apiTransport, type MailTransport } from './mail-api.ts';
import { describeRecurrence, meetingEnd, meetingLink, toIcs, type Meeting } from './meetings.ts';
import type { EmailSetting } from './settings.ts';

export type InviteKind = 'invite' | 'update' | 'cancel';

export interface Recipient {
  email: string;
  name: string;
}

export interface SendOptions {
  baseUrl: string;
  host: string;
  /** The organizer address calendar apps reply to: the reply mailbox when there is one. */
  replyAddress?: string;
  /** This recipient's signed page for answering, without signing in. */
  answerLink: (email: string) => string;
}

function transport(email: EmailSetting): MailTransport {
  if (email.transport === 'api') return apiTransport({ url: email.apiUrl, key: email.apiKey });
  return nodemailer.createTransport({
    host: email.host,
    port: email.port,
    secure: email.security === 'tls',
    requireTLS: email.security === 'starttls',
    ignoreTLS: email.security === 'none',
    auth: email.username ? { user: email.username, pass: email.password } : undefined,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
}

function when(m: Meeting): string {
  const date = new Intl.DateTimeFormat('en-GB', {
    timeZone: m.timeZone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(m.startsAt);
  const time = (ms: number) =>
    new Intl.DateTimeFormat('en-GB', { timeZone: m.timeZone, hour: '2-digit', minute: '2-digit' }).format(ms);
  const zone =
    new Intl.DateTimeFormat('en-GB', { timeZone: m.timeZone, timeZoneName: 'short' })
      .formatToParts(m.startsAt)
      .find((p) => p.type === 'timeZoneName')?.value ?? m.timeZone;
  const repeat = describeRecurrence(m);
  return `${repeat ? `${repeat}, from ` : ''}${date}, ${time(m.startsAt)} to ${time(meetingEnd(m))} (${zone})`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function message(kind: InviteKind, m: Meeting, baseUrl: string, answer: string | null) {
  const link = meetingLink(m, baseUrl);
  const answers = answer
    ? (['accepted', 'tentative', 'declined'] as const).map((r) => ({
        label: { accepted: 'Yes', tentative: 'Maybe', declined: 'No' }[r],
        url: `${answer}?r=${r}`,
      }))
    : [];
  const lead = {
    invite: `${m.organizerName || m.organizerEmail} invited you to a meeting.`,
    update: `${m.organizerName || m.organizerEmail} changed this meeting.`,
    cancel: `${m.organizerName || m.organizerEmail} cancelled this meeting.`,
  }[kind];
  const subject = { invite: 'Invitation', update: 'Updated invitation', cancel: 'Cancelled' }[kind] + `: ${m.title}`;
  const text = [
    lead,
    '',
    m.title,
    when(m),
    ...(kind === 'cancel' ? [] : ['', `Join: ${link}`]),
    ...(answers.length ? ['', `Going? ${answers.map((a) => `${a.label}: ${a.url}`).join('  ')}`] : []),
    ...(m.description ? ['', m.description] : []),
  ].join('\n');
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f7f7f8;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;color:#19191c">
<div style="max-width:520px;margin:0 auto;background:#fff;border:1px solid #e6e6e9;border-radius:12px;padding:24px">
<p style="margin:0 0 16px;color:#5b5b65;font-size:14px">${escapeHtml(lead)}</p>
<h1 style="margin:0 0 6px;font-size:20px">${kind === 'cancel' ? '<s>' : ''}${escapeHtml(m.title)}${kind === 'cancel' ? '</s>' : ''}</h1>
<p style="margin:0 0 20px;font-size:14px">${escapeHtml(when(m))}</p>
${kind === 'cancel' ? '' : `<a href="${escapeHtml(link)}" style="display:inline-block;background:#5e6ad2;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600;font-size:14px">Join meeting</a>
<p style="margin:12px 0 0;font-size:12.5px;color:#8d8d96">${escapeHtml(link)}</p>`}
${answers.length ? `<p style="margin:20px 0 8px;font-size:13px;color:#5b5b65">Going?</p><p style="margin:0">${answers.map((a) => `<a href="${escapeHtml(a.url)}" style="display:inline-block;margin-right:6px;padding:6px 14px;border:1px solid #d4d4da;border-radius:8px;color:#19191c;text-decoration:none;font-size:13.5px">${a.label}</a>`).join('')}</p>` : ''}
${m.description ? `<p style="margin:20px 0 0;font-size:14px;white-space:pre-wrap">${escapeHtml(m.description)}</p>` : ''}
</div></body></html>`;
  return { subject, text, html };
}

export interface SendResult {
  sent: string[];
  failed: { email: string; error: string }[];
}

/** Sends one message per recipient. Failures are reported, not thrown, so one bad address does not stop the rest. */
export async function sendMeetingEmail(
  email: EmailSetting,
  kind: InviteKind,
  meeting: Meeting,
  recipients: Recipient[],
  options: SendOptions,
): Promise<SendResult> {
  const result: SendResult = { sent: [], failed: [] };
  if (!recipients.length) return result;
  const t = transport(email);
  const method = kind === 'cancel' ? 'CANCEL' : 'REQUEST';
  const ics = toIcs([meeting], { method, baseUrl: options.baseUrl, host: options.host, replyTo: options.replyAddress });
  try {
    for (const r of recipients) {
      const { subject, text, html } = message(kind, meeting, options.baseUrl, kind === 'cancel' ? null : options.answerLink(r.email));
      try {
        await t.sendMail({
          from: email.from,
          to: r.name ? { name: r.name, address: r.email } : r.email,
          replyTo: meeting.organizerEmail,
          subject,
          text,
          html,
          icalEvent: { method, filename: 'invite.ics', content: ics },
        });
        result.sent.push(r.email);
      } catch (err) {
        result.failed.push({ email: r.email, error: (err as Error).message });
      }
    }
  } finally {
    t.close();
  }
  return result;
}

/** Checks the settings by sending a short message to one address. */
export async function sendTestEmail(email: EmailSetting, to: string): Promise<void> {
  const t = transport(email);
  try {
    await t.sendMail({
      from: email.from,
      to,
      subject: 'Mirror email test',
      text: 'Mirror can send meeting invitations from this server.',
    });
  } finally {
    t.close();
  }
}
