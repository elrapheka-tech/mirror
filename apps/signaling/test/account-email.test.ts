// SPDX-License-Identifier: Apache-2.0
// The invite and password-reset messages. An admin only finds out what these say by sending one
// to a real person, so what is in them is checked here: the link, who is asking, and how long it
// lasts, which is derived rather than written twice.
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';

import { sendAccountEmail } from '../src/mailer.ts';
import type { EmailSetting } from '../src/settings.ts';

const sent: string[] = [];
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', () => {
    sent.push(Buffer.from(JSON.parse(raw).data, 'base64').toString('utf8'));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'success', data: { message_id: 'x' } }));
  });
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
after(() => server.close());

const email: EmailSetting = {
  transport: 'api',
  host: '',
  port: 587,
  security: 'starttls',
  username: '',
  password: '',
  apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  apiKey: 'test-key',
  from: 'Mirror <no-reply@example.com>',
  replies: null,
};

const day = 24 * 3600 * 1000;

test('an invitation names who sent it, the server, and the link', async () => {
  sent.length = 0;
  await sendAccountEmail(
    email,
    { email: 'ada@example.org', name: '' },
    {
      kind: 'invite',
      by: 'Grace',
      url: 'https://meet.example.com/invite/tok',
      expiresAt: Date.now() + 7 * day,
      role: 'member',
      host: 'meet.example.com',
    },
  );
  const message = sent[0]!;
  assert.match(message, /^Subject: Grace invited you to Mirror/m);
  assert.match(message, /^To: ada@example\.org/m);
  assert.match(message, /Grace invited you to Mirror at meet\.example\.com/);
  assert.match(message, /https:\/\/meet\.example\.com\/invite\/tok/);
  // Counted from the link's own expiry, so the message cannot outlive what it promises.
  assert.match(message, /expires in 7 days/);
  assert.doesNotMatch(message, /join as an admin/);
});

test('an invitation to an admin says so', async () => {
  sent.length = 0;
  await sendAccountEmail(
    email,
    { email: 'ada@example.org', name: 'Ada' },
    {
      kind: 'invite',
      by: 'Grace',
      url: 'https://meet.example.com/invite/tok',
      expiresAt: Date.now() + 7 * day,
      role: 'admin',
      host: 'meet.example.com',
    },
  );
  assert.match(sent[0]!, /^To: Ada <ada@example\.org>/m);
  assert.match(sent[0]!, /You join as an admin/);
});

test('a reset link says the old password still works until it is used', async () => {
  sent.length = 0;
  await sendAccountEmail(
    email,
    { email: 'ada@example.org', name: 'Ada' },
    {
      kind: 'reset',
      by: 'Grace',
      url: 'https://meet.example.com/invite/tok',
      expiresAt: Date.now() + day,
      role: 'member',
      host: 'meet.example.com',
    },
  );
  const message = sent[0]!;
  assert.match(message, /^Subject: Reset your Mirror password/m);
  assert.match(message, /expires in 24 hours/);
  assert.match(message, /current password keeps working/);
  assert.doesNotMatch(message, /invited you/);
});
