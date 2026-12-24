// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { checkPassword } from '@mirror/signaling/accounts';

import { cleanOrigins, cleanSlug, OrgError, OrgStore } from '../src/orgs.ts';

const dirs: string[] = [];

async function freshStore(): Promise<OrgStore> {
  const dir = await mkdtemp(path.join(tmpdir(), 'mirror-control-'));
  dirs.push(dir);
  const store = new OrgStore(path.join(dir, 'orgs.json'), 'test-secret', 'meet.example.com');
  await store.load();
  return store;
}

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const signup = {
  email: 'ada@example.com',
  name: 'Ada Lovelace',
  password: 'correct horse battery',
  orgName: 'Acme Inc',
  slug: 'acme',
};

// ---------- slugs ----------

test('a slug becomes a hostname label', () => {
  assert.equal(cleanSlug('Acme'), 'acme');
  assert.equal(cleanSlug(' my-team '), 'my-team');
});

test('slugs that would break a hostname or a container name are refused', () => {
  for (const bad of ['ab', '-acme', 'acme-', 'ACME!', 'a'.repeat(33), 'my_team', 'my team', '']) {
    assert.throws(() => cleanSlug(bad), OrgError, `expected "${bad}" to be refused`);
  }
});

test('names the platform keeps for itself are refused', () => {
  for (const reserved of ['www', 'api', 'admin', 'mail', 'turn']) {
    assert.throws(() => cleanSlug(reserved), OrgError);
  }
});

test('a punycode prefix cannot be used to spoof a hostname', () => {
  assert.throws(() => cleanSlug('xn--80ak6aa92e'), OrgError);
});

// ---------- sign-up ----------

test('signing up registers an owner and an org that is not built yet', async () => {
  const store = await freshStore();
  const { owner, org, verifyToken } = await store.signUp(signup);
  assert.equal(owner.email, 'ada@example.com');
  assert.equal(owner.verified, false);
  assert.equal(org.status, 'pending');
  assert.equal(org.instance, null);
  assert.ok(verifyToken.length >= 16);
  assert.equal(store.publicOrg(org).url, null, 'no URL until it is active');
});

test('the owner’s password is kept only as a hash', async () => {
  const store = await freshStore();
  await store.signUp(signup);
  const owner = store.ownerByEmail('ada@example.com');
  assert.ok(owner);
  assert.match(owner.passwordHash, /^scrypt\$/);
  assert.equal(owner.passwordHash.includes(signup.password), false);
});

test('a taken name is refused', async () => {
  const store = await freshStore();
  await store.signUp(signup);
  await assert.rejects(
    () => store.signUp({ ...signup, email: 'grace@example.com' }),
    (err: OrgError) => err.status === 409,
  );
});

test('an address that never confirmed may sign up again', async () => {
  const store = await freshStore();
  await store.signUp(signup);
  const second = await store.signUp({ ...signup, orgName: 'Acme Two', slug: 'acme-two' });
  assert.equal(second.org.slug, 'acme-two');
  assert.equal(store.orgsOf(second.owner.id).length, 1, 'the abandoned attempt is gone');
  assert.equal(store.slugAvailable('acme'), true, 'and so is the name it had reserved');
});

test('a confirmed address is told to sign in instead', async () => {
  const store = await freshStore();
  const { verifyToken } = await store.signUp(signup);
  await store.verify(verifyToken);
  await assert.rejects(
    () => store.signUp({ ...signup, slug: 'acme-again' }),
    (err: OrgError) => err.status === 409,
  );
});

// ---------- verification ----------

test('confirming an address leaves the org ready to build', async () => {
  const store = await freshStore();
  const { verifyToken } = await store.signUp(signup);
  const { owner, orgs } = await store.verify(verifyToken);
  assert.equal(owner.verified, true);
  assert.equal(orgs.length, 1);
  assert.equal(orgs[0]?.status, 'pending');
});

test('an unknown or reused confirmation link is refused', async () => {
  const store = await freshStore();
  const { verifyToken } = await store.signUp(signup);
  await store.verify(verifyToken);
  await assert.rejects(() => store.verify(verifyToken), OrgError);
  await assert.rejects(() => store.verify('not-a-real-token'), OrgError);
});

// ---------- sign-in and sessions ----------

test('sign-in needs the right password', async () => {
  const store = await freshStore();
  await store.signUp(signup);
  const owner = await store.signIn(signup.email, signup.password);
  assert.equal(owner.email, signup.email);
  await assert.rejects(
    () => store.signIn(signup.email, 'wrong'),
    (err: OrgError) => err.status === 401,
  );
  await assert.rejects(
    () => store.signIn('nobody@example.com', 'wrong'),
    (err: OrgError) => err.status === 401,
  );
});

