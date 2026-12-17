// SPDX-License-Identifier: Apache-2.0
// Recordings pages: the list at /recordings and one recording at /recordings/<id>, with its
// video, transcript, notes, and downloads. app.js routes here with "mirror:view" and
// "mirror:recording" events.

const $ = (sel) => document.querySelector(sel);

function icon(name, size = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', `icon ${size}`.trim());
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `/icons.svg#${name}`);
  svg.append(use);
  return svg;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function api(method, url) {
  const res = await fetch(url, { method });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `request failed (${res.status})`);
  return data;
}

const dateFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

function duration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h) return `${h} h ${m} min`;
  if (m) return `${m} min`;
  return `${s} s`;
}

function clock(sec) {
  const total = Math.max(0, Math.floor(sec));
  const h = Math.floor(total / 3600);
  const m = String(Math.floor((total % 3600) / 60)).padStart(h ? 2 : 1, '0');
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${m}:${s}` : `${m}:${s}`;
}

function size(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function people(names) {
  if (names.length <= 3) return names.join(', ');
  return `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`;
}

/** Short status chips for a recording; empty when everything is ready. */
function chips(r) {
  const out = [];
  if (r.status === 'processing') out.push(['Video processing', 'wait']);
  if (r.transcript === 'pending') out.push(['Transcribing', 'wait']);
  else if (r.transcript === 'ready') out.push(['Transcript', 'ok']);
  else if (r.transcript === 'failed') out.push(['Transcript failed', 'bad']);
  if (r.notes === 'pending' && r.transcript !== 'pending') out.push(['Writing notes', 'wait']);
  else if (r.notes === 'ready') out.push(['Notes', 'ok']);
  else if (r.notes === 'failed') out.push(['Notes failed', 'bad']);
  if (r.status === 'uploading' || r.status === 'uploaded') out.push(['In storage', 'muted']);
  return out.map(([text, state]) => {
    const chip = el('span', `rec-chip ${state}`, text);
    return chip;
  });
}

// ---------- list ----------

let all = [];

function renderList() {
  const query = $('#rec-filter').value.trim().toLowerCase();
  const list = $('#rec-list');
  list.textContent = '';
  const shown = all.filter(
    (r) => !query || r.roomId.toLowerCase().includes(query) || r.people.some((p) => p.toLowerCase().includes(query)),
  );
  $('#rec-empty').hidden = shown.length > 0;
  $('#rec-empty-title').textContent = all.length ? 'No matches' : 'No recordings yet';
  $('#rec-empty-text').textContent = all.length
    ? 'Try a different meeting code or name.'
    : 'Start recording from the toolbar in a meeting. When it stops, the recording shows up here with its transcript.';
  let lastDay = '';
  for (const r of shown) {
    const day = dateFormat.format(r.startedAt);
    if (day !== lastDay) {
      list.append(el('li', 'rec-day', day));
      lastDay = day;
    }
    const li = el('li');
    const link = el('a', 'rec-row');
    link.href = `/recordings/${r.id}`;
    link.dataset.link = '';
    const thumb = el('span', 'rec-thumb');
    thumb.append(icon(r.roomFile || r.status === 'processing' ? 'film' : 'file-text'));
    const text = el('span', 'rec-text');
    text.append(el('strong', 'rec-room', r.roomId));
    text.append(el('span', 'rec-meta', `${timeFormat.format(r.startedAt)} · ${duration(r.endedAt - r.startedAt)} · ${people(r.people)}`));
    const tags = el('span', 'rec-chips');
    tags.append(...chips(r));
    link.append(thumb, text, tags, icon('chevron-right', 'sm'));
    li.append(link);
    list.append(li);
  }
}

async function loadList() {
  $('#rec-error').textContent = '';
  try {
    const data = await api('GET', '/api/recordings');
    all = data.recordings;
    $('#rec-scope').textContent = data.canDelete
      ? 'Every recording on this server. You see them all because you are an admin.'
      : 'Recordings of meetings you were in.';
  } catch (err) {
    all = [];
    $('#rec-error').textContent = err.message;
  }
  renderList();
}

$('#rec-filter').addEventListener('input', renderList);

// ---------- notes: a small, safe Markdown renderer ----------

/** Adds **bold**, *italic*, and `code` as elements; everything else stays text. */
function inline(parent, text) {
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*\s][^*]*\*)/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) parent.append(text.slice(last, match.index));
    const token = match[0];
    if (token.startsWith('**')) parent.append(el('strong', '', token.slice(2, -2)));
    else if (token.startsWith('`')) parent.append(el('code', '', token.slice(1, -1)));
    else parent.append(el('em', '', token.slice(1, -1)));
    last = match.index + token.length;
  }
  if (last < text.length) parent.append(text.slice(last));
}

