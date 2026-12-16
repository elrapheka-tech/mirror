// SPDX-License-Identifier: Apache-2.0
// Home and settings pages, and the app bar. app.js owns routing, media, and the call; it
// announces page changes with a "mirror:view" event, and this file asks for navigation with
// "mirror:navigate".

const $ = (sel) => document.querySelector(sel);
const NAME_KEY = 'mirrorName';
const API_KEY = 'mirrorApiKey';
const ADMIN_KEY = 'mirrorAdminKey';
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

function authHeaders(storage, keyName) {
  const key = read(storage, keyName);
  return key ? { authorization: `Bearer ${key}` } : {};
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

function renderMe() {
  const name = read(localStorage, NAME_KEY).trim();
  for (const el of [$('#me-avatar'), $('#profile-avatar')]) {
    el.textContent = initials(name);
    el.style.setProperty('--avatar', name ? avatarColor(name) : 'var(--text-3)');
  }
  $('.me-chip').title = name ? `${name} · profile` : 'Set your name';
}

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
  const box = $('#stats');
  const error = $('#stats-error');
  const checks = $('#setup-checks');
  error.textContent = '';
  const [health, statsRes, config, admin] = await Promise.all([
    fetch('/healthz')
      .then((r) => r.json())
      .catch(() => null),
    fetch('/stats', { headers: authHeaders(localStorage, API_KEY) }).catch(() => null),
    fetch('/config')
      .then((r) => r.json())
      .catch(() => null),
    fetch('/admin/settings', { headers: authHeaders(sessionStorage, ADMIN_KEY) }).catch(() => null),
  ]);

  box.textContent = '';
  if (statsRes?.status === 401) {
    error.textContent = 'This server needs an API key to show activity. Add it below.';
  } else if (statsRes?.ok) {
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
    checkRow(
      'Joining',
      config?.tokenRequiresApiKey ? 'Requires an API key' : 'Anyone with a meeting link can join',
      true,
    ),
    checkRow('Server settings', admin?.ok ? 'You can change them from here' : 'Need the admin key', Boolean(admin?.ok)),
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
      headers: { 'content-type': 'application/json', ...authHeaders(sessionStorage, ADMIN_KEY) },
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
      headers: { 'content-type': 'application/json', ...authHeaders(sessionStorage, ADMIN_KEY) },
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
  $('#setting-name').value = read(localStorage, NAME_KEY);
  $('#setting-api-key').value = read(localStorage, API_KEY);
  $('#setting-admin-key').value = read(sessionStorage, ADMIN_KEY);
}

function markSection() {
  const id = location.hash.slice(1) || 'profile';
  for (const link of document.querySelectorAll('.settings-nav a')) {
    link.classList.toggle('active', link.getAttribute('href') === `#${id}`);
  }
}

$('#setting-name').addEventListener('input', () => {
  write(localStorage, NAME_KEY, $('#setting-name').value.trim());
  renderMe();
  const name = $('#join-form input[name=name]');
  if (name) name.value = $('#setting-name').value.trim();
});

$('#setting-api-key').addEventListener('change', () => {
  write(localStorage, API_KEY, $('#setting-api-key').value);
  const field = $('#join-form input[name=apiKey]');
  if (field) field.value = $('#setting-api-key').value;
  void refreshServer();
});

$('#setting-admin-key').addEventListener('change', () => {
  write(sessionStorage, ADMIN_KEY, $('#setting-admin-key').value);
  void refreshServer();
});

$('#record-new').addEventListener('change', async () => {
  const toggle = $('#record-new');
  toggle.disabled = true;
  try {
    const res = await fetch('/admin/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...authHeaders(sessionStorage, ADMIN_KEY) },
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
  renderMe();
  if (view === 'home') {
    renderRecent();
    $('#code-error').textContent = '';
  }
  if (view === 'settings') {
    fillSettings();
    markSection();
    void refreshServer();
  }
});

tickClock();
setInterval(tickClock, 15_000);
renderMe();
