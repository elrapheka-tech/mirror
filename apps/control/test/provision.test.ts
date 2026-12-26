// SPDX-License-Identifier: Apache-2.0
// What goes onto an instance's container. A wrong Traefik label does not fail loudly — the
// instance comes up healthy and the hostname simply never routes — so it is checked here.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadControlConfig, type ControlConfig } from '../src/config.ts';
import type { OrgInstance, OrgRecord } from '../src/orgs.ts';
import { envFor, instanceUrl, labelsFor, names } from '../src/provision.ts';

function config(extra: NodeJS.ProcessEnv = {}): ControlConfig {
  return loadControlConfig({
    CONTROL_BASE_DOMAIN: 'meet.example.com',
    CONTROL_ANNOUNCED_IP: '203.0.113.10',
    CONTROL_PROXY_NETWORK: 'coolify',
    ...extra,
  });
}

const org: OrgRecord = {
  id: 'f47ac10b-58cc-4372-a567-0e02b2c3d479',
  slug: 'acme',
  name: 'Acme Inc',
  ownerId: 'owner-1',
  status: 'provisioning',
  createdAt: 0,
  activatedAt: null,
  instance: null,
  lastError: null,
  corsOrigins: [],
  limits: null,
  suspendedReason: null,
  quotaWarnedMonth: null,
};

const instance: OrgInstance = {
  ...names(org, config()),
  mediaPortBase: 41000,
  workerCount: 2,
  apiKey: 'api-key',
  adminApiKey: 'admin-key',
  jwtSecret: 'jwt-secret',
};

test('an instance is handed the shared mailer, sending under the org name', () => {
  const env = envFor(
    org,
    instance,
    config({
      CONTROL_SMTP_API_URL: 'https://mailer.example.com',
      CONTROL_SMTP_API_KEY: 'server-key',
      CONTROL_SMTP_FROM: 'Mirror <no-reply@example.com>',
    }),
  );
  assert.equal(env.SMTP_API_URL, 'https://mailer.example.com');
  assert.equal(env.SMTP_API_KEY, 'server-key');
  // The address has to stay on the mailer's own domain; only the name in front of it changes.
  assert.equal(env.SMTP_FROM, 'Acme Inc <no-reply@example.com>');
});

test('an instance gets no mailer when sharing is off, or when the mailer is SMTP', () => {
  const shared = {
    CONTROL_SMTP_API_URL: 'https://mailer.example.com',
    CONTROL_SMTP_API_KEY: 'server-key',
  };
  assert.equal(
    envFor(org, instance, config({ ...shared, CONTROL_SMTP_SHARE_WITH_INSTANCES: 'false' }))
      .SMTP_API_URL,
    undefined,
  );
  // An instance reads no SMTP settings from its environment, so there is nothing to pass on.
  assert.equal(
    envFor(org, instance, config({ CONTROL_SMTP_HOST: 'smtp.example.com' })).SMTP_API_URL,
    undefined,
  );
  assert.equal(envFor(org, instance, config()).SMTP_FROM, undefined);
});

test('docker names are derived from the slug and stay distinct', () => {
  assert.deepEqual(names(org, config()), {
    container: 'mirror-org-acme',
    dataVolume: 'mirror-org-acme-data',
    recordingsVolume: 'mirror-org-acme-recordings',
  });
});

test('traefik routes the org hostname to the container port', () => {
  const labels = labelsFor(org, config());
  assert.equal(labels['traefik.enable'], 'true');
  assert.equal(
    labels['traefik.http.routers.mirror-org-acme.rule'],
    'Host(`acme.meet.example.com`)',
  );
  assert.equal(labels['traefik.http.routers.mirror-org-acme.entrypoints'], 'https');
  assert.equal(labels['traefik.http.routers.mirror-org-acme.tls'], 'true');
  assert.equal(labels['traefik.http.routers.mirror-org-acme.tls.certresolver'], 'letsencrypt');
  assert.equal(labels['traefik.http.services.mirror-org-acme.loadbalancer.server.port'], '7880');
  // With more than one network attached, Traefik has to be told which one to dial.
  assert.equal(labels['traefik.docker.network'], 'coolify');
});

test('an operator can find every instance by label', () => {
  const labels = labelsFor(org, config());
  assert.equal(labels['tech.mirror.org.slug'], 'acme');
  assert.equal(labels['tech.mirror.org.id'], org.id);
});

test('extra labels are added, and can override a default', () => {
  const labels = labelsFor(
    org,
    config({ CONTROL_EXTRA_LABELS: 'coolify.managed=true,traefik.enable=false' }),
  );
  assert.equal(labels['coolify.managed'], 'true');
  assert.equal(labels['traefik.enable'], 'false');
});

test('the cert resolver is left off when Traefik is configured with a wildcard already', () => {
  const labels = labelsFor(org, config({ CONTROL_TRAEFIK_CERT_RESOLVER: 'none' }));
  assert.equal('traefik.http.routers.mirror-org-acme.tls.certresolver' in labels, false);
  assert.equal(labels['traefik.http.routers.mirror-org-acme.tls'], 'true');
});

test('an instance gets its own port block, secrets, and public URL', () => {
  const env = envFor(org, instance, config());
  assert.equal(env.MEDIA_PORT_BASE, '41000');
  assert.equal(env.WORKER_COUNT, '2');
  assert.equal(env.ANNOUNCED_IP, '203.0.113.10');
  assert.equal(env.PUBLIC_URL, 'https://acme.meet.example.com');
  assert.equal(env.JWT_SECRET, 'jwt-secret');
  assert.equal(env.API_KEY, 'api-key');
  assert.equal(env.ADMIN_API_KEY, 'admin-key');
});

test('instances never pin CPUs, since they share a host', () => {
  assert.equal(envFor(org, instance, config()).WORKER_PIN_CPUS, 'false');
});

test('without a shared relay configured, an instance runs no TURN of its own', () => {
  const env = envFor(org, instance, config());
  assert.equal(env.TURN_ENABLED, 'false');
  assert.equal('TURN_SECRET' in env, false);
});

test('with a shared relay, every instance is pointed at it', () => {
  const env = envFor(
    org,
    instance,
    config({
      CONTROL_TURN_SECRET: 'shared-turn-secret',
      CONTROL_TURN_URLS:
        'turn:203.0.113.10:3478?transport=udp,turn:203.0.113.10:3478?transport=tcp',
    }),
  );
  assert.equal(env.TURN_SECRET, 'shared-turn-secret');
  assert.equal(
    env.TURN_URLS,
    'turn:203.0.113.10:3478?transport=udp,turn:203.0.113.10:3478?transport=tcp',
  );
  assert.equal('TURN_ENABLED' in env, false);
});

test('a relay secret without any URL is not enough to turn TURN on', () => {
  // Otherwise an instance would hand browsers credentials for a relay at no address.
  const env = envFor(org, instance, config({ CONTROL_TURN_SECRET: 'shared-turn-secret' }));
  assert.equal(env.TURN_ENABLED, 'false');
});

test('the instance URL is always https, since Traefik ends TLS', () => {
  assert.equal(instanceUrl(org, config()), 'https://acme.meet.example.com');
});
