// SPDX-License-Identifier: Apache-2.0
// Which mailer the environment chooses. Getting this wrong is quiet — sign-ups still succeed and
// the confirmation link only ever reaches the log — so it is checked here.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadControlConfig } from '../src/config.ts';

function config(extra: NodeJS.ProcessEnv = {}) {
  return loadControlConfig({
    CONTROL_BASE_DOMAIN: 'meet.example.com',
    CONTROL_ANNOUNCED_IP: '203.0.113.10',
    ...extra,
  });
}

test('with nothing set there is no mailer, and links go to the log', () => {
  assert.equal(config().mail, null);
});

test('the API mailer is taken whole, endpoint path and all', () => {
  const { mail } = config({
    CONTROL_SMTP_API_URL: 'https://mailer.example.com/api/v1/send/message',
    CONTROL_SMTP_API_KEY: 'server-key',
    CONTROL_SMTP_FROM: 'Mirror <no-reply@example.com>',
  });
  assert.deepEqual(mail, {
    transport: 'api',
    url: 'https://mailer.example.com',
    key: 'server-key',
    from: 'Mirror <no-reply@example.com>',
  });
});

test('the API mailer wins over SMTP, and both read the one From address', () => {
  const { mail } = config({
    CONTROL_SMTP_API_URL: 'https://mailer.example.com',
    CONTROL_SMTP_API_KEY: 'server-key',
    CONTROL_SMTP_HOST: 'smtp.example.com',
    CONTROL_SMTP_FROM: 'Mirror <no-reply@example.com>',
  });
  assert.equal(mail?.transport, 'api');
  assert.equal(mail?.from, 'Mirror <no-reply@example.com>');
});

test('half a mailer is refused rather than silently ignored', () => {
  assert.throws(
    () => config({ CONTROL_SMTP_API_URL: 'https://mailer.example.com' }),
    /CONTROL_SMTP_API_KEY/,
  );
  assert.throws(() => config({ CONTROL_SMTP_API_KEY: 'server-key' }), /CONTROL_SMTP_API_URL/);
  assert.throws(
    () => config({ CONTROL_SMTP_API_URL: 'mailer.example.com', CONTROL_SMTP_API_KEY: 'k' }),
    /full URL/,
  );
});

test('SMTP still works on its own', () => {
  const { mail } = config({ CONTROL_SMTP_HOST: 'smtp.example.com', CONTROL_SMTP_SECURITY: 'tls' });
  assert.equal(mail?.transport, 'smtp');
  assert.equal(mail?.transport === 'smtp' && mail.port, 465);
});
