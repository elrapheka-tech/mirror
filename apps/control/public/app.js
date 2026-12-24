// SPDX-License-Identifier: Apache-2.0
// Sign-up, sign-in, and the owner's dashboard.
//
// Building a server takes a couple of minutes, so the dashboard polls while anything is still
// provisioning and stops once everything has settled.

const views = ['signup', 'signin', 'verify', 'dashboard'];

function show(name) {
  for (const v of views) document.getElementById(`view-${v}`).hidden = v !== name;
}

function setError(id, message) {
  const el = document.getElementById(id);
  el.textContent = message ?? '';
  el.hidden = !message;
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...options.headers,
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

// ---------- sign up ----------

let baseDomain = '';

const signupForm = document.getElementById('signup-form');
const slugInput = signupForm.elements.slug;
const slugHint = document.getElementById('slug-hint');

/** Fills the address from the organisation's name until the owner types one themselves. */
let slugEdited = false;
signupForm.elements.orgName.addEventListener('input', (e) => {
  if (slugEdited) return;
  slugInput.value = e.target.value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  checkSlug();
});
slugInput.addEventListener('input', () => {
  slugEdited = true;
  checkSlug();
});

let slugTimer;
function checkSlug() {
  clearTimeout(slugTimer);
  const slug = slugInput.value.trim();
  if (!slug) {
    slugHint.textContent = '3 to 32 characters: lowercase letters, digits, and dashes.';
    slugHint.className = 'hint';
    return;
  }
  slugTimer = setTimeout(async () => {
    try {
      const body = await api(`/api/slugs/${encodeURIComponent(slug)}`);
      slugHint.textContent = body.available ? `${body.host} is free.` : body.reason;
      slugHint.className = `hint ${body.available ? 'good' : 'bad'}`;
    } catch (err) {
      slugHint.textContent = err.message;
      slugHint.className = 'hint bad';
    }
  }, 250);
}

signupForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  setError('signup-error', '');
  const button = signupForm.querySelector('button');
  button.disabled = true;
  const data = Object.fromEntries(new FormData(signupForm));
  try {
    const body = await api('/api/signup', { method: 'POST', body: JSON.stringify(data) });
    document.getElementById('verify-email').textContent = body.email;
    show('verify');
  } catch (err) {
    setError('signup-error', err.message);
  } finally {
    button.disabled = false;
  }
});

// ---------- sign in ----------

const signinForm = document.getElementById('signin-form');
signinForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  setError('signin-error', '');
  const button = signinForm.querySelector('button');
  button.disabled = true;
  try {
    await api('/api/signin', {
      method: 'POST',
      body: JSON.stringify(Object.fromEntries(new FormData(signinForm))),
    });
    await loadDashboard();
  } catch (err) {
    setError('signin-error', err.message);
  } finally {
    button.disabled = false;
  }
});

document.getElementById('resend').addEventListener('click', async () => {
  const email = document.getElementById('verify-email').textContent;
  await api('/api/resend', { method: 'POST', body: JSON.stringify({ email }) }).catch(() => {});
  document.getElementById('resend-ok').hidden = false;
});

const passwordForm = document.getElementById('password-form');
passwordForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  setError('password-error', '');
  document.getElementById('password-ok').hidden = true;
  const button = passwordForm.querySelector('button');
  button.disabled = true;
  try {
    await api('/api/password', {
      method: 'POST',
      body: JSON.stringify(Object.fromEntries(new FormData(passwordForm))),
    });
    passwordForm.reset();
    document.getElementById('password-ok').hidden = false;
  } catch (err) {
    setError('password-error', err.message);
  } finally {
    button.disabled = false;
  }
});

document.getElementById('signout').addEventListener('click', async () => {
  await api('/api/signout', { method: 'POST' }).catch(() => {});
  location.href = '/';
});

for (const link of document.querySelectorAll('[data-go]')) {
  link.addEventListener('click', (e) => {
    e.preventDefault();
    show(link.dataset.go);
  });
}

// ---------- dashboard ----------

const NOTE = {
  pending: 'Confirm your email address to start the build.',
  provisioning: 'Building your server. This takes a couple of minutes.',
  suspended: 'Stopped. Nothing is lost; resume when you need it.',
  deleting: 'Being removed.',
};