function renderMarkdown(container, markdown) {
  container.textContent = '';
  let list = null;
  let paragraph = null;
  const close = () => {
    list = null;
    paragraph = null;
  };
  for (const raw of markdown.split('\n')) {
    const line = raw.trimEnd();
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    const bullet = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (!line.trim()) {
      close();
    } else if (heading) {
      close();
      // The notes file starts with the meeting code as "#"; the page already shows it.
      const level = Math.min(4, heading[1].length + 1);
      const h = el(`h${level}`);
      inline(h, heading[2]);
      container.append(h);
    } else if (bullet) {
      paragraph = null;
      const ordered = /^\s*\d/.test(line);
      if (!list || (list.tagName === 'OL') !== ordered) {
        list = el(ordered ? 'ol' : 'ul');
        container.append(list);
      }
      const item = el('li');
      const task = /^\[( |x|X)\]\s+(.*)$/.exec(bullet[1]);
      if (task) {
        item.className = task[1] === ' ' ? 'task' : 'task done';
        inline(item, task[2]);
      } else {
        inline(item, bullet[1]);
      }
      list.append(item);
    } else {
      list = null;
      if (!paragraph) {
        paragraph = el('p');
        container.append(paragraph);
      } else {
        paragraph.append(' ');
      }
      inline(paragraph, line.trim());
    }
  }
}

// ---------- one recording ----------

let current = null;
let aiAvailable = { transcribe: false, notes: false };
let lines = [];
let activeLine = -1;
let pollTimer = 0;

function selectTab(name) {
  for (const tab of ['notes', 'transcript', 'people']) {
    $(`#rd-tab-${tab}`).setAttribute('aria-selected', String(tab === name));
    $(`#rd-${tab}`).hidden = tab !== name;
  }
}
for (const tab of ['notes', 'transcript', 'people']) $(`#rd-tab-${tab}`).onclick = () => selectTab(tab);

function fileUrl(name, download = false) {
  return `/api/recordings/${encodeURIComponent(current.id)}/files/${encodeURIComponent(name)}${download ? '?download' : ''}`;
}

/** Sources the viewer can watch: the room file, then each person's own file. */
function sources(r) {
  const out = [];
  if (r.roomFile) out.push({ label: r.roomFile.kind === 'audio' ? 'Everyone (audio only)' : 'Everyone', name: r.roomFile.name, offset: 0 });
  r.files
    .filter((f) => f.kind === 'screen')
    .forEach((f, i, all) => {
      const label = `${f.by || 'Someone'}'s screen${all.length > 1 ? ` (${i + 1})` : ''}`;
      out.push({ label, name: f.name, offset: (f.offsetMs ?? 0) / 1000 });
    });
  for (const p of r.people) {
    if (p.file) out.push({ label: `${p.name} only`, name: p.file.name, offset: (p.file.offsetMs ?? 0) / 1000 });
  }
  return out;
}