test('repeated misses lock an address out for a while', async () => {
  const store = await freshStore();
  await store.signUp(signup);
  for (let i = 0; i < 5; i++) await store.signIn(signup.email, 'wrong').catch(() => {});
  await assert.rejects(
    () => store.signIn(signup.email, signup.password),
    (err: OrgError) => err.status === 429,
  );
});

test('a session cookie round-trips, and a forged one does not', async () => {
  const store = await freshStore();
  const { owner } = await store.signUp(signup);
  const cookie = store.sessionFor(owner.id);
  assert.equal(store.ownerForSession(cookie)?.id, owner.id);
  assert.equal(store.ownerForSession(undefined), null);
  assert.equal(store.ownerForSession('garbage'), null);
  assert.equal(store.ownerForSession(`${cookie}x`), null);
});

test('a cookie signed with another secret is refused by a server that knows the owner', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mirror-control-'));
  dirs.push(dir);
  const file = path.join(dir, 'orgs.json');
  const mine = new OrgStore(file, 'test-secret', 'meet.example.com');
  await mine.load();
  const { owner } = await mine.signUp(signup);

  // Same registry, different signing secret: the owner exists, so only the signature can refuse.
  const forged = new OrgStore(file, 'another-secret', 'meet.example.com');
  await forged.load();
  assert.ok(forged.ownerById(owner.id), 'the second store knows this owner');
  assert.equal(mine.ownerForSession(forged.sessionFor(owner.id)), null);
});

test('signing up again with the very same details is not blocked by the first attempt', async () => {
  const store = await freshStore();
  await store.signUp(signup);
  const again = await store.signUp(signup);
  assert.equal(again.org.slug, 'acme');
  assert.equal(store.orgsOf(again.owner.id).length, 1);
});

// ---------- lifecycle ----------

test('one owner is held to the configured number of instances', async () => {
  const store = await freshStore();
  const { verifyToken, owner } = await store.signUp(signup);
  await store.verify(verifyToken);
  await assert.rejects(
    () => store.addOrg(owner.id, { orgName: 'Second', slug: 'second' }, 1),
    (err: OrgError) => err.status === 409,
  );
  const added = await store.addOrg(owner.id, { orgName: 'Second', slug: 'second' }, 2);
  assert.equal(added.status, 'pending');
  assert.equal(store.orgsOf(owner.id).length, 2);
});

test('an unconfirmed owner cannot add an instance', async () => {
  const store = await freshStore();
  const { owner } = await store.signUp(signup);
  await assert.rejects(
    () => store.addOrg(owner.id, { orgName: 'Second', slug: 'second' }, 5),
    (err: OrgError) => err.status === 403,
  );
});

test('an org can only be claimed for building once', async () => {
  const store = await freshStore();
  const { org } = await store.signUp(signup);
  await store.claimForProvisioning(org.id);
  await assert.rejects(
    () => store.claimForProvisioning(org.id),
    (err: OrgError) => err.status === 409,
  );
});

test('an active org reports its URL and its port block', async () => {
  const store = await freshStore();
  const { org } = await store.signUp(signup);
  await store.setInstance(org.id, {
    container: 'mirror-org-acme',
    dataVolume: 'mirror-org-acme-data',
    recordingsVolume: 'mirror-org-acme-recordings',
    mediaPortBase: 41000,
    workerCount: 2,
    apiKey: 'k',
    adminApiKey: 'a',
    jwtSecret: 's',
  });
  await store.setStatus(org.id, 'active');
  const fresh = store.orgById(org.id);
  assert.ok(fresh);
  assert.equal(store.publicOrg(fresh).url, 'https://acme.meet.example.com');
  assert.ok(fresh.activatedAt);
  assert.deepEqual(store.takenPortBases(), [{ base: 41000, count: 2 }]);
});

test('an interrupted build is marked for a retry when the registry is reloaded', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mirror-control-'));
  dirs.push(dir);
  const file = path.join(dir, 'orgs.json');
  const first = new OrgStore(file, 'test-secret', 'meet.example.com');
  await first.load();
  const { org } = await first.signUp(signup);
  await first.claimForProvisioning(org.id);

  const second = new OrgStore(file, 'test-secret', 'meet.example.com');
  await second.load();
  const reloaded = second.orgById(org.id);
  assert.equal(reloaded?.status, 'failed');
  assert.match(reloaded?.lastError ?? '', /restarted/);
});

// ---------- allowed origins ----------

test('origins are normalised to scheme and host', () => {
  assert.deepEqual(cleanOrigins('https://app.example.com/'), ['https://app.example.com']);
  assert.deepEqual(cleanOrigins(' http://localhost:3000 '), ['http://localhost:3000']);
  assert.deepEqual(cleanOrigins(['https://a.com', 'https://b.com']), [
    'https://a.com',
    'https://b.com',
  ]);
});

