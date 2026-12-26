// SPDX-License-Identifier: Apache-2.0
// Home and settings pages, and the app bar. app.js owns routing, media, and the call; it
// announces page changes with a "mirror:view" event, and this file asks for navigation with
// "mirror:navigate".

const $ = (sel) => document.querySelector(sel);
const NAME_KEY = 'mirrorName';
const RECENT_KEY = 'mirrorRecentRooms';
const ROOM_NAME = /^[A-Za-z0-9_-]{1,48}$/;

function navigate(path) {
  window.dispatchEvent(new CustomEvent('mirror:navigate', { detail: path }));
}

function icon(name, size = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', `icon ${size}`.trim());
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `/icons.svg#${name}`);
  svg.append(use);
  return svg;
}

function read(storage, key) {
  try {
    return storage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function write(storage, key, value) {
  try {
    storage.setItem(key, value);
  } catch {
    /* private mode */
  }
}

function me() {
  return window.mirrorAuth?.user ?? null;
}

/** Tells app.js who is signed in now, and optionally where to go next. */
function announceAuth(auth, next) {
  window.dispatchEvent(new CustomEvent('mirror:auth', { detail: { auth, next } }));
}

/** JSON request that throws the server's error message. */
async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error ?? `request failed (${res.status})`), { status: res.status });
  return data;
}

function nextPath() {
  const next = new URLSearchParams(location.search).get('next');
  return next && next.startsWith('/') && !next.startsWith('//') ? next : '/';
}

function initials(name) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return Array.from(parts[0]).slice(0, 2).join('').toUpperCase();
  return `${Array.from(parts[0])[0]}${Array.from(parts[1])[0]}`.toUpperCase();
}

function avatarColor(seed) {
  let hash = 0;
  for (const ch of seed) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return `hsl(${hash % 360} 32% 42%)`;
}

// ---------- app bar ----------

const clockFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const dateFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' });

function tickClock() {
  const now = new Date();
  $('#appbar-clock').textContent = `${clockFormat.format(now)} · ${dateFormat.format(now)}`;
}

function renderMe(view) {
  const user = me();
  const name = user?.name ?? '';
  for (const el of [$('#me-avatar'), $('#profile-avatar')]) {
    el.textContent = initials(name);
    el.style.setProperty('--avatar', name ? avatarColor(name) : 'var(--text-3)');
  }
  $('#appbar-me').title = user ? `${user.name} · ${user.email}` : '';
  $('#appbar-me').hidden = !user;
  $('#appbar-settings').hidden = !user;
  $('#appbar-recordings').hidden = !user;
  $('#appbar-meetings').hidden = !user;
  $('#appbar-meetings').classList.toggle('active', view === 'meetings' || view === 'meeting');
  $('#appbar-recordings').classList.toggle('active', view === 'recordings' || view === 'recording');
  // Guests on a meeting page may want to sign in; the auth pages already are that.
  $('#appbar-signin').hidden = Boolean(user) || ['signin', 'setup', 'invite'].includes(view);
  for (const el of document.querySelectorAll('[data-admin]')) el.hidden = user?.role !== 'admin';
}

// ---------- sign in, setup, invites ----------

function formBusy(formEl, busy) {
  for (const el of formEl.querySelectorAll('button, input')) if (!el.readOnly) el.disabled = busy;
}

async function submitAuth(event, url, errorSel) {
  event.preventDefault();
  const formEl = event.currentTarget;
  const error = $(errorSel);
  error.textContent = '';
  const body = Object.fromEntries(new FormData(formEl));
  formBusy(formEl, true);
  try {
    const { user } = await api('POST', url, body);
    write(localStorage, NAME_KEY, user.name);
    formEl.reset();
    announceAuth({ user, setupNeeded: false, setupNeedsKey: false }, nextPath());
  } catch (err) {
    error.textContent = err.message;
    error.focus();
  } finally {
    formBusy(formEl, false);
  }
}

$('#signin-form').addEventListener('submit', (e) => void submitAuth(e, '/auth/login', '#signin-error'));
$('#setup-form').addEventListener('submit', (e) => void submitAuth(e, '/auth/setup', '#setup-error'));