function playSource(index) {
  const src = sources(current)[index];
  const video = $('#rd-video');
  const empty = $('#rd-player-empty');
  if (!src) {
    video.hidden = true;
    video.removeAttribute('src');
    empty.hidden = false;
    $('#rd-player-text').textContent =
      current.status === 'processing'
        ? 'The combined video is still being made. It is built while no meeting is live, so it can take a while.'
        : 'This recording has no video on the server.';
    return;
  }
  video.hidden = false;
  empty.hidden = true;
  video.dataset.offset = String(src.offset);
  video.src = fileUrl(src.name);
}

/** Moves the player to a moment of the meeting, allowing for a person file's later start. */
function seek(sec) {
  const video = $('#rd-video');
  if (video.hidden || !video.src) return;
  const at = Math.max(0, sec - Number(video.dataset.offset || 0));
  video.currentTime = at;
  void video.play().catch(() => {});
}

function renderLines() {
  const query = $('#rd-find').value.trim().toLowerCase();
  const ol = $('#rd-lines');
  ol.textContent = '';
  activeLine = -1;
  if (!lines.length) {
    const msg =
      current.transcript === 'pending'
        ? 'The transcript is being made. This page updates when it is ready.'
        : current.transcript === 'failed'
          ? 'Transcription failed for this recording. Use Try again above.'
          : current.transcript === 'off'
            ? aiAvailable.transcribe
              ? 'This recording has not been transcribed. Use Transcribe above.'
              : 'This meeting was recorded without transcription. An admin can turn it on under Settings > Server.'
            : 'Nobody spoke while this recording ran.';
    ol.append(el('li', 'rd-line-empty', msg));
    return;
  }
  let shown = 0;
  lines.forEach((line, index) => {
    if (query && !line.text.toLowerCase().includes(query) && !line.speaker.toLowerCase().includes(query)) return;
    shown++;
    const li = el('li', 'rd-line');
    li.dataset.index = String(index);
    const button = el('button', 'rd-time', clock(line.start));
    button.type = 'button';
    button.title = 'Play from here';
    button.onclick = () => seek(line.start);
    const body = el('div', 'rd-body');
    body.append(el('strong', '', line.speaker), el('p', '', line.text));
    li.append(button, body);
    ol.append(li);
  });
  if (!shown) ol.append(el('li', 'rd-line-empty', 'No lines match.'));
}

$('#rd-find').addEventListener('input', renderLines);

$('#rd-video').addEventListener('timeupdate', () => {
  if (!lines.length) return;
  const t = $('#rd-video').currentTime + Number($('#rd-video').dataset.offset || 0);
  let index = -1;
  for (let i = 0; i < lines.length && lines[i].start <= t; i++) index = i;
  if (index === activeLine) return;
  activeLine = index;
  for (const li of document.querySelectorAll('.rd-line.active')) li.classList.remove('active');
  const li = document.querySelector(`.rd-line[data-index="${index}"]`);
  if (!li) return;
  li.classList.add('active');
  // Follow along only while the transcript tab is open, and without scrolling the page.
  if (!$('#rd-transcript').hidden) {
    const panel = $('#rd-transcript');
    const top = li.offsetTop - panel.offsetTop;
    if (top < panel.scrollTop || top > panel.scrollTop + panel.clientHeight - 60) panel.scrollTo({ top: top - 40, behavior: 'smooth' });
  }
});

