// SPDX-License-Identifier: Apache-2.0
// The control plane: sign-up, the owner's dashboard, and the operator's view.
//
// It owns no media and no rooms. It registers orgs, builds one single-tenant Mirror instance per
// org on this host's Docker daemon, and hands each owner the address and API key their SDK code
// needs. Instances answer on `<slug>.<base domain>` through Traefik; this server answers on its
// own hostname.
//
// Provisioning takes minutes, so the request that starts it returns immediately and the browser
// polls the org's status.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';

import { AccountError, normalizeEmail } from '@mirror/signaling/accounts';

import { loadControlConfig, type ControlConfig } from './config.ts';
import { sendReady, sendVerification } from './mail.ts';
import { Meter } from './meter.ts';
import {
  cleanOrigins,
  cleanSlug,
  OrgError,
  OrgStore,
  SESSION_COOKIE,
  SESSION_TTL_SEC,
  type OrgRecord,
  type OwnerRecord,
} from './orgs.ts';
import { UsageStore } from './usage.ts';
import {
  destroy,
  instanceUrl,
  preflight,
  provision,
  recreate,
  resume,
  suspend,
} from './provision.ts';

const config: ControlConfig = loadControlConfig();

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
};

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 64 * 1024) throw new OrgError('That request is too large.', 413);
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
    return body as Record<string, unknown>;
  } catch {
    throw new OrgError('That request body is not valid JSON.', 400);
  }
}

function cookie(req: http.IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name)
      return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return undefined;
}

function setSession(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ownerId: string | null,
): void {
  // Behind a proxy that ends TLS, the proxy says whether the browser used https.
  const https = req.headers['x-forwarded-proto'] === 'https' || 'encrypted' in req.socket;
  const value = ownerId ? encodeURIComponent(store.sessionFor(ownerId)) : '';
  const maxAge = ownerId ? SESSION_TTL_SEC : 0;
  res.setHeader(
    'set-cookie',
    `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${https ? '; Secure' : ''}`,
  );
}