test('origins can be given as a comma or newline separated list', () => {
  assert.deepEqual(cleanOrigins('https://a.com, https://b.com'), [
    'https://a.com',
    'https://b.com',
  ]);
  assert.deepEqual(cleanOrigins('https://a.com\nhttps://b.com\n'), [
    'https://a.com',
    'https://b.com',
  ]);
});

test('an origin with a path, or no scheme, is refused', () => {
  for (const bad of [
    'app.example.com',
    'https://app.example.com/callback',
    'ftp://a.com',
    '://x',
  ]) {
    assert.throws(() => cleanOrigins(bad), OrgError, `expected "${bad}" to be refused`);
  }
});

test('duplicates collapse and nothing is empty', () => {
  assert.deepEqual(cleanOrigins('https://a.com,https://a.com/,,  '), ['https://a.com']);
  assert.deepEqual(cleanOrigins(''), []);
});

test('an unreasonable number of origins is refused', () => {
  const many = Array.from({ length: 21 }, (_, i) => `https://a${i}.com`);
  assert.throws(() => cleanOrigins(many), OrgError);
});

test('setting the same origins again reports no change, so nothing restarts', async () => {
  const store = await freshStore();
  const { org } = await store.signUp(signup);
  assert.equal(await store.setCorsOrigins(org.id, ['https://a.com']), true);
  assert.equal(await store.setCorsOrigins(org.id, ['https://a.com']), false);
  assert.equal(await store.setCorsOrigins(org.id, ['https://a.com', 'https://b.com']), true);
  assert.deepEqual(store.publicOrg(store.orgById(org.id)!).corsOrigins, [
    'https://a.com',
    'https://b.com',
  ]);
});

// ---------- limits ----------

const PLAN = { participantMinutes: 10_000, storageGb: 10 };

test('an org is on the plan until it is given its own limits', async () => {
  const store = await freshStore();
  const { org } = await store.signUp(signup);
  assert.deepEqual(store.limitsFor(store.orgById(org.id)!, PLAN), PLAN);

  await store.setLimits(org.id, { participantMinutes: 50_000, storageGb: 100 });
  assert.deepEqual(store.limitsFor(store.orgById(org.id)!, PLAN), {
    participantMinutes: 50_000,
    storageGb: 100,
  });

  await store.setLimits(org.id, null);
  assert.deepEqual(store.limitsFor(store.orgById(org.id)!, PLAN), PLAN);
});

test('why an instance is stopped is recorded', async () => {
  const store = await freshStore();
  const { org } = await store.signUp(signup);
  await store.setSuspendedReason(org.id, 'quota');
  assert.equal(store.publicOrg(store.orgById(org.id)!).suspendedReason, 'quota');
  await store.setSuspendedReason(org.id, null);
  assert.equal(store.publicOrg(store.orgById(org.id)!).suspendedReason, null);
});

// ---------- password change ----------

test('an owner changes their own password and stays signed in here', async () => {
  const store = await freshStore();
  const { owner } = await store.signUp(signup);
  await store.changePassword(owner.id, signup.password, 'a brand new password');
  await assert.rejects(() => store.signIn(signup.email, signup.password), OrgError);
  const back = await store.signIn(signup.email, 'a brand new password');
  assert.equal(back.id, owner.id);
});

test('changing the password signs out every other session', async () => {
  const store = await freshStore();
  const { owner } = await store.signUp(signup);
  const old = store.sessionFor(owner.id);
  assert.ok(store.ownerForSession(old));
  await store.changePassword(owner.id, signup.password, 'a brand new password');
  assert.equal(store.ownerForSession(old), null, 'the cookie from before is dead');
  assert.ok(store.ownerForSession(store.sessionFor(owner.id)), 'a fresh one works');
});

test('the current password has to be right, and the new one has to be different', async () => {
  const store = await freshStore();
  const { owner } = await store.signUp(signup);
  await assert.rejects(
    () => store.changePassword(owner.id, 'not it', 'a brand new password'),
    (err: OrgError) => err.status === 401,
  );
  await assert.rejects(
    () => store.changePassword(owner.id, signup.password, signup.password),
    OrgError,
  );
  // Password rules come from the signaling account code, which refuses with its own error type;
  // both carry the status the API answers with.
  await assert.rejects(
    () => store.changePassword(owner.id, signup.password, 'short'),
    (err: { status?: number; message: string }) =>
      err.status === 400 && /8 characters/.test(err.message),
  );
});

test('an instance keeps the password it was seeded with when the owner changes theirs', async () => {
  const store = await freshStore();
  const { owner } = await store.signUp(signup);
  // What provisioning copied into the instance's accounts.json.
  const seeded = store.ownerById(owner.id)!.passwordHash;
  await store.changePassword(owner.id, signup.password, 'a brand new password');
  assert.notEqual(store.ownerById(owner.id)!.passwordHash, seeded);
  // The two diverge on purpose: the control plane cannot reach into a running instance's file.
  assert.ok(await checkPassword(signup.password, seeded), 'the instance still has the old one');
});