function renderFiles(r) {
  const ul = $('#rd-files');
  ul.textContent = '';
  const label = (f) => {
    if (f.kind === 'av' || f.kind === 'video') return 'Everyone, video';
    if (f.kind === 'audio') return 'Everyone, audio';
    if (f.kind === 'notes') return 'Meeting notes';
    if (f.kind === 'transcript') return `Transcript (${f.name.split('.').pop().toUpperCase()})`;
    if (f.kind === 'screen') return `${f.by || 'Someone'}'s screen`;
    const person = r.people.find((p) => p.file?.name === f.name);
    return person ? person.name : f.name;
  };
  const order = { av: 0, video: 0, audio: 0, notes: 1, transcript: 2, screen: 3, person: 4 };
  for (const f of [...r.files].sort((a, b) => (order[a.kind] ?? 9) - (order[b.kind] ?? 9))) {
    if (f.name === 'manifest.json') continue;
    const li = el('li');
    const a = el('a', 'rd-file');
    a.href = fileUrl(f.name, true);
    a.setAttribute('download', '');
    const text = el('span', 'rd-file-text');
    text.append(el('strong', '', label(f)), el('span', '', `${f.name} · ${size(f.bytes)}`));
    a.append(icon(f.kind === 'notes' || f.kind === 'transcript' ? 'file-text' : 'film', 'sm'), text, icon('download', 'sm'));
    li.append(a);
    ul.append(li);
  }
}

function renderPeople(r) {
  const ul = $('#rd-people-list');
  ul.textContent = '';
  for (const p of r.people) {
    const li = el('li');
    const text = el('span', 'person-text');
    text.append(el('strong', '', p.name), el('span', '', p.guest ? 'Guest' : 'Member'));
    li.append(text);
    if (p.file) {
      const a = el('a', 'icon-btn sm');
      a.href = fileUrl(p.file.name, true);
      a.title = `Download ${p.name}'s recording`;
      a.setAttribute('aria-label', a.title);
      a.append(icon('download', 'sm'));
      li.append(a);
    }
    ul.append(li);
  }
}

/** What the Transcribe button would do, or null when there is nothing to do. */
function transcribeAction(r) {
  if (!aiAvailable.transcribe || r.status === 'uploading' || r.status === 'uploaded') return null;
  if (r.transcript === 'pending' || r.notes === 'pending') return null;
  if (!r.people.some((p) => p.file)) return null;
  if (r.transcript === 'failed') return 'Try transcribing again';
  if (r.transcript !== 'ready') return aiAvailable.notes ? 'Transcribe and write notes' : 'Transcribe';
  if (aiAvailable.notes && r.notes !== 'ready') return r.notes === 'failed' ? 'Try writing notes again' : 'Write AI notes';
  return null;
}

function renderTranscribe() {
  const action = current ? transcribeAction(current) : null;
  $('#rd-transcribe').hidden = !action;
  $('#rd-transcribe').disabled = false;
  if (action) $('#rd-transcribe-label').textContent = action;
}

/** While AI work runs, refresh quietly until it is done. */
function pollWhilePending(id) {
  clearTimeout(pollTimer);
  if (!current || (current.transcript !== 'pending' && current.notes !== 'pending')) return;
  pollTimer = setTimeout(async () => {
    if (current?.id !== id || $('#view-recording').hidden) return;
    await loadRecording(id, true);
  }, 10_000);
}

async function loadRecording(id, quiet = false) {
  if (!quiet) {
    current = null;
    lines = [];
  }
  clearTimeout(pollTimer);
  if (quiet) {
    try {
      const data = await api('GET', `/api/recordings/${encodeURIComponent(id)}`);
      const r = data.recording;
      const changed = r.transcript !== current?.transcript || r.notes !== current?.notes;
      if (changed) return showRecording(data, true);
      pollWhilePending(id);
    } catch {
      pollWhilePending(id);
    }
    return;
  }
  $('#rd-error').textContent = '';
  $('#rd-body').hidden = true;
  $('#rd-delete').hidden = true;
  $('#rd-title').textContent = '';
  $('#rd-meta').textContent = 'Loading…';
  $('#rd-video').removeAttribute('src');
  let data;
  try {
    data = await api('GET', `/api/recordings/${encodeURIComponent(id)}`);
  } catch (err) {
    $('#rd-meta').textContent = '';
    $('#rd-error').textContent = err.message;
    return;
  }
  showRecording(data, false);
}

