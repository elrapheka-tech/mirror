// SPDX-License-Identifier: Apache-2.0
// Sign-up, sign-in, and the owner's dashboard.
//
// Building a server takes a couple of minutes, so the dashboard polls while anything is still
// provisioning and stops once everything has settled.

const views = ['signup', 'signin', 'verify', 'dashboard'];

function show(name) {
  for (const v of views) document.getElementById(`view-${v}`).hidden = v !== name;
  document.getElementById('signout').hidden = name !== 'dashboard';
}

function setMessage(el, message, kind) {
  const node = typeof el === 'string' ? document.getElementById(el) : el;
  node.textContent = message ?? '';
  node.hidden = !message;
  if (kind) node.className = kind;
}

function setError(id, message) {
  setMessage(id, message);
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

/** Puts a button into a pending state and back, so a slow call never looks like nothing happened. */
async function pending(button, run) {
  const label = button.querySelector('span');
  const before = label ? label.textContent : button.textContent;
  button.disabled = true;
  if (label) label.textContent = 'Working…';
  else button.textContent = 'Working…';
  try {
    return await run();
  } finally {
    button.disabled = false;
    if (label) label.textContent = before;
    else button.textContent = before;
  }
}

async function copy(button, text) {
  try {
    await navigator.clipboard.writeText(text);
    const icon = button.querySelector('use');
    if (icon) {
      icon.setAttribute('href', '/icons.svg#check');
      setTimeout(() => icon.setAttribute('href', '/icons.svg#copy'), 1200);
    }
  } catch {
    /* clipboard blocked: the value is on screen and selectable anyway */
  }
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
  const button = signupForm.querySelector('button[type=submit]');
  try {
    await pending(button, async () => {
      const data = Object.fromEntries(new FormData(signupForm));
      const body = await api('/api/signup', { method: 'POST', body: JSON.stringify(data) });
      document.getElementById('verify-email').textContent = body.email;
      show('verify');
    });
  } catch (err) {
    setError('signup-error', err.message);
  }
});

// ---------- sign in ----------

const signinForm = document.getElementById('signin-form');
signinForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  setError('signin-error', '');
  const button = signinForm.querySelector('button[type=submit]');
  try {
    await pending(button, async () => {
      await api('/api/signin', {
        method: 'POST',
        body: JSON.stringify(Object.fromEntries(new FormData(signinForm))),
      });
      await loadDashboard();
    });
  } catch (err) {
    setError('signin-error', err.message);
  }
});

document.getElementById('resend').addEventListener('click', async (e) => {
  const email = document.getElementById('verify-email').textContent;
  await pending(e.currentTarget, () =>
    api('/api/resend', { method: 'POST', body: JSON.stringify({ email }) }).catch(() => {}),
  );
  document.getElementById('resend-ok').hidden = false;
});

const passwordForm = document.getElementById('password-form');
passwordForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  setError('password-error', '');
  document.getElementById('password-ok').hidden = true;
  const button = passwordForm.querySelector('button[type=submit]');
  try {
    await pending(button, async () => {
      await api('/api/password', {
        method: 'POST',
        body: JSON.stringify(Object.fromEntries(new FormData(passwordForm))),
      });
      passwordForm.reset();
      document.getElementById('password-ok').hidden = false;
    });
  } catch (err) {
    setError('password-error', err.message);
  }
});

document.getElementById('signout').addEventListener('click', async () => {
  await api('/api/signout', { method: 'POST' }).catch(() => {});
  location.href = '/';
});