let inviteToken = '';
window.addEventListener('mirror:invite', async (event) => {
  inviteToken = event.detail;
  const email = $('#invite-email');
  $('#invite-error').textContent = '';
  $('#invite-fields').hidden = false;
  $('#invite-submit').hidden = false;
  email.readOnly = false;
  try {
    const invite = await api('GET', `/auth/invites/${inviteToken}`);
    if (invite.email) {
      email.value = invite.email;
      email.readOnly = true;
    }
    $('#invite-form h1').textContent = invite.reset ? 'Choose a new password' : 'Join your team on Mirror';
    $('#invite-submit').textContent = invite.reset ? 'Save password and sign in' : 'Create account';
    $('#invite-name-row').hidden = invite.reset;
    $('#invite-name').required = !invite.reset;
    $('#invite-lede').textContent = invite.reset
      ? 'Your admin made this link so you can sign in again. It works once.'
      : me()
        ? `You're signed in as ${me().email}. Creating this account signs you in as the new one instead.`
        : 'Create your account to start and join meetings.';
  } catch (err) {
    $('#invite-fields').hidden = true;
    $('#invite-submit').hidden = true;
    $('#invite-lede').textContent = '';
    $('#invite-error').textContent = err.message;
  }
});
$('#invite-form').addEventListener('submit', (e) => void submitAuth(e, `/auth/invites/${inviteToken}`, '#invite-error'));

// ---------- home ----------

/** Meet-style code: abc-defg-hij. */
function newCode() {
  const letters = 'abcdefghijkmnopqrstuvwxyz';
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  const pick = (from, to) => Array.from(bytes.slice(from, to), (b) => letters[b % letters.length]).join('');
  return `${pick(0, 3)}-${pick(3, 7)}-${pick(7, 10)}`;
}

/** Accepts a bare code, a Mirror link (/code or ?room=code), or a code typed with spaces. */
function parseCode(raw) {
  const text = raw.trim();
  if (!text) return null;
  try {
    const url = new URL(text);
    const fromQuery = url.searchParams.get('room');
    const fromPath = url.pathname.split('/').filter(Boolean).pop();
    const code = fromQuery || fromPath;
    return code && ROOM_NAME.test(code) ? code : null;
  } catch {
    const code = text.replace(/\s+/g, '-');
    return ROOM_NAME.test(code) ? code : null;
  }
}

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

function ago(ms) {
  const minutes = Math.round((ms - Date.now()) / 60_000);
  if (minutes > -60) return relative.format(minutes, 'minute');
  const hours = Math.round(minutes / 60);
  if (hours > -24) return relative.format(hours, 'hour');
  return relative.format(Math.round(hours / 24), 'day');
}

function renderRecent() {
  let list = [];
  try {
    list = JSON.parse(read(localStorage, RECENT_KEY) || '[]').filter((r) => r && ROOM_NAME.test(r.room));
  } catch {
    list = [];
  }
  $('#recent').hidden = list.length === 0;
  const ul = $('#recent-list');
  ul.textContent = '';
  for (const { room, at } of list) {
    const li = document.createElement('li');
    const link = document.createElement('a');
    link.href = `/${room}`;
    link.dataset.link = '';
    const badge = document.createElement('span');
    badge.className = 'recent-icon';
    badge.append(icon('video', 'sm'));
    const name = document.createElement('span');
    name.className = 'room';
    name.textContent = room;
    const when = document.createElement('time');
    when.dateTime = new Date(at).toISOString();
    when.textContent = ago(at);
    const go = icon('arrow-right', 'sm');
    go.classList.add('go');
    link.append(badge, name, when, go);
    li.append(link);
    ul.append(li);
  }
}

$('#new-meeting').onclick = () => navigate(`/${newCode()}`);

$('#code-input').addEventListener('input', () => {
  $('#code-join').disabled = !$('#code-input').value.trim();
  $('#code-error').textContent = '';
});

$('#code-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const code = parseCode($('#code-input').value);
  if (!code) {
    $('#code-error').textContent = 'That isn’t a meeting code. Codes use letters, numbers, and dashes, like abc-defg-hij.';
    return;
  }
  $('#code-input').value = '';
  $('#code-join').disabled = true;
  navigate(`/${code}`);
});

// ---------- settings ----------

