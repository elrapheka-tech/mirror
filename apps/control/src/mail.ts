// SPDX-License-Identifier: Apache-2.0
// The two messages the control plane sends: confirm your address, and your instance is ready.
//
// Without a mailer configured the links are written to the log instead, so a single-operator
// deployment can run without one and still finish a sign-up by hand.
import nodemailer from 'nodemailer';

import { apiTransport, type MailTransport } from '@mirror/signaling/mail-api';

import type { ControlConfig, MailDelivery } from './config.ts';
import type { QuotaReport } from './usage.ts';

function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) => `&${{ '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot', "'": 'apos' }[c]};`,
  );
}

function transport(mail: MailDelivery): MailTransport {
  if (mail.transport === 'api') return apiTransport({ url: mail.url, key: mail.key });
  return nodemailer.createTransport({
    host: mail.host,
    port: mail.port,
    secure: mail.security === 'tls',
    requireTLS: mail.security === 'starttls',
    ignoreTLS: mail.security === 'none',
    auth: mail.username ? { user: mail.username, pass: mail.password } : undefined,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
}

async function send(
  config: ControlConfig,
  to: string,
  subject: string,
  text: string,
  html: string,
): Promise<void> {
  if (!config.mail) {
    // Nothing to send with: leave the operator enough to finish the job themselves.
    console.warn(`[control] no mailer configured; "${subject}" for ${to}:\n${text}`);
    return;
  }
  const t = transport(config.mail);
  try {
    await t.sendMail({ from: config.mail.from, to, subject, text, html });
  } finally {
    t.close();
  }
}

export async function sendVerification(
  config: ControlConfig,
  to: string,
  name: string,
  link: string,
): Promise<void> {
  const text = `Hi ${name},\n\nConfirm this address to finish setting up your Mirror instance:\n\n${link}\n\nThe link is good for three days. If you did not ask for this, ignore this message.\n`;
  const html = `<p>Hi ${escapeHtml(name)},</p><p>Confirm this address to finish setting up your Mirror instance:</p><p><a href="${escapeHtml(link)}">Confirm your email</a></p><p>The link is good for three days. If you did not ask for this, ignore this message.</p>`;
  await send(config, to, 'Confirm your email to set up Mirror', text, html);
}

export async function sendReady(
  config: ControlConfig,
  to: string,
  name: string,
  org: { name: string; url: string },
): Promise<void> {
  const text = `Hi ${name},\n\n${org.name} is ready at ${org.url}\n\nSign in with this email address and the password you chose. You are the admin: invite your team under Settings > People.\n\nYour API key for the SDK is on your dashboard. Keep it on your backend, never in a browser.\n`;
  const html = `<p>Hi ${escapeHtml(name)},</p><p><strong>${escapeHtml(org.name)}</strong> is ready at <a href="${escapeHtml(org.url)}">${escapeHtml(org.url)}</a></p><p>Sign in with this email address and the password you chose. You are the admin: invite your team under Settings &gt; People.</p><p>Your API key for the SDK is on your dashboard. Keep it on your backend, never in a browser.</p>`;
  await send(config, to, `${org.name} is ready`, text, html);
}

function pct(share: number): string {
  return `${Math.round(share * 100)}%`;
}

/** Describes where an org stands, in the same words on screen and in email. */
function describeQuotas(report: QuotaReport): string[] {
  const lines: string[] = [];
  const minutes = report.participantMinutes;
  if (minutes.limit > 0) {
    lines.push(
      `Participant minutes: ${Math.round(minutes.used).toLocaleString('en-GB')} of ${minutes.limit.toLocaleString('en-GB')} (${pct(minutes.share)})`,
    );
  }
  const storage = report.storageGb;
  if (storage.limit > 0) {
    lines.push(
      `Recording storage: ${storage.used.toFixed(1)} GB of ${storage.limit} GB (${pct(storage.share)})`,
    );
  }
  return lines;
}

export async function sendQuotaWarning(
  config: ControlConfig,
  to: string,
  name: string,
  org: { name: string; report: QuotaReport },
): Promise<void> {
  const lines = describeQuotas(org.report);
  const text = `Hi ${name},\n\n${org.name} is approaching this month's limits:\n\n${lines.map((l) => `  ${l}`).join('\n')}\n\nIf a limit is reached the server is stopped until the month turns over. Deleting recordings you no longer need brings storage back down straight away.\n`;
  const html = `<p>Hi ${escapeHtml(name)},</p><p><strong>${escapeHtml(org.name)}</strong> is approaching this month's limits:</p><ul>${lines.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul><p>If a limit is reached the server is stopped until the month turns over. Deleting recordings you no longer need brings storage back down straight away.</p>`;
  await send(config, to, `${org.name} is nearing its monthly limit`, text, html);
}

export async function sendQuotaSuspended(
  config: ControlConfig,
  to: string,
  name: string,
  org: { name: string; what: string; report: QuotaReport },
): Promise<void> {
  const lines = describeQuotas(org.report);
  const text = `Hi ${name},\n\n${org.name} has been stopped: it has used all of this month's ${org.what}.\n\n${lines.map((l) => `  ${l}`).join('\n')}\n\nNothing is lost — recordings and accounts are all still there. It starts again when the month turns over. For storage, deleting recordings you no longer need frees it immediately; then resume from your dashboard.\n`;
  const html = `<p>Hi ${escapeHtml(name)},</p><p><strong>${escapeHtml(org.name)}</strong> has been stopped: it has used all of this month's ${escapeHtml(org.what)}.</p><ul>${lines.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul><p>Nothing is lost — recordings and accounts are all still there. It starts again when the month turns over. For storage, deleting recordings you no longer need frees it immediately; then resume from your dashboard.</p>`;
  await send(config, to, `${org.name} has reached its monthly limit`, text, html);
}