function snippetFor(url) {
  return `import { mintToken } from '@elesh/mirror-client/server';

const token = await mintToken({
  url: '${url}',
  apiKey: process.env.MIRROR_API_KEY,
  room: 'daily-standup',
  identity: 'user_123',
  name: 'Ada',
});`;
}

/** One labelled bar per limit. A limit of 0 is no limit, so it is shown as a plain figure. */
function renderQuota(label, quota, format) {
  const row = document.createElement('div');
  row.className = 'bar-row';
  const share = Math.min(1, quota.share);
  const state = quota.over ? 'over' : share >= 0.8 ? 'near' : '';
  row.innerHTML =
    `<span class="bar-label">${label}</span>` +
    (quota.limit > 0
      ? `<span class="bar"><span class="bar-fill ${state}" style="width:${(share * 100).toFixed(1)}%"></span></span>` +
        `<span class="bar-figure">${format(quota.used)} / ${format(quota.limit)}</span>`
      : `<span class="bar-figure wide">${format(quota.used)} <small>(no limit)</small></span>`);
  return row;
}

const num = (n) => Math.round(n).toLocaleString('en-GB');
const gb = (n) => `${n.toFixed(1)} GB`;

function renderOrg(org) {
  const node = document.getElementById('tpl-org').content.cloneNode(true);
  const root = node.querySelector('.org');
  root.dataset.id = org.id;
  node.querySelector('.org-name').textContent = org.name;

  const status = node.querySelector('.status');
  status.textContent = org.status;
  status.classList.add(org.status);
  if (org.status === 'provisioning') status.classList.add('spin');

  const urlEl = node.querySelector('.org-url');
  if (org.url) {
    const a = document.createElement('a');
    a.href = org.url;
    a.textContent = org.url;
    urlEl.append(a);
  } else {
    urlEl.textContent = `${org.slug}.${baseDomain}`;
  }

  node.querySelector('.org-note').textContent =
    org.status === 'failed' ? org.lastError || 'The build failed.' : (NOTE[org.status] ?? '');

  const actions = {
    retry: org.status === 'failed' || org.status === 'pending',
    suspend: org.status === 'active',
    resume: org.status === 'suspended',
    rotate: org.status === 'active',
    delete: org.status !== 'deleting' && org.status !== 'provisioning',
  };
  for (const [name, visible] of Object.entries(actions)) {
    node.querySelector(`.act-${name}`).hidden = !visible;
  }

  const open = node.querySelector('.k-open');
  if (org.url) {
    open.href = org.url;
    open.hidden = false;
  }

  if (org.status === 'active') {
    node.querySelector('.keys').hidden = false;
    node.querySelector('.k-url').textContent = org.url;
    const snippet = node.querySelector('.snippet');
    snippet.textContent = snippetFor(org.url);
    snippet.hidden = false;
  }

  // Worth showing whenever an instance exists, including while stopped for passing a limit.
  const METERED = ['active', 'suspended', 'failed'];
  if (org.quotas && METERED.includes(org.status)) {
    const usage = node.querySelector('.usage');
    const bars = node.querySelector('.bars');
    bars.append(renderQuota('Participant minutes', org.quotas.participantMinutes, num));
    bars.append(renderQuota('Recording storage', org.quotas.storageGb, gb));
    const note = node.querySelector('.usage-note');
    if (org.suspendedReason === 'quota') {
      note.textContent =
        'Stopped for the rest of the month. Deleting recordings frees storage straight away; then press Resume.';
    } else if (org.quotas.over) {
      note.textContent = 'Over the limit for this month.';
    } else if (org.usage) {
      note.textContent = `Peak ${org.usage.peakParticipants} at once, ${num(org.usage.recordingMinutes)} recording minutes.`;
    }
    usage.hidden = false;
  }

  if (org.status === 'active' || org.status === 'suspended') {
    const origins = node.querySelector('.origins');
    node.querySelector('.origins-input').value = (org.corsOrigins ?? []).join('\n');
    origins.hidden = false;
  }
  return node;
}