/** Refuses cross-site requests that change state, since the session rides on a cookie. */
function sameOrigin(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '')
    .split(',')[0]!
    .trim();
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function keyMatches(given: string, key: string | null): boolean {
  if (!key) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Operators hold CONTROL_ADMIN_API_KEY; without one set, only localhost may act as operator. */
function isOperator(req: http.IncomingMessage): boolean {
  const header = req.headers.authorization ?? '';
  if (header.startsWith('Bearer ')) return keyMatches(header.slice(7), config.adminApiKey);
  if (config.adminApiKey) return false;
  const addr = req.socket.remoteAddress ?? '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function baseUrl(req: http.IncomingMessage): string {
  if (config.publicUrl) return config.publicUrl;
  const proto =
    req.headers['x-forwarded-proto'] === 'https' || 'encrypted' in req.socket ? 'https' : 'http';
  const host = String(
    req.headers['x-forwarded-host'] ?? req.headers.host ?? `127.0.0.1:${config.port}`,
  )
    .split(',')[0]!
    .trim();
  return `${proto}://${host}`;
}

/** The address a request came from, as the proxy in front reports it. */
function clientIp(req: http.IncomingMessage): string {
  const forwarded = String(req.headers['x-forwarded-for'] ?? '')
    .split(',')[0]
    ?.trim();
  return forwarded || req.socket.remoteAddress || 'unknown';
}

// ---------- sign-up rate limiting ----------

const signupAttempts = new Map<string, number[]>();

function tooManySignups(ip: string): boolean {
  const now = Date.now();
  const hour = now - 3600_000;
  const recent = (signupAttempts.get(ip) ?? []).filter((at) => at > hour);
  if (signupAttempts.size > 10_000) {
    for (const [key, times] of signupAttempts)
      if (times.every((at) => at <= hour)) signupAttempts.delete(key);
  }
  if (recent.length >= config.signupsPerHour) {
    signupAttempts.set(ip, recent);
    return true;
  }
  recent.push(now);
  signupAttempts.set(ip, recent);
  return false;
}

// ---------- state ----------

let store: OrgStore;
let usage: UsageStore;
let meter: Meter;

/** Provisions in flight, so a second request for one org is a no-op rather than a second build. */
const building = new Set<string>();

/**
 * Starts a build in the background and returns at once. Failures are kept on the org record,
 * which the dashboard shows, so nothing is lost by not awaiting it here.
 */
function startProvisioning(org: OrgRecord, owner: OwnerRecord, notify: boolean): void {
  if (building.has(org.id)) return;
  building.add(org.id);
  void (async () => {
    try {
      const done = await provision(org, owner, store, config);
      if (notify) {
        await sendReady(config, owner.email, owner.name, {
          name: done.name,
          url: instanceUrl(done, config),
        }).catch((err: unknown) => console.error('[control] could not send the ready email:', err));
      }
      console.log(`[control] ${org.slug} is active`);
    } catch (err) {
      console.error(
        `[control] provisioning ${org.slug} failed:`,
        err instanceof Error ? err.message : err,
      );
    } finally {
      building.delete(org.id);
    }
  })();
}

/** The org a request names, checked to belong to the signed-in owner. */
function ownedOrg(owner: OwnerRecord, id: string): OrgRecord {
  const org = store.orgById(id);
  if (!org || org.ownerId !== owner.id) throw new OrgError('No such instance.', 404);
  return org;
}

// ---------- routes ----------

async function handlePublic(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
): Promise<boolean> {
  if (req.method === 'GET' && url.pathname === '/healthz') {
    sendJson(res, 200, { ok: true });
    return true;
  }

  // What the sign-up form needs before anyone has signed in.
  if (req.method === 'GET' && url.pathname === '/api/config') {
    sendJson(res, 200, { baseDomain: config.baseDomain });
    return true;
  }

  // Whether a name is free, for the sign-up form.
  const slugCheck = /^\/api\/slugs\/([^/]+)$/.exec(url.pathname);
  if (req.method === 'GET' && slugCheck) {
    try {
      const slug = cleanSlug(decodeURIComponent(slugCheck[1]!));
      const available = store.slugAvailable(slug);
      sendJson(res, 200, {
        slug,
        available,
        host: `${slug}.${config.baseDomain}`,
        ...(available ? {} : { reason: 'That name is taken. Pick another.' }),
      });
    } catch (err) {
      if (!(err instanceof OrgError)) throw err;
      sendJson(res, 200, { available: false, reason: err.message });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/signup') {
    if (!sameOrigin(req)) throw new OrgError('cross-site request refused', 403);
    if (tooManySignups(clientIp(req))) {
      throw new OrgError('Too many sign-ups from this address. Try again later.', 429);
    }
    const body = await readJson(req);
    const { owner, org, verifyToken } = await store.signUp({
      email: body.email,
      name: body.name,
      password: body.password,
      orgName: body.orgName,
      slug: body.slug,
    });
    const link = `${baseUrl(req)}/verify/${verifyToken}`;
    await sendVerification(config, owner.email, owner.name, link).catch((err: unknown) =>
      console.error('[control] could not send the confirmation email:', err),
    );
    // The instance is built only once the address is confirmed, so a typo costs nothing.
    sendJson(res, 201, {
      ok: true,
      email: owner.email,
      org: store.publicOrg(org),
      needsVerification: true,
    });
    return true;
  }

  const verify = /^\/verify\/([A-Za-z0-9_-]{16,64})$/.exec(url.pathname);
  if (req.method === 'GET' && verify) {
    try {
      const { owner, orgs } = await store.verify(verify[1]!);
      // Confirming signs them in, and starts the build for anything still waiting.
      setSession(req, res, owner.id);
      for (const org of orgs) {
        if (org.status === 'pending') {
          await store.claimForProvisioning(org.id);
          startProvisioning(org, owner, true);
        }
      }
      res.writeHead(302, { location: '/dashboard' });
      res.end();
    } catch (err) {
      if (!(err instanceof OrgError)) throw err;
      res.writeHead(302, { location: `/?error=${encodeURIComponent(err.message)}` });
      res.end();
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/signin') {
    if (!sameOrigin(req)) throw new OrgError('cross-site request refused', 403);
    const body = await readJson(req);
    const owner = await store.signIn(body.email, body.password);
    setSession(req, res, owner.id);
    sendJson(res, 200, { ok: true, verified: owner.verified });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/signout') {
    setSession(req, res, null);
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/resend') {
    if (!sameOrigin(req)) throw new OrgError('cross-site request refused', 403);
    const body = await readJson(req);
    const email = normalizeEmail(body.email);
    const owner = store.ownerByEmail(email);
    // Always the same answer, so this does not become a way to test which addresses exist.
    if (owner && !owner.verified) {
      const token = await store.newVerifyToken(owner.id);
      await sendVerification(
        config,
        owner.email,
        owner.name,
        `${baseUrl(req)}/verify/${token}`,
      ).catch((err: unknown) =>
        console.error('[control] could not send the confirmation email:', err),
      );
    }
    sendJson(res, 200, { ok: true });
    return true;
  }

  return false;
}

async function handleOwner(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
): Promise<boolean> {
  if (
    !url.pathname.startsWith('/api/orgs') &&
    url.pathname !== '/api/me' &&
    url.pathname !== '/api/password'
  ) {
    return false;
  }

  const owner = store.ownerForSession(cookie(req, SESSION_COOKIE));
  if (!owner) throw new OrgError('Sign in first.', 401);
  if (req.method !== 'GET' && !sameOrigin(req))
    throw new OrgError('cross-site request refused', 403);

  if (req.method === 'GET' && url.pathname === '/api/me') {
    sendJson(res, 200, {
      owner: { id: owner.id, email: owner.email, name: owner.name, verified: owner.verified },
      orgs: store.orgsOf(owner.id).map((org) => ({
        ...store.publicOrg(org),
        usage: usage.month(org.id),
        quotas: usage.quotas(org.id, store.limitsFor(org, config.planLimits)),
      })),
      limits: { orgsPerOwner: config.orgsPerOwner },
      plan: config.planLimits,
      quotaEnforce: config.quotaEnforce,
      baseDomain: config.baseDomain,
    });
    return true;
  }

  // Changing the password here signs out this account's other sessions. It does not reach an
  // instance: that was seeded with a copy of the hash and has its own password from then on.
  if (req.method === 'POST' && url.pathname === '/api/password') {
    const body = await readJson(req);
    await store.changePassword(owner.id, body.current, body.next);
    setSession(req, res, owner.id);
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/orgs') {
    const body = await readJson(req);
    const org = await store.addOrg(
      owner.id,
      { orgName: body.orgName, slug: body.slug },
      config.orgsPerOwner,
    );
    await store.claimForProvisioning(org.id);
    startProvisioning(org, owner, false);
    sendJson(res, 202, { org: store.publicOrg(org) });
    return true;
  }

  const one = /^\/api\/orgs\/([0-9a-f-]{36})(\/[a-z-]+)?$/.exec(url.pathname);
  if (!one) return false;
  const org = ownedOrg(owner, one[1]!);
  const action = one[2];

  if (req.method === 'GET' && !action) {
    // The keys an owner needs for the SDK, shown only to the owner of this org.
    sendJson(res, 200, {
      ...store.publicOrg(org),
      usage: usage.month(org.id),
      quotas: usage.quotas(org.id, store.limitsFor(org, config.planLimits)),
      instance: org.instance
        ? {
            apiKey: org.instance.apiKey,
            adminApiKey: org.instance.adminApiKey,
            mediaPortBase: org.instance.mediaPortBase,
            workerCount: org.instance.workerCount,
          }
        : null,
    });
    return true;
  }

  // Day by day, for the dashboard's usage view.
  if (req.method === 'GET' && action === '/usage') {
    const since = url.searchParams.get('since') ?? undefined;
    sendJson(res, 200, {
      days: usage.days(org.id, since),
      month: usage.month(org.id),
      quotas: usage.quotas(org.id, store.limitsFor(org, config.planLimits)),
    });
    return true;
  }

  /**
   * The origins the instance will allow. An instance reads CORS_ORIGINS from its environment at
   * start, so this restarts its container — which drops anyone in a call. Unchanged origins
   * restart nothing.
   */
  if (req.method === 'PATCH' && !action) {
    const body = await readJson(req);
    const origins = cleanOrigins(body.corsOrigins);
    const changed = await store.setCorsOrigins(org.id, origins);
    if (!changed) {
      sendJson(res, 200, { org: store.publicOrg(org), restarted: false });
      return true;
    }
    if (org.status !== 'active') {
      // Not running: the new origins are kept and take effect when it next starts.
      sendJson(res, 200, { org: store.publicOrg(org), restarted: false });
      return true;
    }
    await recreate(org, store, config);
    sendJson(res, 200, { org: store.publicOrg(org), restarted: true });
    return true;
  }

  if (req.method === 'POST' && action === '/provision') {
    if (!owner.verified) throw new OrgError('Confirm your email address first.', 403);
    await store.claimForProvisioning(org.id);
    startProvisioning(org, owner, false);
    sendJson(res, 202, { org: store.publicOrg(org) });
    return true;
  }

  if (req.method === 'POST' && action === '/rotate-key') {
    const body = await readJson(req);
    // Rolling the signing secret drops anyone in a call, so it is never the default.
    const instance = await recreate(org, store, config, {
      apiKey: body.apiKey !== false,
      adminApiKey: body.adminApiKey === true,
      jwtSecret: body.jwtSecret === true,
    });
    sendJson(res, 200, { apiKey: instance.apiKey, adminApiKey: instance.adminApiKey });
    return true;
  }

  if (req.method === 'POST' && action === '/suspend') {
    await suspend(org, store);
    await store.setSuspendedReason(org.id, 'owner');
    sendJson(res, 200, { org: store.publicOrg(org) });
    return true;
  }

  if (req.method === 'POST' && action === '/resume') {
    // Starting it only for the meter to stop it again within the minute helps nobody.
    if (meter.overQuota(org)) {
      throw new OrgError(
        'This server is over its limit for the month. Delete recordings you no longer need, or wait for the month to turn over.',
        409,
      );
    }
    await resume(org, store, config);
    await store.setSuspendedReason(org.id, null);
    sendJson(res, 200, { org: store.publicOrg(org) });
    return true;
  }

  if (req.method === 'DELETE' && !action) {
    // Typing the name back is the only guard on deleting the recordings with it.
    const body = await readJson(req);
    if (String(body.confirm ?? '') !== org.slug) {
      throw new OrgError(`Type "${org.slug}" to confirm. This deletes its recordings too.`, 400);
    }
    await destroy(org, store);
    usage.forget(org.id);
    await usage.flush();
    sendJson(res, 200, { ok: true });
    return true;
  }

  return false;
}

async function handleOperator(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
): Promise<boolean> {
  if (!url.pathname.startsWith('/admin/')) return false;
  if (!isOperator(req)) throw new OrgError('Operator key required.', 401);

  if (req.method === 'GET' && url.pathname === '/admin/preflight') {
    sendJson(res, 200, { problems: await preflight(config) });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/admin/orgs') {
    sendJson(res, 200, {
      orgs: store.allOrgs().map((org) => {
        const owner = store.ownerById(org.ownerId);
        const limits = store.limitsFor(org, config.planLimits);
        return {
          ...store.publicOrg(org),
          owner: owner ? { email: owner.email, name: owner.name, verified: owner.verified } : null,
          container: org.instance?.container ?? null,
          mediaPortBase: org.instance?.mediaPortBase ?? null,
          limits,
          onPlan: org.limits === null,
          usage: usage.month(org.id),
          quotas: usage.quotas(org.id, limits),
        };
      }),
    });
    return true;
  }

  const one = /^\/admin\/orgs\/([0-9a-f-]{36})(\/[a-z-]+)?$/.exec(url.pathname);
  if (!one) return false;
  const org = store.orgById(one[1]!);
  if (!org) throw new OrgError('No such instance.', 404);
  const action = one[2];

  if (req.method === 'GET' && action === '/usage') {
    sendJson(res, 200, {
      days: usage.days(org.id, url.searchParams.get('since') ?? undefined),
      month: usage.month(org.id),
      quotas: usage.quotas(org.id, store.limitsFor(org, config.planLimits)),
    });
    return true;
  }

  /**
   * Raises or removes one org's monthly limits. This is how an operator un-sticks an org the
   * meter suspended: resuming alone would last only until the next tick, because the usage that
   * tripped the limit is still there.
   *
   * `{ "limits": null }` puts the org back on the configured plan; 0 means no limit.
   */
  if (req.method === 'PUT' && action === '/limits') {
    const body = await readJson(req);
    if (body.limits === null) {
      await store.setLimits(org.id, null);
    } else {
      const given = (body.limits ?? body) as Record<string, unknown>;
      const participantMinutes = Number(given.participantMinutes);
      const storageGb = Number(given.storageGb);
      if (!Number.isFinite(participantMinutes) || participantMinutes < 0) {
        throw new OrgError('participantMinutes must be 0 or more (0 means no limit).');
      }
      if (!Number.isFinite(storageGb) || storageGb < 0) {
        throw new OrgError('storageGb must be 0 or more (0 means no limit).');
      }
      await store.setLimits(org.id, { participantMinutes, storageGb });
    }
    const limits = store.limitsFor(org, config.planLimits);
    sendJson(res, 200, {
      limits,
      onPlan: org.limits === null,
      quotas: usage.quotas(org.id, limits),
    });
    return true;
  }

  if (req.method === 'POST' && action === '/suspend') {
    await suspend(org, store);
    await store.setSuspendedReason(org.id, 'operator');
    sendJson(res, 200, { org: store.publicOrg(org) });
    return true;
  }
  if (req.method === 'POST' && action === '/resume') {
    // An operator may start an org that is over its limit; raise its limits too, or the next
    // metering tick stops it again. The response says so rather than leaving it a surprise.
    const over = meter.overQuota(org);
    await resume(org, store, config);
    await store.setSuspendedReason(org.id, null);
    sendJson(res, 200, {
      org: store.publicOrg(org),
      ...(over
        ? {
            warning:
              'This org is still over its limit; raise it with PUT /limits or the meter will stop it again.',
          }
        : {}),
    });
    return true;
  }
  if (req.method === 'DELETE' && !action) {
    await destroy(org, store);
    usage.forget(org.id);
    await usage.flush();
    sendJson(res, 200, { ok: true });
    return true;
  }

  return false;
}

/** A file under `dir`, or null if the path escapes it or there is nothing there. */
async function fileWithin(dir: string, rel: string): Promise<string | null> {
  const file = path.resolve(dir, `.${rel}`);
  if (!file.startsWith(dir + path.sep)) return null;
  try {
    return (await stat(file)).isFile() ? file : null;
  } catch {
    return null;
  }
}

async function serveStatic(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
): Promise<void> {
  const page = url.pathname === '/' || url.pathname === '/dashboard' || url.pathname === '/signin';
  const rel = page ? '/index.html' : decodeURIComponent(url.pathname);
  // This app's own files win; anything it does not have is looked for among the room app's, so
  // both share one stylesheet, theme script, icon sprite and font.
  const file =
    (await fileWithin(config.publicDir, rel)) ?? (await fileWithin(config.sharedDir, rel));
  if (!file) {
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
    return;
  }
  const body = await readFile(file);
  res.writeHead(200, {
    'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
    'content-length': body.length,
    'cache-control': page ? 'no-store' : 'public, max-age=300',
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

async function handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  try {
    if (await handlePublic(req, res, url)) return;
    if (await handleOwner(req, res, url)) return;
    if (await handleOperator(req, res, url)) return;
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, url);
    sendJson(res, 404, { error: 'No such endpoint.' });
  } catch (err) {
    if (err instanceof OrgError || err instanceof AccountError) {
      sendJson(res, err.status, { error: err.message });
      return;
    }
    console.error('[control]', err);
    if (!res.headersSent) sendJson(res, 500, { error: 'Something went wrong. Try again.' });
    else res.end();
  }
}

/** The cookie-signing secret: from the environment, else generated once and kept on disk. */
async function loadSecret(): Promise<string> {
  if (config.secret) return config.secret;
  try {
    const saved = (await readFile(config.secretFile, 'utf8')).trim();
    if (saved) return saved;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const made = randomBytes(48).toString('base64url');
  await mkdir(path.dirname(config.secretFile), { recursive: true });
  await writeFile(config.secretFile, `${made}\n`, { mode: 0o600 });
  await chmod(config.secretFile, 0o600).catch(() => undefined);
  return made;
}

async function start(): Promise<void> {
  const secret = await loadSecret();
  store = new OrgStore(config.orgsFile, secret, config.baseDomain);
  await store.load();
  usage = new UsageStore(config.usageFile);
  await usage.load();
  meter = new Meter(store, usage, config);

  for (const problem of await preflight(config)) console.warn(`[control] ${problem}`);
  if (!config.mail) {
    console.warn('[control] no mailer configured: confirmation links are written to this log.');
  } else if (config.mail.transport === 'api') {
    console.log(`[control] email goes through ${config.mail.url} as ${config.mail.from}`);
  }

  const server = http.createServer((req, res) => {
    void handleHttp(req, res);
  });
  server.listen(config.port, config.host, () => {
    console.log(`[control] listening on http://${config.host}:${config.port}`);
    console.log(
      `[control] instances answer on *.${config.baseDomain || '(CONTROL_BASE_DOMAIN unset)'}`,
    );
  });
  meter.start();

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      meter.stop();
      // Whatever the last tick counted would otherwise be lost.
      void usage.flush().finally(() => server.close(() => process.exit(0)));
      setTimeout(() => process.exit(0), 5000).unref();
    });
  }
}

await start();
