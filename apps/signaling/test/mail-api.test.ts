// SPDX-License-Identifier: Apache-2.0
// Sending through a mailer's HTTP API. The message has to arrive as the bytes SMTP would have
// carried — the calendar part above all, because that is what mail clients read to offer Accept
// and Decline — and a refusal has to reach the admin as words, not as a silent success.
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';

import { apiTransport, cleanMailerUrl } from '../src/mail-api.ts';

interface Received {
  path: string;
  key: string | undefined;
  body: { mail_from?: string; rcpt_to?: string[]; data?: string; bounce?: boolean };
}

const received: Received[] = [];
let reply: { status: number; body: string } = {
  status: 200,
  body: JSON.stringify({ status: 'success', data: { message_id: 'abc' } }),
};

const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', () => {
    received.push({
      path: req.url ?? '',
      key: req.headers['x-server-api-key'] as string | undefined,
      body: JSON.parse(raw),
    });
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(reply.body);
  });
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

after(() => server.close());

test('a pasted endpoint is trimmed back to the mailer itself', () => {
  assert.equal(cleanMailerUrl('https://mailer.example.com/'), 'https://mailer.example.com');
  assert.equal(
    cleanMailerUrl('https://mailer.example.com/api/v1/send/message'),
    'https://mailer.example.com',
  );
  assert.equal(cleanMailerUrl('mailer.example.com'), null);
  assert.equal(cleanMailerUrl(''), null);
});

test('the built message goes to send/raw with the key and the envelope', async () => {
  received.length = 0;
  const t = apiTransport({ url, key: 'test-key' });
  await t.sendMail({
    from: 'Mirror <meetings@example.com>',
    to: { name: 'Ada', address: 'ada@example.org' },
    subject: 'Invitation: Standup',
    text: 'Join: https://meet.example.com/r/abc',
    icalEvent: {
      method: 'REQUEST',
      filename: 'invite.ics',
      content: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR',
    },
  });
  assert.equal(received.length, 1);
  const got = received[0]!;
  assert.equal(got.path, '/api/v1/send/raw');
  assert.equal(got.key, 'test-key');
  assert.equal(got.body.mail_from, 'meetings@example.com');
  assert.deepEqual(got.body.rcpt_to, ['ada@example.org']);
  const message = Buffer.from(got.body.data ?? '', 'base64').toString('utf8');
  assert.match(message, /^From: Mirror <meetings@example\.com>/m);
  assert.match(message, /^To: Ada <ada@example\.org>/m);
  assert.match(message, /^Subject: Invitation: Standup/m);
  // The part that makes Accept and Decline appear, which a subject-and-body API call would lose.
  assert.match(message, /text\/calendar;\s*charset=utf-8;\s*method=REQUEST/i);
  assert.match(message, /BEGIN:VCALENDAR/);
  // Headers and body are separated by CRLF, as a message handed to a mail server must be.
  assert.ok(message.includes('\r\n'));
});

test("a refusal is reported in the mailer's own words and a hint", async () => {
  received.length = 0;
  reply = {
    status: 200,
    body: JSON.stringify({
      status: 'error',
      data: {
        message: 'The API token provided in X-Server-API-Key was not valid.',
        code: 'InvalidServerAPIKey',
      },
    }),
  };
  const t = apiTransport({ url, key: 'wrong' });
  await assert.rejects(
    t.sendMail({ from: 'a@example.com', to: 'b@example.org', subject: 'x', text: 'y' }),
    /was not valid.*InvalidServerAPIKey.*Credentials/s,
  );
});

test('an answer that is not a mailer reply names the address to check', async () => {
  reply = { status: 404, body: '<html>not found</html>' };
  const t = apiTransport({ url, key: 'test-key' });
  await assert.rejects(
    t.sendMail({ from: 'a@example.com', to: 'b@example.org', subject: 'x', text: 'y' }),
    /404.*mailer address/s,
  );
});
