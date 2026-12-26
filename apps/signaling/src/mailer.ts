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

/** An invite or password reset link, sent to the one address it was made for. */
export interface AccountLink {
  kind: 'invite' | 'reset';
  /** The admin who made it, for the line that says who is asking. */
  by: string;
  /** The absolute link, e.g. https://meet.example.com/invite/<token>. */
  url: string;
  /** When the link stops working, so the message and the page agree on how long it lasts. */
  expiresAt: number;
  /** Worth naming in an invitation: an admin can invite others and change the server. */
  role: 'admin' | 'member';
  /** This server's hostname, which is how someone recognises which Mirror this is. */
  host: string;
}

/** "2 days", "24 hours": derived, so it never drifts from the link's real life. */
function lasts(expiresAt: number): string {
  const hours = Math.max(1, Math.round((expiresAt - Date.now()) / 3_600_000));
  return hours >= 48 ? `${Math.round(hours / 24)} days` : `${hours} hours`;
}

function accountMessage(link: AccountLink) {
  const invite = link.kind === 'invite';
  const subject = invite ? `${link.by} invited you to Mirror` : 'Reset your Mirror password';
  const lead = invite
    ? `${link.by} invited you to Mirror at ${link.host}.`
    : `${link.by} made you a link to choose a new password for Mirror at ${link.host}.`;
  const action = invite ? 'Set your password' : 'Choose a new password';
  const notes = [
    `The link works once and expires in ${lasts(link.expiresAt)}.`,
    invite && link.role === 'admin'
      ? 'You join as an admin, so you can invite other people and change the server settings.'
      : '',
    invite
      ? 'If you were not expecting this, ignore this message.'
      : 'Your current password keeps working until you use the link. If you did not ask for this, tell your admin.',
  ].filter(Boolean);
  const text = [lead, '', `${action}: ${link.url}`, '', ...notes].join('\n');
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f7f7f8;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;color:#19191c">
<div style="max-width:520px;margin:0 auto;background:#fff;border:1px solid #e6e6e9;border-radius:12px;padding:24px">
<p style="margin:0 0 20px;font-size:15px">${escapeHtml(lead)}</p>
<a href="${escapeHtml(link.url)}" style="display:inline-block;background:#5e6ad2;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600;font-size:14px">${action}</a>
<p style="margin:12px 0 0;font-size:12.5px;color:#8d8d96">${escapeHtml(link.url)}</p>
${notes.map((n) => `<p style="margin:16px 0 0;font-size:13.5px;color:#5b5b65">${escapeHtml(n)}</p>`).join('')}
</div></body></html>`;
  return { subject, text, html };
}

/** Sends one invite or reset link. Throws, so the caller can tell the admin it did not go. */
export async function sendAccountEmail(email: EmailSetting, to: Recipient, link: AccountLink): Promise<void> {
  const { subject, text, html } = accountMessage(link);
  const t = transport(email);
  try {
    await t.sendMail({
      from: email.from,
      to: to.name ? { name: to.name, address: to.email } : to.email,
      subject,
      text,
      html,
    });
  } finally {
    t.close();
  }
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
