// SPDX-License-Identifier: Apache-2.0
// Building, suspending, and tearing down one org's Mirror instance.
//
// An instance is a container from this repo's image, with its own data and recordings volumes,
// its own signing secret and API keys, and its own block of media UDP ports. Traefik finds it by
// the labels put on it and routes `<slug>.<base domain>` to port 7880 inside the proxy network,
// so no HTTP port is published on the host; media UDP is published, because it never goes
// through a proxy.
//
// Nothing here is multi-tenant inside Mirror itself: each instance is the same single-tenant
// server this repo has always built, which is what keeps one org's media load off every other
// org's workers, and keeps the client protocol unchanged for SDK users.
import { randomBytes } from 'node:crypto';

import { seedAdminAccounts } from '@mirror/signaling/accounts';

import type { ControlConfig } from './config.ts';
import * as docker from './docker.ts';
import { allocatePortBlock } from './ports.ts';
import type { OrgInstance, OrgRecord, OrgStore, OwnerRecord } from './orgs.ts';

/** The uid the image's `node` user has, which must own the seeded accounts file. */
const IMAGE_UID = 1000;
const HTTP_PORT = 7880;

function secret(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function instanceHost(org: OrgRecord, config: ControlConfig): string {
  return `${org.slug}.${config.baseDomain}`;
}

export function instanceUrl(org: OrgRecord, config: ControlConfig): string {
  return `https://${instanceHost(org, config)}`;
}

export function names(
  org: OrgRecord,
  config: ControlConfig,
): Pick<OrgInstance, 'container' | 'dataVolume' | 'recordingsVolume'> {
  return {
    container: `${config.namePrefix}-${org.slug}`,
    dataVolume: `${config.namePrefix}-${org.slug}-data`,
    recordingsVolume: `${config.namePrefix}-${org.slug}-recordings`,
  };
}

export function labelsFor(org: OrgRecord, config: ControlConfig): Record<string, string> {
  const router = `${config.namePrefix}-${org.slug}`;
  const labels: Record<string, string> = {
    'traefik.enable': 'true',
    // With several networks attached, Traefik has to be told which address to dial.
    'traefik.docker.network': config.proxyNetwork,
    [`traefik.http.routers.${router}.rule`]: `Host(\`${instanceHost(org, config)}\`)`,
    [`traefik.http.routers.${router}.entrypoints`]: config.traefikEntrypoint,
    [`traefik.http.routers.${router}.tls`]: 'true',
    [`traefik.http.routers.${router}.service`]: router,
    [`traefik.http.services.${router}.loadbalancer.server.port`]: String(HTTP_PORT),
    // Our own bookkeeping, so an operator can find every instance with one filter.
    'tech.mirror.org.id': org.id,
    'tech.mirror.org.slug': org.slug,
  };
  if (config.traefikCertResolver) {
    labels[`traefik.http.routers.${router}.tls.certresolver`] = config.traefikCertResolver;
  }
  for (const pair of config.extraLabels) {
    const eq = pair.indexOf('=');
    if (eq > 0) labels[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return labels;
}

/** The control plane's own sending address, under the org's name: `Acme Inc <no-reply@...>`. */
function senderFor(org: OrgRecord, from: string): string {
  const address = (from.match(/<([^>]*)>/)?.[1] ?? from).trim();
  const name = org.name.replace(/["<>\\]/g, '').trim();
  return name && address ? `${name} <${address}>` : from;
}

export function envFor(
  org: OrgRecord,
  instance: OrgInstance,
  config: ControlConfig,
): Record<string, string> {
  const env: Record<string, string> = {
    SIGNALING_HOST: '0.0.0.0',
    SIGNALING_PORT: String(HTTP_PORT),
    WORKER_BINARY: 'build/native/sfu-worker',
    MEDIA_BIND_IP: '0.0.0.0',
    MEDIA_PORT_BASE: String(instance.mediaPortBase),
    WORKER_COUNT: String(instance.workerCount),
    // Instances share a host, so none of them may claim CPUs 0..n for itself.
    WORKER_PIN_CPUS: 'false',
    ANNOUNCED_IP: config.announcedIp,
    PUBLIC_URL: instanceUrl(org, config),
    JWT_SECRET: instance.jwtSecret,
    API_KEY: instance.apiKey,
    ADMIN_API_KEY: instance.adminApiKey,
    RECORDING_ENABLED: 'true',
  };
  if (org.corsOrigins.length > 0) {
    // Lets an SDK client served from the org's own site read /config and /rooms/:id.
    env.CORS_ORIGINS = org.corsOrigins.join(',');
  }
  if (config.mail?.transport === 'api' && config.shareMailWithInstances) {
    // One mailer for every instance, so an org's admin gets working invitations with nothing to
    // fill in. The address has to stay on a domain the mailer may send for, so only the name in
    // front of it becomes the org's.
    env.SMTP_API_URL = config.mail.url;
    env.SMTP_API_KEY = config.mail.key;
    env.SMTP_FROM = senderFor(org, config.mail.from);
  }
  if (config.turn && config.turn.urls.length > 0) {
    // One relay for every instance: a host can only bind 3478 once.
    env.TURN_SECRET = config.turn.secret;
    env.TURN_URLS = config.turn.urls.join(',');
  } else {
    env.TURN_ENABLED = 'false';
  }
  return env;
}

export class ProvisionError extends Error {}

/** Checks the things that make every provision fail, so the first org is not the one to find out. */
export async function preflight(config: ControlConfig): Promise<string[]> {
  const problems: string[] = [];
  if (!config.baseDomain)
    problems.push('CONTROL_BASE_DOMAIN is not set, so instances have no hostname.');
  if (!config.announcedIp)
    problems.push('CONTROL_ANNOUNCED_IP is not set, so browsers have nowhere to send media.');
  if (!(await docker.available())) {
    problems.push('No Docker daemon is reachable. Check the socket mount, or DOCKER_HOST.');
    return problems;
  }
  if (!(await docker.imageExists(config.image))) {
    problems.push(
      `The image "${config.image}" is not on this host. Build it from this repo's Dockerfile.`,
    );
  }
  if (config.proxyNetwork && !(await docker.networkExists(config.proxyNetwork))) {
    problems.push(
      `The proxy network "${config.proxyNetwork}" does not exist, so Traefik cannot reach instances.`,
    );
  }
  return problems;
}

/**
 * Builds an org's instance and waits for it to answer its own healthcheck. The org must already
 * be claimed (`provisioning`); on success it is `active`, and on failure `failed` with the
 * reason.
 *
 * Safe to call again on a failure. A build that never got as far as a data volume is cleaned up
 * completely, so a retry starts from nothing; one that did keeps the volumes, its port block and
 * its keys, and only rebuilds the container — an org's accounts and recordings are never thrown
 * away to make a retry tidier.
 */
export async function provision(
  org: OrgRecord,
  owner: OwnerRecord,
  store: OrgStore,
  config: ControlConfig,
): Promise<OrgRecord> {
  const named = names(org, config);
  let instance: OrgInstance | null = null;
  // A retry may find the volumes still there — from a build the control plane was restarted in
  // the middle of, or a container that was replaced but not recreated. Their data belongs to the
  // org, so it is kept and only the missing parts are built.
  const hadData = await docker.volumeExists(named.dataVolume);
  try {
    const block = org.instance
      ? { base: org.instance.mediaPortBase, count: org.instance.workerCount }
      : allocatePortBlock(
          store.takenPortBases(),
          config.workersPerOrg,
          config.mediaPortMin,
          config.mediaPortMax,
        );
    instance = {
      ...named,
      mediaPortBase: block.base,
      workerCount: block.count,
      // Rolling these on a retry would lock the org out of a data volume it already has.
      apiKey: org.instance?.apiKey ?? secret(),
      adminApiKey: org.instance?.adminApiKey ?? secret(),
      jwtSecret: org.instance?.jwtSecret ?? secret(48),
    };
    // Recorded before anything is built, so a crash mid-build still leaves the ports accounted
    // for and the names known to the teardown path.
    await store.setInstance(org.id, instance);

    await docker.createVolume(instance.dataVolume);
    await docker.createVolume(instance.recordingsVolume);

    // The admin account goes in before the server's first start, so nobody can reach a fresh
    // instance and claim it through /auth/setup. The owner signs in with the password they
    // chose here: the hash is copied across, and the password itself is never stored.
    //
    // Only ever written into a volume that is new. Writing it again over a volume the org has
    // been using would throw away every account its admin has invited since.
    if (!hadData) {
      await docker.writeIntoVolume(
        instance.dataVolume,
        config.image,
        'accounts.json',
        JSON.stringify(
          seedAdminAccounts({
            email: owner.email,
            name: owner.name,
            passwordHash: owner.passwordHash,
          }),
          null,
          2,
        ),
        IMAGE_UID,
      );
    }

    // A container left behind by an interrupted build would make `docker run` refuse the name.
    await docker.removeContainer(instance.container);

    const last = instance.mediaPortBase + instance.workerCount - 1;
    await docker.createContainer({
      name: instance.container,
      image: config.image,
      env: envFor(org, instance, config),
      labels: labelsFor(org, config),
      publish: [`${instance.mediaPortBase}-${last}:${instance.mediaPortBase}-${last}/udp`],
      volumes: [`${instance.dataVolume}:/app/data`, `${instance.recordingsVolume}:/app/recordings`],
      network: config.proxyNetwork,
      memory: config.memoryLimit,
      cpus: config.cpuLimit,
    });

    await waitForHealthy(instance.container, config.provisionTimeoutMs);
    await store.setStatus(org.id, 'active');
    return store.orgById(org.id) ?? org;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const tail = instance ? await docker.logs(instance.container, 20).catch(() => '') : '';
    if (instance) {
      await docker.removeContainer(instance.container);
      // A first build leaves nothing worth keeping, so it is cleared and the ports go back. A
      // retry over volumes the org was already using keeps them: whatever stopped the container
      // from starting, the recordings and accounts inside are still the customer's.
      if (!hadData) {
        await docker.removeVolume(instance.dataVolume);
        await docker.removeVolume(instance.recordingsVolume);
        const current = store.orgById(org.id);
        if (current) current.instance = null;
      }
    }
    await store.setStatus(org.id, 'failed', reason);
    throw new ProvisionError(
      tail ? `${reason}\n${tail.trim().split('\n').slice(-10).join('\n')}` : reason,
    );
  }
}

/** Polls the container's own healthcheck, which is what says the workers came up. */
async function waitForHealthy(container: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastHealth = 'starting';
  while (Date.now() < deadline) {
    const state = await docker.containerState(container);
    if (state === 'exited' || state === 'dead')
      throw new Error('The instance stopped right after starting.');
    if (state === 'missing') throw new Error('The instance container disappeared while starting.');
    lastHealth = await docker.containerHealth(container);
    if (lastHealth === 'healthy') return;
    // An image without a healthcheck: a running container is the best answer available.
    if (lastHealth === 'none' && state === 'running') return;
    if (lastHealth === 'unhealthy')
      throw new Error('The instance started but failed its healthcheck.');
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(
    `The instance did not come up within ${Math.round(timeoutMs / 1000)}s (health: ${lastHealth}).`,
  );
}

/**
 * Replaces an org's container with a fresh one, keeping its volumes. Used to roll a new API key
 * or signing secret, which the instance only reads from its environment at start, and to move an
 * instance onto a newer image.
 *
 * Rolling `jwtSecret` invalidates every room token already minted, so people in a call are
 * dropped and have to rejoin; rolling `apiKey` only breaks backends still sending the old one.
 */
export async function recreate(
  org: OrgRecord,
  store: OrgStore,
  config: ControlConfig,
  roll: { apiKey?: boolean; adminApiKey?: boolean; jwtSecret?: boolean } = {},
): Promise<OrgInstance> {
  if (!org.instance) throw new ProvisionError('This instance has not been created yet.');
  const next: OrgInstance = {
    ...org.instance,
    ...(roll.apiKey ? { apiKey: secret() } : {}),
    ...(roll.adminApiKey ? { adminApiKey: secret() } : {}),
    ...(roll.jwtSecret ? { jwtSecret: secret(48) } : {}),
  };
  await store.setStatus(org.id, 'provisioning');
  try {
    await docker.stopContainer(next.container);
    await docker.removeContainer(next.container);
    const last = next.mediaPortBase + next.workerCount - 1;
    await docker.createContainer({
      name: next.container,
      image: config.image,
      env: envFor(org, next, config),
      labels: labelsFor(org, config),
      publish: [`${next.mediaPortBase}-${last}:${next.mediaPortBase}-${last}/udp`],
      volumes: [`${next.dataVolume}:/app/data`, `${next.recordingsVolume}:/app/recordings`],
      network: config.proxyNetwork,
      memory: config.memoryLimit,
      cpus: config.cpuLimit,
    });
    await store.setInstance(org.id, next);
    await waitForHealthy(next.container, config.provisionTimeoutMs);
    await store.setStatus(org.id, 'active');
    return next;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    await store.setStatus(org.id, 'failed', reason);
    throw new ProvisionError(reason);
  }
}

/** Stops an org's container but keeps its volumes, so resuming loses nothing. */
export async function suspend(org: OrgRecord, store: OrgStore): Promise<void> {
  if (org.instance) await docker.stopContainer(org.instance.container);
  await store.setStatus(org.id, 'suspended');
}

export async function resume(
  org: OrgRecord,
  store: OrgStore,
  config: ControlConfig,
): Promise<void> {
  if (!org.instance)
    throw new ProvisionError('This instance has nothing to resume; create it again.');
  await docker.startContainer(org.instance.container);
  try {
    await waitForHealthy(org.instance.container, config.provisionTimeoutMs);
  } catch (err) {
    await store.setStatus(org.id, 'failed', err instanceof Error ? err.message : String(err));
    throw err;
  }
  await store.setStatus(org.id, 'active');
}

/** Removes an org's container, its volumes, and the record. Recordings go with it. */
export async function destroy(org: OrgRecord, store: OrgStore): Promise<void> {
  await store.setStatus(org.id, 'deleting');
  if (org.instance) {
    await docker.stopContainer(org.instance.container);
    await docker.removeContainer(org.instance.container);
    await docker.removeVolume(org.instance.dataVolume);
    await docker.removeVolume(org.instance.recordingsVolume);
  }
  await store.removeOrg(org.id);
}
