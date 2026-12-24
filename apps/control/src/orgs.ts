// SPDX-License-Identifier: Apache-2.0
// The org registry: owners, their orgs, and what was provisioned for each one.
//
// One JSON file, written readable by the server user only, in the same shape as the signaling
// server's accounts file. An org is one Mirror instance: the record holds the slug it answers
// on, the Docker names that were created for it, its block of media UDP ports, and the keys an
// instance was started with. Those keys are kept as given, not hashed, because an org has to be
// able to read its API key back to use the SDK — the same posture as the AI provider keys in
// `data/settings.json`.
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  checkPassword,
  hashPassword,
  normalizeEmail,
  cleanName,
  cleanPassword,
} from '@mirror/signaling/accounts';

import type { UsageLimits } from './config.ts';

/**
 * `pending` has no instance yet: the owner has not confirmed their address. `provisioning` is
 * mid-build, `failed` kept the reason in `lastError`, `suspended` still has its volumes but no
 * running container, and `deleting` is on its way out.
 */
export type OrgStatus = 'pending' | 'provisioning' | 'active' | 'suspended' | 'failed' | 'deleting';

export interface OrgInstance {
  /** Docker container name, and the hostname Traefik routes to inside the proxy network. */
  container: string;
  dataVolume: string;
  recordingsVolume: string;
  /** First of `workerCount` consecutive UDP ports published on the host. */
  mediaPortBase: number;
  workerCount: number;
  /** Everything the instance needs to sign tokens and answer machine callers. */
  apiKey: string;
  adminApiKey: string;
  jwtSecret: string;
}

export interface OrgRecord {
  id: string;
  slug: string;
  name: string;
  ownerId: string;
  status: OrgStatus;
  createdAt: number;
  activatedAt: number | null;
  instance: OrgInstance | null;
  lastError: string | null;
  /**
   * Browser origins allowed to read the instance's public endpoints, for an SDK client served
   * from somewhere other than the instance itself. The instance reads these from its environment
   * at start, so changing them recreates its container.
   */
  corsOrigins: string[];
  /** Per-org override of the plan's monthly limits. Null: the configured plan applies. */
  limits: UsageLimits | null;
  /** Why an instance is stopped: `quota` was the meter, `operator` or `owner` was a person. */
  suspendedReason: SuspendReason | null;
  /** The month an approaching-limit warning was last sent, so it is sent once. */
  quotaWarnedMonth: string | null;
}

export type SuspendReason = 'quota' | 'operator' | 'owner';

export interface OwnerRecord {
  id: string;
  email: string;
  name: string;
  passwordHash: string;
  sessionVersion: number;
  /** Until the address is confirmed, nothing is provisioned. */
  verified: boolean;
  verifyTokenHash: string | null;
  verifyExpiresAt: number;
  createdAt: number;
}

interface RegistryFile {
  version: 1;
  owners: OwnerRecord[];
  orgs: OrgRecord[];
}

/** What a browser sees about an owner. */
export interface PublicOwner {
  id: string;
  email: string;
  name: string;
  verified: boolean;
}

/** What a browser sees about an org. The API key is only shown to the org's own owner. */
export interface PublicOrg {
  id: string;
  slug: string;
  name: string;
  status: OrgStatus;
  createdAt: number;
  activatedAt: number | null;
  url: string | null;
  lastError: string | null;
  corsOrigins: string[];
  suspendedReason: SuspendReason | null;
}

export const SESSION_COOKIE = 'mirror_control_session';
export const SESSION_TTL_SEC = 30 * 24 * 3600;
const VERIFY_TTL_MS = 3 * 24 * 3600 * 1000;

/** A refusal meant for the person who asked; the message is safe to show. */
export class OrgError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/**
 * Slugs become a hostname label, a Docker object name, and part of a Traefik router name, so
 * they are lowercase, start and end with a letter or digit, and leave room for prefixes.
 */
const SLUG = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/;

/**
 * Names an instance must never answer on: they either belong to the control plane itself or are
 * the sort of subdomain a mail or certificate check expects to find somewhere else.
 */