function stat(value, label) {
  const el = document.createElement('div');
  el.className = 'stat';
  const number = document.createElement('b');
  number.textContent = value;
  const caption = document.createElement('span');
  caption.textContent = label;
  el.append(number, caption);
  return el;
}

function checkRow(label, detail, ok) {
  const li = document.createElement('li');
  li.classList.toggle('bad', !ok);
  const badge = document.createElement('span');
  badge.className = 'check-icon';
  badge.append(icon(ok ? 'check' : 'alert', 'sm'));
  const text = document.createElement('span');
  text.className = 'check-text';
  const name = document.createElement('strong');
  name.textContent = label;
  const value = document.createElement('span');
  value.textContent = detail;
  text.append(name, value);
  li.append(badge, text);
  return li;
}

function recordingSummary(status) {
  return `${status.rooms} meeting${status.rooms === 1 ? '' : 's'} live, ${status.recordingRooms} recording.`;
}

async function refreshServer() {
  if (me()?.role !== 'admin') return;
  const box = $('#stats');
  const error = $('#stats-error');
  const checks = $('#setup-checks');
  error.textContent = '';
  const [health, statsRes, admin] = await Promise.all([
    fetch('/healthz')
      .then((r) => r.json())
      .catch(() => null),
    fetch('/stats').catch(() => null),
    fetch('/admin/settings').catch(() => null),
  ]);

  box.textContent = '';
  if (statsRes?.ok) {
    const stats = await statsRes.json();
    box.append(
      stat(String(stats.rooms ?? 0), 'Live meetings'),
      stat(String(stats.participants ?? 0), 'People in meetings'),
      stat(String(stats.recordingRooms ?? 0), 'Recording now'),
      stat(String(stats.recordingsProcessing ?? 0), 'Recordings to process'),
      stat(String(stats.transcriptsPending ?? 0), 'Transcripts in progress'),
      stat(`${stats.measuredTxMbps ?? 0} Mbps`, 'Outgoing media'),
      stat(stats.recordingsFreeGb == null ? '—' : `${stats.recordingsFreeGb} GB`, 'Free disk'),
    );
  } else {
    error.textContent = 'Could not load server activity.';
  }

  checks.textContent = '';
  checks.append(
    checkRow('Media', health?.ok ? `${health.workers} media worker${health.workers === 1 ? '' : 's'} running` : 'No media workers running', Boolean(health?.ok)),
    checkRow('Joining', 'Members start meetings; guests join by link once a meeting has started', true),
  );

  const toggle = $('#record-new');
  const status = $('#settings-status');
  $('#settings-error').textContent = '';
  if (admin?.ok) {
    const data = await admin.json();
    toggle.checked = data.settings.recordingEnabled;
    toggle.disabled = false;
    status.textContent = recordingSummary(data.status);
    fillAi(data.settings.ai);
  } else {
    toggle.disabled = true;
    status.textContent = '';
    $('#ai-fields').disabled = true;
    $('#ai-locked').hidden = false;
  }
}

// ---------- AI transcription and notes ----------

/** Shown as the model placeholder; the server uses the same defaults when the field is blank. */
const DEFAULT_MODELS = {
  transcribe: {
    openai: 'whisper-1',
    gemini: 'gemini-flash-latest',
    xai: 'grok-voice-transcribe-2.0',
    mistral: 'voxtral-mini-transcribe-3',
    minimax: 'asr-1.0',
    whisper: 'whisper.cpp',
  },
  notes: {
    anthropic: 'claude-opus-5-5',
    openai: 'gpt-5-mini',
    gemini: 'gemini-flash-latest',
    xai: 'grok-4',
    mistral: 'mistral-medium-latest',
    minimax: 'MiniMax-M2',
  },
};

let savedAi = { transcribe: null, notes: null };

function fillAi(ai) {
  savedAi = ai;
  $('#ai-fields').disabled = false;
  $('#ai-locked').hidden = true;
  $('#ai-t-provider').value = ai.transcribe?.provider ?? '';
  $('#ai-t-model').value = ai.transcribe?.model ?? '';
  $('#ai-t-language').value = ai.transcribe?.language ?? '';
  $('#ai-t-url').value = ai.transcribe?.baseUrl ?? '';
  $('#ai-t-key').value = '';
  $('#ai-n-provider').value = ai.notes?.provider ?? '';
  $('#ai-n-model').value = ai.notes?.model ?? '';
  $('#ai-n-key').value = '';
  syncAiForm();
}