async function act(root, run) {
  const buttons = root.querySelectorAll('button, a');
  for (const b of buttons) b.disabled = true;
  setError('dash-error', '');
  try {
    await run();
    await loadDashboard();
  } catch (err) {
    setError('dash-error', err.message);
    for (const b of buttons) b.disabled = false;
  }
}

document.getElementById('orgs').addEventListener('click', async (e) => {
  const button = e.target.closest('button');
  if (!button) return;
  const root = button.closest('.org');
  const id = root.dataset.id;

  if (button.classList.contains('k-reveal')) {
    const code = root.querySelector('.k-api');
    if (!code.classList.contains('secret')) return;
    const body = await api(`/api/orgs/${id}`).catch((err) => {
      setError('dash-error', err.message);
      return null;
    });
    if (!body?.instance) return;
    code.textContent = body.instance.apiKey;
    code.classList.remove('secret');
    button.hidden = true;
    return;
  }
  if (button.classList.contains('act-origins')) {
    const box = root.querySelector('.origins-input');
    const errorEl = root.querySelector('.origins-error');
    const okEl = root.querySelector('.origins-ok');
    errorEl.hidden = true;
    okEl.hidden = true;
    const origins = box.value
      .split('\n')
      .map((o) => o.trim())
      .filter(Boolean);
    if (
      origins.length > 0 &&
      !confirm('Saving restarts the server. Anyone in a call is dropped. Continue?')
    ) {
      return;
    }
    button.disabled = true;
    try {
      const body = await api(`/api/orgs/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ corsOrigins: origins }),
      });
      okEl.textContent = body.restarted ? 'Saved; the server restarted.' : 'Saved.';
      okEl.hidden = false;
      await loadDashboard();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    } finally {
      button.disabled = false;
    }
    return;
  }
  if (button.classList.contains('act-retry')) {
    return act(root, () => api(`/api/orgs/${id}/provision`, { method: 'POST' }));
  }
  if (button.classList.contains('act-suspend')) {
    return act(root, () => api(`/api/orgs/${id}/suspend`, { method: 'POST' }));
  }
  if (button.classList.contains('act-resume')) {
    return act(root, () => api(`/api/orgs/${id}/resume`, { method: 'POST' }));
  }
  if (button.classList.contains('act-rotate')) {
    if (!confirm('Issue a new API key? Backends using the old one stop working.')) return;
    return act(root, () =>
      api(`/api/orgs/${id}/rotate-key`, { method: 'POST', body: JSON.stringify({ apiKey: true }) }),
    );
  }
  if (button.classList.contains('act-delete')) {
    const slug = root.querySelector('.org-url').textContent.split('.')[0];
    const typed = prompt(`This deletes the server and its recordings. Type "${slug}" to confirm.`);
    if (typed === null) return;
    return act(root, () =>
      api(`/api/orgs/${id}`, { method: 'DELETE', body: JSON.stringify({ confirm: typed }) }),
    );
  }
});

let pollTimer;

async function loadDashboard() {
  let me;
  try {
    me = await api('/api/me');
  } catch {
    show(location.pathname === '/signin' ? 'signin' : 'signup');
    return;
  }
  baseDomain = me.baseDomain;
  if (!me.owner.verified) {
    document.getElementById('verify-email').textContent = me.owner.email;
    show('verify');
    return;
  }
  const list = document.getElementById('orgs');
  list.replaceChildren(...me.orgs.map(renderOrg));
  show('dashboard');

  // Keep looking only while something is still moving.
  clearTimeout(pollTimer);
  if (me.orgs.some((o) => o.status === 'provisioning' || o.status === 'deleting')) {
    pollTimer = setTimeout(loadDashboard, 4000);
  }
}

async function init() {
  const error = new URLSearchParams(location.search).get('error');
  if (error) {
    setError('signup-error', error);
    setError('signin-error', error);
    history.replaceState(null, '', location.pathname);
  }
  try {
    baseDomain = (await api('/api/config')).baseDomain ?? '';
  } catch {
    /* the suffix is cosmetic; a failure here must not stop the form working */
  }
  document.getElementById('slug-suffix').textContent = baseDomain ? `.${baseDomain}` : '';
  await loadDashboard();
}

await init();
