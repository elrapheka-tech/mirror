// SPDX-License-Identifier: Apache-2.0
// Email and password accounts, invite links, and signed session cookies.
//
// Sign-up is invite only: the first account is created through a one-time setup and becomes
// the admin; everyone after that joins through an invite link an admin made. Accounts live in
// one JSON file, written readable by the server user only. Sessions are stateless signed
// cookies; each user has a session version, so a password change or removal signs them out.
import { createHash, createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export type Role = 'admin' | 'member';

interface UserRecord {
  id: string;
  email: string;
  name: string;
  role: Role;
  passwordHash: string;
  sessionVersion: number;
  createdAt: number;
  /** Secret in the user's calendar feed URL; made on first use, replaceable. */
  calendarToken?: string;
}

interface InviteRecord {
  id: string;
  tokenHash: string;
  /** When set, only this address can accept. */
  email: string | null;
  role: Role;
  createdAt: number;
  expiresAt: number;
  createdBy: string;
  /** Set for a password reset link: accepting it sets this account's password. */
  userId?: string;
}

export interface AccountsFile {
  version: 1;
  users: UserRecord[];
  invites: InviteRecord[];
}

/** What browsers see about a user. */
export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  createdAt: number;
}

export interface PublicInvite {
  id: string;
  email: string | null;
  role: Role;
  createdAt: number;
  expiresAt: number;
}

export const SESSION_COOKIE = 'mirror_session';
export const SESSION_TTL_SEC = 30 * 24 * 3600;
const INVITE_TTL_MS = 7 * 24 * 3600 * 1000;
const RESET_TTL_MS = 24 * 3600 * 1000;
export const MIN_PASSWORD = 8;
const MAX_PASSWORD = 200;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** A refusal meant for the person who asked; the message is safe to show. */
export class AccountError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