function keyHint(kind, provider) {
  const saved = savedAi[kind];
  if (saved?.provider === provider && saved.hasKey) return '•••••••• saved';
  if (provider === 'whisper') return 'If your server needs one';
  if (kind === 'notes' && provider && provider === $('#ai-t-provider').value) return 'Same as transcription';
  return 'Paste API key';
}

function syncAiForm() {
  const t = $('#ai-t-provider').value;
  const n = $('#ai-n-provider').value;
  for (const el of ['#ai-t-model', '#ai-t-key', '#ai-t-language', '#ai-t-url']) $(el).disabled = !t;
  // A self-hosted server picks its own model; it needs an address instead, and a key only if it checks one.
  const selfHosted = t === 'whisper';
  $('#ai-t-model-field').hidden = selfHosted;
  $('#ai-t-url-field').hidden = !selfHosted;
  $('#ai-t-url').required = selfHosted;
  const savedUrl = savedAi.transcribe?.provider === 'whisper' && savedAi.transcribe.hasPassword;
  $('#ai-t-url').title = savedUrl ? 'The saved password is kept unless you type a new one.' : '';
  for (const el of ['#ai-n-model', '#ai-n-key']) $(el).disabled = !n;
  // Blank means the default, shown as the placeholder; the title explains it.
  $('#ai-t-model').placeholder = t ? DEFAULT_MODELS.transcribe[t] : '';
  $('#ai-n-model').placeholder = n ? DEFAULT_MODELS.notes[n] : '';
  $('#ai-t-model').title = t ? `Leave blank for ${DEFAULT_MODELS.transcribe[t]}` : '';
  $('#ai-n-model').title = n ? `Leave blank for ${DEFAULT_MODELS.notes[n]}` : '';
  $('#ai-t-key').placeholder = t ? keyHint('transcribe', t) : '';
  $('#ai-n-key').placeholder = n ? keyHint('notes', n) : '';
  $('#ai-test-t').disabled = !savedAi.transcribe;
  $('#ai-test-n').disabled = !savedAi.notes || !savedAi.transcribe;
}

function setAiStatus(text, state = '') {
  const el = $('#ai-status');
  el.textContent = text;
  if (state) el.dataset.state = state;
  else delete el.dataset.state;
}

for (const id of ['#ai-t-provider', '#ai-n-provider']) $(id).addEventListener('change', syncAiForm);

$('#ai-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('#ai-error').textContent = '';
  const provider = (kind, prefix) => {
    const value = $(`#${prefix}-provider`).value;
    if (!value) return null;
    const out = { provider: value, model: $(`#${prefix}-model`).value.trim() };
    const key = $(`#${prefix}-key`).value.trim();
    if (key) out.apiKey = key;
    if (kind === 'transcribe') out.language = $('#ai-t-language').value.trim();
    if (value === 'whisper') out.baseUrl = $('#ai-t-url').value.trim();
    return out;
  };
  setAiStatus('Saving…');
  try {
    const res = await fetch('/admin/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ai: { transcribe: provider('transcribe', 'ai-t'), notes: provider('notes', 'ai-n') } }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error ?? `request failed (${res.status})`);
    fillAi(data.settings.ai);
    setAiStatus(data.settings.ai.transcribe ? 'Saved. New recordings will be transcribed.' : 'Saved. Transcription is off.', 'ok');
  } catch (err) {
    setAiStatus('');
    $('#ai-error').textContent = err.message ?? String(err);
  }
});