document.getElementById('add-org').addEventListener('click', async (e) => {
  const name = prompt('What is this server called?');
  if (!name) return;
  const slug = prompt('And its address? Lowercase letters, digits and dashes.');
  if (!slug) return;
  setError('dash-error', '');
  try {
    await pending(e.currentTarget, () =>
      api('/api/orgs', { method: 'POST', body: JSON.stringify({ orgName: name, slug }) }),
    );
    await loadDashboard();
  } catch (err) {
    setError('dash-error', err.message);
  }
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

const num = (n) => Math.round(n).toLocaleString('en-GB');
const gb = (n) => `${n.toFixed(1)} GB`;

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

/** One labelled meter per limit. A limit of 0 is no limit, so it shows a plain figure. */
function renderMeter(label, quota, format) {
  const row = document.createElement('div');
  row.className = 'cp-meter';

  const name = document.createElement('span');
  name.className = 'cp-meter-label';
  name.textContent = label;
  row.append(name);

  if (quota.limit > 0) {
    const share = Math.min(1, quota.share);
    const track = document.createElement('span');
    track.className = 'cp-meter-track';
    const fill = document.createElement('span');
    fill.className = `cp-meter-fill${quota.over ? ' over' : share >= 0.8 ? ' near' : ''}`;
    fill.style.width = `${(share * 100).toFixed(1)}%`;
    track.append(fill);
    row.append(track);

    const figure = document.createElement('span');
    figure.className = 'cp-meter-figure';
    figure.textContent = `${format(quota.used)} / ${format(quota.limit)}`;
    row.append(figure);
  } else {
    const figure = document.createElement('span');
    figure.className = 'cp-meter-figure wide';
    figure.textContent = `${format(quota.used)} (no limit)`;
    row.append(figure);
  }
  return row;
}

const METERED = ['active', 'suspended', 'failed'];

function renderOrg(org) {
  const node = document.getElementById('tpl-org').content.cloneNode(true);
  const root = node.querySelector('.cp-org');
  root.dataset.id = org.id;
  root.dataset.slug = org.slug;
  node.querySelector('.cp-org-name').textContent = org.name;

  const status = node.querySelector('.cp-status');
  status.textContent = org.status;
  status.classList.add(org.status);

  if (org.url) {
    const link = node.querySelector('.cp-org-url');
    link.href = org.url;
    link.textContent = org.url.replace(/^https:\/\//, '');
    link.hidden = false;
  } else {
    const host = node.querySelector('.cp-org-host');
    host.textContent = `${org.slug}.${baseDomain}`;
    host.hidden = false;
  }

  node.querySelector('.cp-org-note').textContent =
    org.status === 'failed' ? org.lastError || 'The build failed.' : (NOTE[org.status] ?? '');

  for (const [name, visible] of Object.entries({
    retry: org.status === 'failed' || org.status === 'pending',
    suspend: org.status === 'active',
    resume: org.status === 'suspended',
    rotate: org.status === 'active',
    delete: org.status !== 'deleting' && org.status !== 'provisioning',
  })) {
    node.querySelector(`.act-${name}`).hidden = !visible;
  }

  if (org.url) {
    const open = node.querySelector('.k-open');
    open.href = org.url;
    open.hidden = false;
  }

  if (org.status === 'active') {
    node.querySelector('.cp-org-keys').hidden = false;
    node.querySelector('.k-url').value = org.url;
    node.querySelector('.cp-snippet code').textContent = snippetFor(org.url);
    node.querySelector('.cp-snippet-details').hidden = false;
  }

  // Worth showing whenever an instance exists, including while stopped for passing a limit.
  if (org.quotas && METERED.includes(org.status)) {
    const meters = node.querySelector('.cp-meters');
    meters.append(renderMeter('Participant minutes', org.quotas.participantMinutes, num));
    meters.append(renderMeter('Recording storage', org.quotas.storageGb, gb));
    const note = node.querySelector('.cp-usage-note');
    if (org.suspendedReason === 'quota') {
      note.textContent =
        'Stopped for the rest of the month. Deleting recordings frees storage straight away; then press Resume.';
    } else if (org.quotas.over) {
      note.textContent = 'Over the limit for this month.';
    } else if (org.usage) {
      note.textContent = `Peak ${org.usage.peakParticipants} at once, ${num(org.usage.recordingMinutes)} recording minutes.`;
    }
    node.querySelector('.cp-org-usage').hidden = false;
  }

  if (org.status === 'active' || org.status === 'suspended') {
    node.querySelector('.cp-origins-input').value = (org.corsOrigins ?? []).join('\n');
    node.querySelector('.cp-origins').hidden = false;
  }
  return node;
}

async function act(button, run) {
  setError('dash-error', '');
  try {
    await pending(button, run);
    await loadDashboard();
  } catch (err) {
    setError('dash-error', err.message);
  }
}

document.getElementById('orgs').addEventListener('click', async (e) => {
  const button = e.target.closest('button');
  if (!button) return;
  const root = button.closest('.cp-org');
  const { id, slug } = root.dataset;

  if (button.classList.contains('copy-url')) {
    return copy(button, root.querySelector('.k-url').value);
  }
  if (button.classList.contains('copy-key')) {
    return copy(button, root.querySelector('.k-api').value);
  }

  if (button.classList.contains('k-reveal')) {
    const field = root.querySelector('.k-api');
    try {
      const body = await pending(button, () => api(`/api/orgs/${id}`));
      if (!body.instance) return;
      field.type = 'text';
      field.value = body.instance.apiKey;
      button.hidden = true;
      root.querySelector('.copy-key').hidden = false;
    } catch (err) {
      setError('dash-error', err.message);
    }
    return;
  }

  if (button.classList.contains('act-origins')) {
    const errorEl = root.querySelector('.cp-origins-error');
    const okEl = root.querySelector('.cp-origins-ok');
    errorEl.hidden = true;
    okEl.hidden = true;
    const origins = root
      .querySelector('.cp-origins-input')
      .value.split('\n')
      .map((o) => o.trim())
      .filter(Boolean);
    if (
      origins.length > 0 &&
      !confirm('Saving restarts the server. Anyone in a call is dropped. Continue?')
    ) {
      return;
    }
    try {
      const body = await pending(button, () =>
        api(`/api/orgs/${id}`, { method: 'PATCH', body: JSON.stringify({ corsOrigins: origins }) }),
      );
      okEl.textContent = body.restarted ? 'Saved; the server restarted.' : 'Saved.';
      okEl.hidden = false;
      await loadDashboard();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    }
    return;
  }

  if (button.classList.contains('act-retry')) {
    return act(button, () => api(`/api/orgs/${id}/provision`, { method: 'POST' }));
  }
  if (button.classList.contains('act-suspend')) {
    return act(button, () => api(`/api/orgs/${id}/suspend`, { method: 'POST' }));
  }
  if (button.classList.contains('act-resume')) {
    return act(button, () => api(`/api/orgs/${id}/resume`, { method: 'POST' }));
  }
  if (button.classList.contains('act-rotate')) {
    if (!confirm('Issue a new API key? Backends using the old one stop working.')) return;
    return act(button, () =>
      api(`/api/orgs/${id}/rotate-key`, { method: 'POST', body: JSON.stringify({ apiKey: true }) }),
    );
  }
  if (button.classList.contains('act-delete')) {
    const typed = prompt(`This deletes the server and its recordings. Type "${slug}" to confirm.`);
    if (typed === null) return;
    return act(button, () =>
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

  document.getElementById('account-email').textContent = me.owner.email;
  document.getElementById('dash-lede').textContent =
    me.orgs.length === 1 ? 'One server.' : `${me.orgs.length} servers.`;
  document.getElementById('add-org').hidden = me.orgs.length >= me.limits.orgsPerOwner;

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
  // The pitch names a real example rather than describing one, so it reads as this server's.
  if (baseDomain) document.getElementById('point-host').textContent = `your-team.${baseDomain}`;
  await loadDashboard();
}

await init();