function scryptAsync(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p }, (err, key) =>
      err ? reject(err) : resolve(key),
    ),
  );
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt);
  return `scrypt$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export async function checkPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, salt, hash] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64url');
  const given = await scryptAsync(password, Buffer.from(salt, 'base64url'));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Spent on unknown emails too, so a login's timing does not reveal which addresses exist. */
const DUMMY_HASH = hashPassword(randomUUID());

/**
 * The contents of a fresh `accounts.json` holding one admin, for a server that has not started
 * yet. The control plane writes this into a new instance's data volume so the admin account is
 * already taken: otherwise the first visitor to a fresh instance claims it through `/auth/setup`.
 *
 * It takes a hash, not a password, so a caller that already holds one (the control plane keeps
 * the owner's for its own sign-in) never has to keep the password itself to seed an instance.
 */
export function seedAdminAccounts(input: { email: string; name: string; passwordHash: string }): AccountsFile {
  return {
    version: 1,
    users: [
      {
        id: randomUUID(),
        email: normalizeEmail(input.email),
        name: cleanName(input.name),
        role: 'admin',
        passwordHash: input.passwordHash,
        sessionVersion: 1,
        createdAt: Date.now(),
      },
    ],
    invites: [],
  };
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('base64url');
}

export function normalizeEmail(raw: unknown): string {
  const email = String(raw ?? '').trim().toLowerCase();
  if (!EMAIL.test(email) || email.length > 254) throw new AccountError('Enter a valid email address.');
  return email;
}

export function cleanName(raw: unknown): string {
  const name = String(raw ?? '').trim().replace(/\s+/g, ' ').slice(0, 64);
  if (!name) throw new AccountError('Enter your name.');
  return name;
}

export function cleanPassword(raw: unknown): string {
  const password = String(raw ?? '');
  if (password.length < MIN_PASSWORD) throw new AccountError(`Use a password of at least ${MIN_PASSWORD} characters.`);
  if (password.length > MAX_PASSWORD) throw new AccountError(`Use a password of at most ${MAX_PASSWORD} characters.`);
  return password;
}

function toPublic(u: UserRecord): PublicUser {
  return { id: u.id, email: u.email, name: u.name, role: u.role, createdAt: u.createdAt };
}

export class AccountStore {
  private file: string;
  private secret: string;
  private data: AccountsFile = { version: 1, users: [], invites: [] };
  /** Failed sign-ins per email, to slow down password guessing. */
  private failures = new Map<string, { count: number; until: number; last: number }>();
  /** Serializes writes so concurrent changes never interleave. */
  private writing: Promise<void> = Promise.resolve();

  constructor(file: string, secret: string) {
    this.file = file;
    this.secret = secret;
  }

  async load(): Promise<void> {
    try {
      const saved = JSON.parse(await readFile(this.file, 'utf8')) as Partial<AccountsFile>;
      this.data = { version: 1, users: saved.users ?? [], invites: saved.invites ?? [] };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  private save(): Promise<void> {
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

  get setupNeeded(): boolean {
    return this.data.users.length === 0;
  }

  private byEmail(email: string): UserRecord | undefined {
    return this.data.users.find((u) => u.email === email);
  }

  private byId(id: string): UserRecord | undefined {
    return this.data.users.find((u) => u.id === id);
  }

  private async addUser(email: string, name: string, password: string, role: Role): Promise<UserRecord> {
    const passwordHash = await hashPassword(password);
    // Checked after the slow hash, so two requests for one email cannot both get through.
    if (this.byEmail(email)) throw new AccountError('An account with this email already exists. Sign in instead.', 409);
    const user: UserRecord = {
      id: randomUUID(),
      email,
      name,
      role,
      passwordHash,
      sessionVersion: 1,
      createdAt: Date.now(),
    };
    this.data.users.push(user);
    return user;
  }

  /** Creates the first account, which is the admin. Refused once any account exists. */
  async setup(input: { email: unknown; name: unknown; password: unknown }): Promise<PublicUser> {
    const email = normalizeEmail(input.email);
    const name = cleanName(input.name);
    const password = cleanPassword(input.password);
    if (!this.setupNeeded) throw new AccountError('This server is already set up. Sign in instead.', 409);
    const user = await this.addUser(email, name, password, 'admin');
    if (this.data.users.length > 1) {
      this.data.users = this.data.users.filter((u) => u !== user);
      throw new AccountError('This server is already set up. Sign in instead.', 409);
    }
    await this.save();
    return toPublic(user);
  }

  async login(emailRaw: unknown, passwordRaw: unknown): Promise<PublicUser> {
    const email = String(emailRaw ?? '').trim().toLowerCase();
    const password = String(passwordRaw ?? '');
    const now = Date.now();
    const failed = this.failures.get(email);
    if (failed && failed.until > now) {
      const minutes = Math.ceil((failed.until - now) / 60_000);
      throw new AccountError(`Too many attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`, 429);
    }
    const user = this.byEmail(email);
    const ok = user ? await checkPassword(password, user.passwordHash) : (await checkPassword(password, await DUMMY_HASH), false);
    if (!ok || !user) {
      // Misses older than 15 minutes are forgotten.
      const count = (failed && failed.last > now - 15 * 60_000 ? failed.count : 0) + 1;
      // Five free tries, then a lockout that grows with each further miss, capped at 15 minutes.
      const until = count >= 5 ? now + Math.min(15, count - 4) * 60_000 : 0;
      this.failures.set(email, { count, until, last: now });
      if (this.failures.size > 10_000) {
        for (const [key, f] of this.failures) if (f.last < now - 15 * 60_000 && f.until < now) this.failures.delete(key);
      }
      throw new AccountError('That email and password don’t match.', 401);
    }
    this.failures.delete(email);
    return toPublic(user);
  }

  // ---------- sessions ----------

  /** A cookie value: user id, session version, and expiry, signed. */
  sessionFor(userId: string): string {
    const user = this.byId(userId);
    if (!user) throw new AccountError('No such account.', 404);
    const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
    const body = Buffer.from(JSON.stringify({ u: user.id, v: user.sessionVersion, exp })).toString('base64url');
    const sig = createHmac('sha256', this.secret).update(`session.${body}`).digest('base64url');
    return `${body}.${sig}`;
  }

  /** The signed-in user for a cookie value, or null if it is missing, forged, stale, or expired. */
  userForSession(value: string | undefined): PublicUser | null {
    if (!value) return null;
    const [body, sig] = value.split('.');
    if (!body || !sig) return null;
    const expected = createHmac('sha256', this.secret).update(`session.${body}`).digest();
    const given = Buffer.from(sig, 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    try {
      const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { u: string; v: number; exp: number };
      if (claims.exp < Date.now() / 1000) return null;
      const user = this.byId(claims.u);
      if (!user || user.sessionVersion !== claims.v) return null;
      return toPublic(user);
    } catch {
      return null;
    }
  }

  // ---------- profile ----------

  async rename(userId: string, nameRaw: unknown): Promise<PublicUser> {
    const user = this.byId(userId);
    if (!user) throw new AccountError('No such account.', 404);
    user.name = cleanName(nameRaw);
    await this.save();
    return toPublic(user);
  }

  /** Changes a password and signs out every other session of that account. */
  async changePassword(userId: string, currentRaw: unknown, nextRaw: unknown): Promise<void> {
    const user = this.byId(userId);
    if (!user) throw new AccountError('No such account.', 404);
    if (!(await checkPassword(String(currentRaw ?? ''), user.passwordHash))) {
      throw new AccountError('Your current password is wrong.', 401);
    }
    user.passwordHash = await hashPassword(cleanPassword(nextRaw));
    user.sessionVersion++;
    await this.save();
  }

  // ---------- admin ----------

  /** The account with this email, if any (for matching meeting invitees). */
  findByEmail(email: string): PublicUser | null {
    const user = this.byEmail(email.trim().toLowerCase());
    return user ? toPublic(user) : null;
  }

  findById(id: string): PublicUser | null {
    const user = this.byId(id);
    return user ? toPublic(user) : null;
  }

  /** The token in this user's private calendar feed URL, made on first use. */
  async calendarToken(userId: string): Promise<string> {
    const user = this.byId(userId);
    if (!user) throw new AccountError('No such account.', 404);
    if (!user.calendarToken) {
      user.calendarToken = randomBytes(24).toString('base64url');
      await this.save();
    }
    return user.calendarToken;
  }

  /** Replaces the feed token, so an old feed URL that leaked stops working. */
  async resetCalendarToken(userId: string): Promise<string> {
    const user = this.byId(userId);
    if (!user) throw new AccountError('No such account.', 404);
    user.calendarToken = randomBytes(24).toString('base64url');
    await this.save();
    return user.calendarToken;
  }

  userForCalendarToken(token: string): PublicUser | null {
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return null;
    const user = this.data.users.find((u) => u.calendarToken && u.calendarToken === token);
    return user ? toPublic(user) : null;
  }

  users(): PublicUser[] {
    return this.data.users.map(toPublic).sort((a, b) => a.createdAt - b.createdAt);
  }

  invites(): PublicInvite[] {
    const now = Date.now();
    return this.data.invites
      .filter((i) => i.expiresAt > now && !i.userId)
      .map(({ id, email, role, createdAt, expiresAt }) => ({ id, email, role, createdAt, expiresAt }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Makes an invite and returns its secret token, which is shown once and stored only hashed. */
  async createInvite(by: string, input: { email?: unknown; role?: unknown }): Promise<{ token: string; invite: PublicInvite }> {
    const email = input.email ? normalizeEmail(input.email) : null;
    const role: Role = input.role === 'admin' ? 'admin' : 'member';
    if (email && this.byEmail(email)) throw new AccountError('Someone with this email already has an account.', 409);
    const now = Date.now();
    // Expired invites are dropped whenever a new one is made, so the file stays small.
    this.data.invites = this.data.invites.filter((i) => i.expiresAt > now && (!email || i.email !== email));
    const token = randomBytes(24).toString('base64url');
    const record: InviteRecord = {
      id: randomUUID(),
      tokenHash: sha256(token),
      email,
      role,
      createdAt: now,
      expiresAt: now + INVITE_TTL_MS,
      createdBy: by,
    };
    this.data.invites.push(record);
    await this.save();
    return { token, invite: { id: record.id, email, role, createdAt: now, expiresAt: record.expiresAt } };
  }

  /** Makes a one-time link that lets a user choose a new password. Older reset links stop working. */
  async createReset(by: string, userId: string): Promise<{ token: string; expiresAt: number }> {
    const user = this.byId(userId);
    if (!user) throw new AccountError('No such account.', 404);
    const now = Date.now();
    this.data.invites = this.data.invites.filter((i) => i.expiresAt > now && i.userId !== userId);
    const token = randomBytes(24).toString('base64url');
    const expiresAt = now + RESET_TTL_MS;
    this.data.invites.push({
      id: randomUUID(),
      tokenHash: sha256(token),
      email: user.email,
      role: user.role,
      createdAt: now,
      expiresAt,
      createdBy: by,
      userId,
    });
    await this.save();
    return { token, expiresAt };
  }

  private findInvite(token: string): InviteRecord | undefined {
    const hash = sha256(token);
    return this.data.invites.find((i) => i.tokenHash === hash && i.expiresAt > Date.now());
  }

  /** What the invite page needs to know, or null if the link is unknown or expired. */
  describeInvite(token: string): { email: string | null; reset: boolean } | null {
    const invite = this.findInvite(token);
    return invite ? { email: invite.email, reset: Boolean(invite.userId) } : null;
  }

  async acceptInvite(token: string, input: { email: unknown; name: unknown; password: unknown }): Promise<PublicUser> {
    const invite = this.findInvite(token);
    if (!invite) throw new AccountError('This invite link has expired or was already used. Ask your admin for a new one.', 410);
    if (invite.userId) {
      const existing = this.byId(invite.userId);
      if (!existing) throw new AccountError('This account was removed.', 410);
      const passwordHash = await hashPassword(cleanPassword(input.password));
      if (!this.data.invites.includes(invite)) throw new AccountError('This link was just used. Ask your admin for a new one.', 410);
      existing.passwordHash = passwordHash;
      existing.sessionVersion++;
      this.failures.delete(existing.email);
      this.data.invites = this.data.invites.filter((i) => i !== invite);
      await this.save();
      return toPublic(existing);
    }
    const email = invite.email ?? normalizeEmail(input.email);
    const name = cleanName(input.name);
    const password = cleanPassword(input.password);
    // The password hash takes a moment; check the invite is still unused once it is done.
    const user = await this.addUser(email, name, password, invite.role);
    if (!this.data.invites.includes(invite)) {
      this.data.users = this.data.users.filter((u) => u !== user);
      throw new AccountError('This invite link was just used. Ask your admin for a new one.', 410);
    }
    this.data.invites = this.data.invites.filter((i) => i !== invite);
    await this.save();
    return toPublic(user);
  }

  async revokeInvite(id: string): Promise<void> {
    const before = this.data.invites.length;
    this.data.invites = this.data.invites.filter((i) => i.id !== id);
    if (this.data.invites.length === before) throw new AccountError('No such invite.', 404);
    await this.save();
  }

  private admins(): number {
    return this.data.users.filter((u) => u.role === 'admin').length;
  }

  async setRole(actorId: string, userId: string, roleRaw: unknown): Promise<PublicUser> {
    const user = this.byId(userId);
    if (!user) throw new AccountError('No such account.', 404);
    const role: Role = roleRaw === 'admin' ? 'admin' : 'member';
    if (user.role === 'admin' && role === 'member') {
      if (this.admins() === 1) throw new AccountError('Make someone else an admin first; a server needs one.', 409);
      if (user.id === actorId) throw new AccountError('Ask another admin to change your role.', 409);
    }
    user.role = role;
    await this.save();
    return toPublic(user);
  }

  async remove(actorId: string, userId: string): Promise<void> {
    const user = this.byId(userId);
    if (!user) throw new AccountError('No such account.', 404);
    if (user.id === actorId) throw new AccountError('You can’t remove your own account.', 409);
    if (user.role === 'admin' && this.admins() === 1) throw new AccountError('A server needs at least one admin.', 409);
    this.data.users = this.data.users.filter((u) => u !== user);
    await this.save();
  }
}