async function testAi(kind) {
  setAiStatus(kind === 'notes' ? 'Asking the notes provider…' : 'Sending a short audio clip…');
  try {
    const res = await fetch('/admin/ai/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error ?? `request failed (${res.status})`);
    if (data.ok) setAiStatus(`Works: ${data.detail}.`, 'ok');
    else setAiStatus(data.error, 'bad');
  } catch (err) {
    setAiStatus(err.message ?? String(err), 'bad');
  }
}
$('#ai-test-t').onclick = () => void testAi('transcribe');
$('#ai-test-n').onclick = () => void testAi('notes');

function fillSettings() {
  const user = me();
  if (!user) return;
  $('#setting-name').value = user.name;
  $('#profile-email').textContent = user.email;
  $('#profile-role').textContent = user.role === 'admin' ? 'Admin' : 'Member';
  $('#profile-status').textContent = '';
}

function markSection() {
  const id = location.hash.slice(1) || 'profile';
  for (const link of document.querySelectorAll('.settings-nav a')) {
    link.classList.toggle('active', link.getAttribute('href') === `#${id}`);
  }
}

$('#setting-name').addEventListener('change', async () => {
  const name = $('#setting-name').value.trim();
  const status = $('#profile-status');
  if (!name || name === me()?.name) return;
  try {
    const { user } = await api('PATCH', '/auth/me', { name });
    write(localStorage, NAME_KEY, user.name);
    announceAuth({ user });
    renderMe('settings');
    status.textContent = 'Saved.';
  } catch (err) {
    status.textContent = err.message;
  }
});

$('#sign-out').onclick = async () => {
  await api('POST', '/auth/logout').catch(() => undefined);
  location.href = '/signin';
};

$('#password-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('#pw-error').textContent = '';
  $('#pw-status').textContent = 'Saving…';
  try {
    await api('POST', '/auth/password', { current: $('#pw-current').value, next: $('#pw-next').value });
    $('#password-form').reset();
    $('#pw-status').textContent = 'Password changed. Other devices are signed out.';
  } catch (err) {
    $('#pw-status').textContent = '';
    $('#pw-error').textContent = err.message;
  }
});

// ---------- people (admins) ----------

const dayFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });

function personRow({ title, detail, avatarName, controls }) {
  const li = document.createElement('li');
  const avatar = document.createElement('span');
  avatar.className = 'person-avatar';
  avatar.textContent = avatarName ? initials(avatarName) : '';
  if (avatarName) avatar.style.setProperty('--avatar', avatarColor(avatarName));
  else avatar.append(icon('link', 'sm'));
  const text = document.createElement('span');
  text.className = 'person-text';
  const strong = document.createElement('strong');
  strong.textContent = title;
  const small = document.createElement('span');
  small.textContent = detail;
  text.append(strong, small);
  li.append(avatar, text, ...controls);
  return li;
}

function removeButton(label, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'icon-btn sm';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.append(icon('trash', 'sm'));
  button.onclick = onClick;
  return button;
}

async function refreshPeople() {
  if (me()?.role !== 'admin') return;
  const list = $('#people-list');
  const error = $('#people-error');
  error.textContent = '';
  let data;
  try {
    data = await api('GET', '/admin/users');
  } catch (err) {
    error.textContent = err.message;
    return;
  }
  list.textContent = '';
  const act = async (fn) => {
    error.textContent = '';
    try {
      await fn();
    } catch (err) {
      error.textContent = err.message;
    }
    await refreshPeople();
  };
  for (const user of data.users) {
    const self = user.id === me().id;
    const role = document.createElement('select');
    role.className = 'input input-sm';
    role.setAttribute('aria-label', `Role for ${user.name}`);
    for (const [value, label] of [['member', 'Member'], ['admin', 'Admin']]) role.add(new Option(label, value, false, user.role === value));
    role.disabled = self;
    role.onchange = () => void act(() => api('PATCH', `/admin/users/${user.id}`, { role: role.value }));
    const reset = document.createElement('button');
    reset.type = 'button';
    reset.className = 'icon-btn sm';
    reset.title = self ? 'Change your password under Profile' : `Make a password reset link for ${user.name}`;
    reset.setAttribute('aria-label', reset.title);
    reset.append(icon('key', 'sm'));
    reset.disabled = self;
    reset.onclick = () =>
      void act(async () => {
        const data = await api('POST', `/admin/users/${user.id}/reset`);
        $('#invite-link').value = `${location.origin}${data.path}`;
        $('#invite-result').hidden = false;
        $('#invite-result-label').textContent = data.email?.ok
          ? `Reset link emailed to ${data.email.to}. The same link, if you need it:`
          : `Password reset link for ${user.name}. It works once and expires in 24 hours.`;
        $('#invite-create-error').textContent = data.email?.ok === false ? `The link was made but not sent: ${data.email.error}` : '';
        $('#invite-create').scrollIntoView({ block: 'nearest' });
      });
    const controls = [role, reset];
    if (self) {
      // Keeps the role menus lined up with the rows that have a remove button.
      const gap = document.createElement('span');
      gap.className = 'icon-btn sm placeholder';
      gap.setAttribute('aria-hidden', 'true');
      controls.push(gap);
    } else {
      controls.push(
        removeButton(`Remove ${user.name}`, () => {
          if (confirm(`Remove ${user.name} (${user.email})? They can no longer sign in or start meetings.`)) {
            void act(() => api('DELETE', `/admin/users/${user.id}`));
          }
        }),
      );
    }
    list.append(personRow({ title: self ? `${user.name} (you)` : user.name, detail: user.email, avatarName: user.name, controls }));
  }
  for (const invite of data.invites) {
    const chip = document.createElement('span');
    chip.className = 'role-chip muted';
    chip.textContent = 'Invited';
    list.append(
      personRow({
        title: invite.email ?? 'Anyone with the link',
        detail: `${invite.role === 'admin' ? 'Admin' : 'Member'} invite · expires ${dayFormat.format(invite.expiresAt)}`,
        avatarName: '',
        controls: [chip, removeButton('Revoke invite', () => void act(() => api('DELETE', `/admin/invites/${invite.id}`)))],
      }),
    );
  }
}