/** Renders a recording. `refresh` keeps the player where it is (an AI step just finished). */
function showRecording(data, refresh) {
  const r = data.recording;
  current = r;
  aiAvailable = data.ai ?? aiAvailable;
  lines = r.transcriptLines ?? [];
  document.title = `${r.roomId} · Recording · Mirror`;
  $('#rd-title').textContent = r.roomId;
  $('#rd-meta').textContent = `${dateFormat.format(r.startedAt)}, ${timeFormat.format(r.startedAt)} · ${duration(r.endedAt - r.startedAt)} · ${r.people.length} ${r.people.length === 1 ? 'person' : 'people'}`;
  $('#rd-delete').hidden = !data.canDelete;
  $('#rd-body').hidden = false;

  const select = $('#rd-source');
  if (!refresh) {
    select.textContent = '';
    sources(r).forEach((s, i) => select.add(new Option(s.label, String(i))));
    select.parentElement.hidden = select.options.length < 2;
    playSource(0);
  }
  const note = $('#rd-player-note');
  note.hidden = Boolean(r.roomFile) || !select.options.length;
  note.textContent = 'The video of everyone together is still being made; it is built while no meeting is live. Until then, you can watch each person on their own.';

  if (r.notes) {
    // The file opens with the meeting code and attendees, which the page header already shows.
    renderMarkdown($('#rd-notes'), r.notes.replace(/^# .*\n+[^\n]*\n+/, ''));
  } else {
    const action = transcribeAction(r);
    const msg =
      r.notes === 'pending' || r.transcript === 'pending'
        ? 'Notes are written after the transcript is ready. This page updates when they are.'
        : action
          ? `No AI notes yet. Use “${action}” above.`
          : r.notes === 'failed'
            ? 'Writing notes failed for this recording.'
            : 'No AI notes for this recording. An admin can choose a notes provider under Settings > Server.';
    $('#rd-notes').textContent = '';
    $('#rd-notes').append(el('p', 'rd-line-empty', msg));
  }
  if (!refresh) $('#rd-find').value = '';
  renderLines();
  renderFiles(r);
  renderPeople(r);
  if (!refresh) selectTab(r.notes ? 'notes' : 'transcript');
  $('#rd-error').textContent = r.errors.length ? `Some processing failed: ${r.errors.join('; ')}` : '';
  renderTranscribe();
  pollWhilePending(r.id);
}

$('#rd-transcribe').onclick = async () => {
  if (!current) return;
  const button = $('#rd-transcribe');
  button.disabled = true;
  $('#rd-error').textContent = '';
  try {
    const data = await api('POST', `/api/recordings/${encodeURIComponent(current.id)}/transcribe`);
    showRecording({ ...data, canDelete: !$('#rd-delete').hidden, ai: aiAvailable }, true);
    selectTab('transcript');
  } catch (err) {
    button.disabled = false;
    $('#rd-error').textContent = err.message;
  }
};

$('#rd-source').addEventListener('change', () => {
  const video = $('#rd-video');
  const wasAt = video.currentTime + Number(video.dataset.offset || 0);
  playSource(Number($('#rd-source').value));
  video.addEventListener('loadedmetadata', () => seek(wasAt), { once: true });
});

$('#rd-delete').onclick = async () => {
  if (!current) return;
  const ok = confirm(`Delete the recording of ${current.roomId}? Its video, transcript, and notes are removed from the server for everyone. This can't be undone.`);
  if (!ok) return;
  try {
    await api('DELETE', `/api/recordings/${encodeURIComponent(current.id)}`);
    window.dispatchEvent(new CustomEvent('mirror:navigate', { detail: '/recordings' }));
  } catch (err) {
    $('#rd-error').textContent = err.message;
  }
};

window.addEventListener('mirror:view', (event) => {
  if (event.detail === 'recordings') void loadList();
  if (event.detail !== 'recording') $('#rd-video').pause();
});
window.addEventListener('mirror:recording', (event) => void loadRecording(event.detail));