const RESERVED = new Set([
  'admin',
  'api',
  'app',
  'apps',
  'assets',
  'auth',
  'billing',
  'blog',
  'cdn',
  'control',
  'dashboard',
  'demo',
  'dev',
  'docs',
  'files',
  'ftp',
  'git',
  'help',
  'imap',
  'internal',
  'localhost',
  'login',
  'mail',
  'media',
  'mirror',
  'mx',
  'ns',
  'ns1',
  'ns2',
  'pop',
  'portal',
  'root',
  'signup',
  'smtp',
  'staging',
  'static',
  'status',
  'support',
  'test',
  'turn',
  'vpn',
  'www',
]);

export function cleanSlug(raw: unknown): string {
  const slug = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (!SLUG.test(slug)) {
    throw new OrgError('Use 3 to 32 characters: lowercase letters, digits, and dashes inside.');
  }
  if (slug.startsWith('xn--')) throw new OrgError('That name is not available.');
  if (RESERVED.has(slug)) throw new OrgError('That name is reserved. Pick another.');
  return slug;
}

/**
 * Browser origins, as the instance's `CORS_ORIGINS` wants them: scheme and host with no path and
 * no trailing slash. A comma is the separator the instance splits on, so it cannot appear in one.
 */
export function cleanOrigins(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : String(raw ?? '').split(/[\n,]/);
  const origins: string[] = [];
  for (const entry of list) {
    const text = String(entry ?? '')
      .trim()
      .replace(/\/+$/, '');
    if (!text) continue;
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      throw new OrgError(
        `"${text}" is not an origin. Use the scheme and host, like https://app.example.com.`,
      );
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new OrgError(`"${text}" must start with https:// or http://.`);
    }
    if (url.pathname !== '/' || url.search || url.hash) {
      throw new OrgError(`"${text}" must be an origin only, with no path.`);
    }
    const origin = url.origin;
    if (!origins.includes(origin)) origins.push(origin);
  }
  if (origins.length > 20)
    throw new OrgError('That is more than 20 origins; list only the ones you serve from.');
  return origins;
}

export function cleanOrgName(raw: unknown): string {
  const name = String(raw ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 64);
  if (!name) throw new OrgError('Enter your organisation’s name.');
  return name;
}

function sha256(text: string): string {
  return createHmac('sha256', 'verify').update(text).digest('base64url');
}

function toPublicOwner(o: OwnerRecord): PublicOwner {
  return { id: o.id, email: o.email, name: o.name, verified: o.verified };
}

export class OrgStore {
  private file: string;
  private secret: string;
  private baseDomain: string;
  private data: RegistryFile = { version: 1, owners: [], orgs: [] };
  /** Serializes writes so concurrent changes never interleave. */
  private writing: Promise<void> = Promise.resolve();

  constructor(file: string, secret: string, baseDomain: string) {
    this.file = file;
    this.secret = secret;
    this.baseDomain = baseDomain;
  }

  async load(): Promise<void> {
    try {
      const saved = JSON.parse(await readFile(this.file, 'utf8')) as Partial<RegistryFile>;
      this.data = { version: 1, owners: saved.owners ?? [], orgs: saved.orgs ?? [] };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    // Records written before these fields existed, so the rest of the code need not ask.
    for (const org of this.data.orgs) {
      org.corsOrigins ??= [];
      org.limits ??= null;
      org.suspendedReason ??= null;
      org.quotaWarnedMonth ??= null;
    }
    // A provisioning run cannot survive a restart, so anything mid-build is marked for a retry.
    for (const org of this.data.orgs) {
      if (org.status === 'provisioning') {
        org.status = 'failed';
        org.lastError = 'The server restarted while this instance was being created. Try again.';
      }
    }
  }

  save(): Promise<void> {
    const snapshot = JSON.stringify(this.data, null, 2);
    this.writing = this.writing.then(async () => {
      await mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, snapshot, { mode: 0o600 });
      await rename(tmp, this.file);
      await chmod(this.file, 0o600).catch(() => undefined);
    });
    return this.writing;
  }

  publicOrg(org: OrgRecord): PublicOrg {
    return {
      id: org.id,
      slug: org.slug,
      name: org.name,
      status: org.status,
      createdAt: org.createdAt,
      activatedAt: org.activatedAt,
      url: org.status === 'active' ? `https://${org.slug}.${this.baseDomain}` : null,
      lastError: org.lastError,
      corsOrigins: org.corsOrigins,
      suspendedReason: org.suspendedReason,
    };
  }

  // ---------- lookups ----------

  ownerById(id: string): OwnerRecord | undefined {
    return this.data.owners.find((o) => o.id === id);
  }