$('#invite-create').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('#invite-create-error').textContent = '';
  try {
    const email = $('#invite-new-email').value.trim();
    const data = await api('POST', '/admin/invites', { email: email || undefined, role: $('#invite-new-role').value });
    $('#invite-link').value = `${location.origin}${data.path}`;
    $('#invite-result').hidden = false;
    $('#invite-result-label').textContent = data.email?.ok
      ? `Invitation emailed to ${data.email.to}. The same link, if you need it:`
      : 'Invite link. Send it to them:';
    if (data.email?.ok === false) $('#invite-create-error').textContent = `The invite was made but not sent: ${data.email.error}`;
    $('#invite-new-email').value = '';
    if (!data.email?.ok) $('#invite-link').select();
    await refreshPeople();
  } catch (err) {
    $('#invite-create-error').textContent = err.message;
  }
});

$('#invite-copy').onclick = async () => {
  const link = $('#invite-link').value;
  try {
    await navigator.clipboard.writeText(link);
    $('#invite-copy').lastChild.textContent = ' Copied';
    setTimeout(() => ($('#invite-copy').lastChild.textContent = ' Copy'), 1500);
  } catch {
    $('#invite-link').select();
  }
};

$('#record-new').addEventListener('change', async () => {
  const toggle = $('#record-new');
  toggle.disabled = true;
  try {
    const res = await fetch('/admin/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ recordingEnabled: toggle.checked }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error ?? `request failed (${res.status})`);
    $('#settings-error').textContent = '';
    $('#settings-status').textContent = recordingSummary(data.status);
  } catch (err) {
    toggle.checked = !toggle.checked;
    $('#settings-error').textContent = err.message ?? String(err);
  } finally {
    toggle.disabled = false;
  }
});

$('#settings-form').addEventListener('submit', (event) => event.preventDefault());

// Highlight the section in view while scrolling.
const sections = [...document.querySelectorAll('.settings-section')];
const observer = new IntersectionObserver(
  (entries) => {
    const visible = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
    if (!visible.length) return;
    for (const link of document.querySelectorAll('.settings-nav a')) {
      link.classList.toggle('active', link.getAttribute('href') === `#${visible[0].target.id}`);
    }
  },
  { rootMargin: '-80px 0px -60% 0px' },
);
for (const section of sections) observer.observe(section);

// ---------- page changes ----------

window.addEventListener('mirror:view', (event) => {
  const view = event.detail;
  renderMe(view);
  if (view === 'setup') $('#setup-key-row').hidden = !window.mirrorAuth?.setupNeedsKey;
  if (view === 'home') {
    renderRecent();
    $('#code-error').textContent = '';
  }
  if (view === 'settings') {
    fillSettings();
    markSection();
    $('#invite-result').hidden = true;
    void refreshServer();
    void refreshPeople();
  }
});

tickClock();
setInterval(tickClock, 15_000);