  ownerByEmail(email: string): OwnerRecord | undefined {
    return this.data.owners.find((o) => o.email === email);
  }

  orgById(id: string): OrgRecord | undefined {
    return this.data.orgs.find((o) => o.id === id);
  }

  orgBySlug(slug: string): OrgRecord | undefined {
    return this.data.orgs.find((o) => o.slug === slug);
  }

  orgsOf(ownerId: string): OrgRecord[] {
    return this.data.orgs
      .filter((o) => o.ownerId === ownerId)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  allOrgs(): OrgRecord[] {
    return [...this.data.orgs].sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Port blocks already handed out, so the allocator can skip them. */
  takenPortBases(): { base: number; count: number }[] {
    return this.data.orgs
      .filter((o): o is OrgRecord & { instance: OrgInstance } => o.instance !== null)
      .map((o) => ({ base: o.instance.mediaPortBase, count: o.instance.workerCount }));
  }

  /**
   * Free for the taking: unused by any org. `exceptOwner` ignores that owner's own unconfirmed
   * reservations, so signing up again with the same details is not blocked by the first attempt.
   */
  slugAvailable(slug: string, exceptOwner?: string): boolean {
    return !this.data.orgs.some(
      (o) =>
        o.slug === slug &&
        !(exceptOwner !== undefined && o.ownerId === exceptOwner && o.status === 'pending'),
    );
  }

  // ---------- sign-up and sign-in ----------

  /**
   * Registers an owner and their first org in one step, both unprovisioned. Returns the
   * verification token, which is shown once and stored only hashed.
   *
   * An address that signed up but never confirmed may sign up again: the record is replaced, so
   * a mistyped org name or a lost email is not a dead end. An address that did confirm is told
   * to sign in, which does reveal that the address is registered — the honest trade for a
   * self-serve product where the same message has to serve both cases.
   */
  async signUp(input: {
    email: unknown;
    name: unknown;
    password: unknown;
    orgName: unknown;
    slug: unknown;
  }): Promise<{ owner: PublicOwner; org: OrgRecord; verifyToken: string }> {
    const email = normalizeEmail(input.email);
    const name = cleanName(input.name);
    const password = cleanPassword(input.password);
    const orgName = cleanOrgName(input.orgName);
    const slug = cleanSlug(input.slug);

    const existing = this.ownerByEmail(email);
    if (existing?.verified) {
      throw new OrgError('An account with this email already exists. Sign in instead.', 409);
    }
    if (!this.slugAvailable(slug, existing?.id))
      throw new OrgError('That name is taken. Pick another.', 409);

    const passwordHash = await hashPassword(password);
    // Checked again after the slow hash, so two sign-ups for one name cannot both get through.
    if (!this.slugAvailable(slug, existing?.id))
      throw new OrgError('That name is taken. Pick another.', 409);
    if (this.ownerByEmail(email)?.verified) {
      throw new OrgError('An account with this email already exists. Sign in instead.', 409);
    }

    // Replace an unconfirmed earlier attempt and anything it reserved.
    if (existing) {
      this.data.orgs = this.data.orgs.filter(
        (o) => o.ownerId !== existing.id || o.status !== 'pending',
      );
      this.data.owners = this.data.owners.filter((o) => o.id !== existing.id);
    }

    const verifyToken = randomBytes(24).toString('base64url');
    const now = Date.now();
    const owner: OwnerRecord = {
      id: randomUUID(),
      email,
      name,
      passwordHash,
      sessionVersion: 1,
      verified: false,
      verifyTokenHash: sha256(verifyToken),
      verifyExpiresAt: now + VERIFY_TTL_MS,
      createdAt: now,
    };
    const org: OrgRecord = {
      id: randomUUID(),
      slug,
      name: orgName,
      ownerId: owner.id,
      status: 'pending',
      createdAt: now,
      activatedAt: null,
      instance: null,
      lastError: null,
      corsOrigins: [],
      limits: null,
      suspendedReason: null,
      quotaWarnedMonth: null,
    };
    this.data.owners.push(owner);
    this.data.orgs.push(org);
    await this.save();
    return { owner: toPublicOwner(owner), org, verifyToken };
  }

  /** Confirms an address. The org is still `pending`; the caller provisions it next. */
  async verify(token: string): Promise<{ owner: OwnerRecord; orgs: OrgRecord[] }> {
    const hash = sha256(token);
    const owner = this.data.owners.find((o) => o.verifyTokenHash === hash);
    if (!owner) throw new OrgError('This confirmation link is not valid. Ask for a new one.', 410);
    if (!owner.verified && owner.verifyExpiresAt < Date.now()) {
      throw new OrgError('This confirmation link has expired. Ask for a new one.', 410);
    }
    owner.verified = true;
    owner.verifyTokenHash = null;
    await this.save();
    return { owner, orgs: this.orgsOf(owner.id) };
  }

  /** A fresh confirmation token for an address that has not confirmed yet. */
  async newVerifyToken(ownerId: string): Promise<string> {
    const owner = this.ownerById(ownerId);
    if (!owner) throw new OrgError('No such account.', 404);
    if (owner.verified) throw new OrgError('This address is already confirmed.', 409);
    const token = randomBytes(24).toString('base64url');
    owner.verifyTokenHash = sha256(token);
    owner.verifyExpiresAt = Date.now() + VERIFY_TTL_MS;
    await this.save();
    return token;
  }

  /** Failed sign-ins per email, to slow down password guessing. */
  private failures = new Map<string, { count: number; until: number; last: number }>();

  async signIn(emailRaw: unknown, passwordRaw: unknown): Promise<OwnerRecord> {
    const email = String(emailRaw ?? '')
      .trim()
      .toLowerCase();
    const password = String(passwordRaw ?? '');
    const now = Date.now();
    const failed = this.failures.get(email);
    if (failed && failed.until > now) {
      const minutes = Math.ceil((failed.until - now) / 60_000);
      throw new OrgError(
        `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
        429,
      );
    }
    const owner = this.ownerByEmail(email);
    const ok = owner ? await checkPassword(password, owner.passwordHash) : false;
    if (!ok || !owner) {
      // Misses older than 15 minutes are forgotten.
      const count = (failed && failed.last > now - 15 * 60_000 ? failed.count : 0) + 1;
      // Five free tries, then a lockout that grows with each further miss, capped at 15 minutes.
      const until = count >= 5 ? now + Math.min(15, count - 4) * 60_000 : 0;
      this.failures.set(email, { count, until, last: now });
      if (this.failures.size > 10_000) {
        for (const [key, f] of this.failures)
          if (f.last < now - 15 * 60_000 && f.until < now) this.failures.delete(key);
      }
      throw new OrgError('That email and password don’t match.', 401);
    }
    this.failures.delete(email);
    return owner;
  }

  // ---------- sessions ----------

  /** A cookie value: owner id, session version, and expiry, signed. */
  sessionFor(ownerId: string): string {
    const owner = this.ownerById(ownerId);
    if (!owner) throw new OrgError('No such account.', 404);
    const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
    const body = Buffer.from(
      JSON.stringify({ u: owner.id, v: owner.sessionVersion, exp }),
    ).toString('base64url');
    const sig = createHmac('sha256', this.secret).update(`session.${body}`).digest('base64url');
    return `${body}.${sig}`;
  }

  /** The signed-in owner for a cookie value, or null if it is missing, forged, stale, or expired. */
  ownerForSession(value: string | undefined): OwnerRecord | null {
    if (!value) return null;
    const [body, sig] = value.split('.');
    if (!body || !sig) return null;
    const expected = createHmac('sha256', this.secret).update(`session.${body}`).digest();
    const given = Buffer.from(sig, 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    try {
      const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as {
        u: string;
        v: number;
        exp: number;
      };
      if (claims.exp < Date.now() / 1000) return null;
      const owner = this.ownerById(claims.u);
      if (!owner || owner.sessionVersion !== claims.v) return null;
      return owner;
    } catch {
      return null;
    }
  }

  // ---------- org lifecycle ----------

  /** Adds another org for an owner who already has one, up to the configured limit. */
  async addOrg(
    ownerId: string,
    input: { orgName: unknown; slug: unknown },
    limit: number,
  ): Promise<OrgRecord> {
    const owner = this.ownerById(ownerId);
    if (!owner) throw new OrgError('No such account.', 404);
    if (!owner.verified) throw new OrgError('Confirm your email address first.', 403);
    const name = cleanOrgName(input.orgName);
    const slug = cleanSlug(input.slug);
    const mine = this.orgsOf(ownerId).filter((o) => o.status !== 'deleting');
    if (mine.length >= limit) {
      throw new OrgError(
        `This account is limited to ${limit} instance${limit === 1 ? '' : 's'}.`,
        409,
      );
    }
    if (!this.slugAvailable(slug)) throw new OrgError('That name is taken. Pick another.', 409);
    const org: OrgRecord = {
      id: randomUUID(),
      slug,
      name,
      ownerId,
      status: 'pending',
      createdAt: Date.now(),
      activatedAt: null,
      instance: null,
      lastError: null,
      corsOrigins: [],
      limits: null,
      suspendedReason: null,
      quotaWarnedMonth: null,
    };
    this.data.orgs.push(org);
    await this.save();
    return org;
  }

  /**
   * Moves an org to `provisioning` and hands back the record, or refuses if it is already
   * being built. Claiming the status before any Docker call is what keeps two requests from
   * creating the same instance twice.
   */
  async claimForProvisioning(orgId: string): Promise<OrgRecord> {
    const org = this.orgById(orgId);
    if (!org) throw new OrgError('No such instance.', 404);
    if (org.status === 'provisioning')
      throw new OrgError('This instance is already being created.', 409);
    if (org.status === 'active') throw new OrgError('This instance is already running.', 409);
    if (org.status === 'deleting') throw new OrgError('This instance is being removed.', 409);
    org.status = 'provisioning';
    org.lastError = null;
    await this.save();
    return org;
  }

  async setStatus(
    orgId: string,
    status: OrgStatus,
    lastError: string | null = null,
  ): Promise<void> {
    const org = this.orgById(orgId);
    if (!org) return;
    org.status = status;
    org.lastError = lastError;
    if (status === 'active' && org.activatedAt === null) org.activatedAt = Date.now();
    await this.save();
  }

  async setInstance(orgId: string, instance: OrgInstance): Promise<void> {
    const org = this.orgById(orgId);
    if (!org) throw new OrgError('No such instance.', 404);
    org.instance = instance;
    await this.save();
  }

  async removeOrg(orgId: string): Promise<void> {
    this.data.orgs = this.data.orgs.filter((o) => o.id !== orgId);
    await this.save();
  }

  /**
   * Replaces the origins the instance will allow. Returns whether anything actually changed, so
   * a caller only restarts the container when it has to.
   */
  async setCorsOrigins(orgId: string, origins: string[]): Promise<boolean> {
    const org = this.orgById(orgId);
    if (!org) throw new OrgError('No such instance.', 404);
    const same =
      org.corsOrigins.length === origins.length &&
      org.corsOrigins.every((o, i) => o === origins[i]);
    if (same) return false;
    org.corsOrigins = origins;
    await this.save();
    return true;
  }

  /** A per-org override of the plan's monthly limits. Null puts the org back on the plan. */
  async setLimits(orgId: string, limits: UsageLimits | null): Promise<void> {
    const org = this.orgById(orgId);
    if (!org) throw new OrgError('No such instance.', 404);
    org.limits = limits;
    await this.save();
  }

  /** The limits that apply to an org: its own override, else the plan's. */
  limitsFor(org: OrgRecord, plan: UsageLimits): UsageLimits {
    return org.limits ?? plan;
  }

  async setSuspendedReason(orgId: string, reason: SuspendReason | null): Promise<void> {
    const org = this.orgById(orgId);
    if (!org) return;
    org.suspendedReason = reason;
    await this.save();
  }

  /** Records that this month's approaching-limit warning has gone out. */
  async markQuotaWarned(orgId: string, month: string): Promise<void> {
    const org = this.orgById(orgId);
    if (!org) return;
    org.quotaWarnedMonth = month;
    await this.save();
  }

  /** Changes an owner's password and signs out every other session of that account. */
  async changePassword(ownerId: string, currentRaw: unknown, nextRaw: unknown): Promise<void> {
    const owner = this.ownerById(ownerId);
    if (!owner) throw new OrgError('No such account.', 404);
    if (!(await checkPassword(String(currentRaw ?? ''), owner.passwordHash))) {
      throw new OrgError('Your current password is wrong.', 401);
    }
    const next = cleanPassword(nextRaw);
    if (await checkPassword(next, owner.passwordHash)) {
      throw new OrgError('That is the password you already have.');
    }
    // Only this account's sign-in here changes. An instance was seeded with a copy of the old
    // hash and keeps its own password from then on; it has its own reset, under Settings.
    owner.passwordHash = await hashPassword(next);
    owner.sessionVersion++;
    await this.save();
  }
}
