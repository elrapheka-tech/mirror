// SPDX-License-Identifier: Apache-2.0
// Scheduled meetings: the calendar at /meetings (agenda, week, month), one meeting at
// /meetings/<id>, the scheduling dialog with invitees' availability, "Upcoming" on the home page,
// and the Calendar and email/calendar-app settings. app.js routes here with "mirror:view" and
// "mirror:meeting" events.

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

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `request failed (${res.status})`);
  return data;
}

function navigate(path) {
  window.dispatchEvent(new CustomEvent('mirror:navigate', { detail: path }));
}

function me() {
  return window.mirrorAuth?.user ?? null;
}

function readStore(key) {
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function writeStore(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private mode */
  }
}

// ---------- dates ----------

const DAY = 86_400_000;
/** Guests may join from this long before the start (the server enforces it). */
const EARLY_MS = 15 * 60_000;
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
/** Hour labels for the week grid and availability scale: "10 AM" or "10", by locale. */
const hourFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric' });
const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
const shortDayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
const monthFmt = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' });
const weekdayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

function startOfDay(t) {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function addDays(t, n) {
  const d = new Date(t);
  d.setDate(d.getDate() + n);
  return d.getTime();
}

/** Weeks start on Monday. */
function startOfWeek(t) {
  const d = new Date(startOfDay(t));
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}

function startOfMonth(t) {
  const d = new Date(startOfDay(t));
  d.setDate(1);
  return d.getTime();
}

function endOf(m) {
  return m.startsAt + m.durationMin * 60_000;
}

function dayLabel(t) {
  const today = startOfDay(Date.now());
  const day = startOfDay(t);
  if (day === today) return 'Today';
  if (day === addDays(today, 1)) return 'Tomorrow';
  return dayFmt.format(t);
}

function range(m) {
  return `${timeFmt.format(m.startsAt)} – ${timeFmt.format(endOf(m))}`;
}

/** Joinable for everyone from 15 minutes before until the end. */
function joinableSoon(m, now = Date.now()) {
  return !m.cancelled && now >= m.startsAt - EARLY_MS && now <= endOf(m);
}

const RESPONSE_LABEL = { accepted: 'Going', tentative: 'Maybe', declined: 'Not going', 'needs-action': 'Invited' };

// ---------- calendar page ----------

const cal = {
  view: ['agenda', 'week', 'month'].includes(readStore('mirrorCalView')) ? readStore('mirrorCalView') : 'agenda',
  anchor: Date.now(),
  load: 0,
};

function calRange() {
  if (cal.view === 'week') {
    const from = startOfWeek(cal.anchor);
    return { from, to: addDays(from, 7) };
  }
  if (cal.view === 'month') {
    const from = startOfWeek(startOfMonth(cal.anchor));
    return { from, to: addDays(from, 42) };
  }
  const from = startOfDay(cal.anchor);
  return { from, to: addDays(from, 30) };
}

function calTitle() {
  const { from, to } = calRange();
  if (cal.view === 'month') return monthFmt.format(cal.anchor);
  if (cal.view === 'week') return `${shortDayFmt.format(from)} – ${shortDayFmt.format(addDays(to, -1))}`;
  return `${shortDayFmt.format(from)} – ${shortDayFmt.format(addDays(to, -1))}`;
}

function meetingChip(m, className = 'cal-chip') {
  const a = el('a', `${className}${m.cancelled ? ' cancelled' : ''}${m.response === 'declined' ? ' declined' : ''}`);
  // A repeating meeting's entry opens on that date.
  a.href = m.repeats ? `/meetings/${m.id}?at=${m.startsAt}` : `/meetings/${m.id}`;
  a.dataset.link = '';
  return a;
}

function renderAgenda(list) {
  const body = el('div', 'agenda');
  if (!list.length) {
    const empty = el('div', 'empty-state');
    empty.append(el('span', 'empty-icon'), el('strong', '', 'Nothing scheduled'), el('p', '', 'Schedule a meeting and it shows up here, with its link ready to share.'));
    empty.querySelector('.empty-icon').append(icon('calendar', 'lg'));
    body.append(empty);
    return body;
  }
  let lastDay = 0;
  let group = null;
  for (const m of list) {
    const day = startOfDay(m.startsAt);
    if (day !== lastDay) {
      lastDay = day;
      const section = el('section', 'agenda-day');
      section.append(el('h3', '', dayLabel(m.startsAt)));
      group = el('ul', 'agenda-list');
      section.append(group);
      body.append(section);
    }
    const li = el('li');
    const row = meetingChip(m, 'agenda-row');
    const when = el('span', 'agenda-time', range(m));
    const text = el('span', 'agenda-text');
    text.append(
      el('strong', '', m.title),
      el('span', '', [m.isOrganizer ? `You organize · ${m.invitees} invited` : `By ${m.organizerName}`, m.repeats].filter(Boolean).join(' · ')),
    );
    const tags = el('span', 'agenda-tags');
    if (m.cancelled) tags.append(el('span', 'rec-chip bad', 'Cancelled'));
    else if (m.response) tags.append(el('span', `rec-chip ${m.response === 'accepted' ? 'ok' : m.response === 'declined' ? 'muted' : 'wait'}`, RESPONSE_LABEL[m.response]));
    row.append(when, text, tags);
    li.append(row);
    if (joinableSoon(m)) {
      const join = el('a', 'btn btn-primary btn-sm agenda-join', 'Join');
      join.href = `/${m.code}`;
      join.dataset.link = '';
      li.append(join);
    }
    group.append(li);
  }
  return body;
}

/** Side-by-side columns for overlapping events in one day. */
function layoutDay(items) {
  const sorted = [...items].sort((a, b) => a.start - b.start || b.end - a.end);
  const cols = [];
  for (const it of sorted) {
    let c = cols.findIndex((end) => end <= it.start);
    if (c < 0) {
      c = cols.length;
      cols.push(0);
    }
    cols[c] = it.end;
    it.col = c;
  }
  for (const it of sorted) it.cols = cols.length;
  return sorted;
}

function renderWeek(list, busy) {
  const { from } = calRange();
  const wrap = el('div', 'week');
  const head = el('div', 'week-head');
  head.append(el('span'));
  const today = startOfDay(Date.now());
  for (let i = 0; i < 7; i++) {
    const d = addDays(from, i);
    const h = el('span', `week-day${d === today ? ' today' : ''}`);
    h.append(el('small', '', weekdayFmt.format(d)), el('b', '', String(new Date(d).getDate())));
    head.append(h);
  }
  const scroll = el('div', 'week-scroll');
  const grid = el('div', 'week-grid');
  const hours = el('div', 'week-hours');
  for (let h = 0; h < 24; h++) hours.append(el('span', '', h === 0 ? '' : hourFmt.format(new Date(2026, 0, 1, h))));
  grid.append(hours);
  for (let i = 0; i < 7; i++) {
    const dayStart = addDays(from, i);
    const dayEnd = addDays(from, i + 1);
    const col = el('div', `week-col${dayStart === today ? ' today' : ''}`);
    col.dataset.day = String(dayStart);
    const items = [
      ...busy.filter((b) => b.end > dayStart && b.start < dayEnd).map((b) => ({ start: Math.max(b.start, dayStart), end: Math.min(b.end, dayEnd), busy: true })),
      ...list.filter((m) => endOf(m) > dayStart && m.startsAt < dayEnd).map((m) => ({ start: Math.max(m.startsAt, dayStart), end: Math.min(endOf(m), dayEnd), m })),
    ];
    for (const it of layoutDay(items)) {
      const top = ((it.start - dayStart) / DAY) * 100;
      const height = Math.max(((it.end - it.start) / DAY) * 100, 1.2);
      const block = it.busy ? el('div', 'week-busy') : meetingChip(it.m, 'week-event');
      block.style.top = `${top}%`;
      block.style.height = `${height}%`;
      block.style.left = `calc(${(it.col / it.cols) * 100}% + 2px)`;
      block.style.width = `calc(${100 / it.cols}% - 4px)`;
      if (it.busy) block.title = 'Busy in your calendar';
      else {
        block.append(el('strong', '', it.m.title), el('span', '', timeFmt.format(it.m.startsAt)));
        block.title = `${it.m.title}, ${range(it.m)}`;
      }
      col.append(block);
    }
    if (dayStart === today) {
      const now = el('div', 'week-now');
      now.style.top = `${((Date.now() - dayStart) / DAY) * 100}%`;
      col.append(now);
    }
    // Double-click an empty spot to schedule at that time.
    col.addEventListener('dblclick', (e) => {
      if (e.target !== col) return;
      const rect = col.getBoundingClientRect();
      const minutes = Math.floor((((e.clientY - rect.top) / rect.height) * 1440) / 30) * 30;
      openSchedule({ startsAt: dayStart + minutes * 60_000 });
    });
    grid.append(col);
  }
  scroll.append(grid);
  wrap.append(head, scroll);
  // Start the view around the working day.
  requestAnimationFrame(() => {
    scroll.scrollTop = (grid.scrollHeight / 24) * 7.5;
  });
  return wrap;
}

function renderMonth(list) {
  const { from } = calRange();
  const month = new Date(cal.anchor).getMonth();
  const wrap = el('div', 'month');
  for (let i = 0; i < 7; i++) wrap.append(el('span', 'month-dow', weekdayFmt.format(addDays(from, i))));
  const today = startOfDay(Date.now());
  for (let i = 0; i < 42; i++) {
    const day = addDays(from, i);
    const cell = el('div', `month-cell${new Date(day).getMonth() !== month ? ' other' : ''}${day === today ? ' today' : ''}`);
    const num = el('button', 'month-num', String(new Date(day).getDate()));
    num.type = 'button';
    num.title = 'Show this day';
    num.onclick = () => {
      cal.anchor = day;
      setView('agenda');
    };
    cell.append(num);
    const items = list.filter((m) => startOfDay(m.startsAt) === day);
    for (const m of items.slice(0, 3)) {
      const chip = meetingChip(m, 'month-chip');
      chip.append(el('span', 'month-time', timeFmt.format(m.startsAt)), el('span', '', m.title));
      chip.title = `${m.title}, ${range(m)}`;
      cell.append(chip);
    }
    if (items.length > 3) {
      const more = el('button', 'month-more', `${items.length - 3} more`);
      more.type = 'button';
      more.onclick = num.onclick;
      cell.append(more);
    }
    cell.addEventListener('dblclick', (e) => {
      if (e.target === cell) openSchedule({ startsAt: day + 10 * 3_600_000 });
    });
    wrap.append(cell);
  }
  return wrap;
}

async function renderCalendar() {
  const load = ++cal.load;
  for (const b of document.querySelectorAll('[data-cal-view]')) b.setAttribute('aria-pressed', String(b.dataset.calView === cal.view));
  $('#cal-title').textContent = calTitle();
  $('#cal-error').textContent = '';
  const { from, to } = calRange();
  let list = [];
  let busy = [];
  try {
    const [data, b] = await Promise.all([
      api('GET', `/api/meetings?from=${from}&to=${to}`),
      cal.view === 'week' ? api('GET', `/api/calendar/busy?from=${from}&to=${to}`).catch(() => null) : null,
    ]);
    list = data.meetings;
    // Busy times from a connected calendar; Mirror's own meetings are drawn already.
    const mine = b?.busy?.[me()?.email]?.busy ?? [];
    busy = mine.filter((x) => !x.title && !list.some((m) => Math.abs(m.startsAt - x.start) < 60_000 && Math.abs(endOf(m) - x.end) < 60_000));
  } catch (err) {
    $('#cal-error').textContent = err.message;
  }
  if (load !== cal.load) return;
  const body = $('#cal-body');
  body.textContent = '';
  body.dataset.view = cal.view;
  if (cal.view === 'week') body.append(renderWeek(list, busy));
  else if (cal.view === 'month') body.append(renderMonth(list));
  else body.append(renderAgenda(list.filter((m) => endOf(m) > Date.now() - 3_600_000 || cal.anchor < startOfDay(Date.now()))));
  $('#cal-busy-note').hidden = !(cal.view === 'week' && busy.length);
}

function setView(view) {
  cal.view = view;
  writeStore('mirrorCalView', view);
  void renderCalendar();
}

for (const b of document.querySelectorAll('[data-cal-view]')) b.onclick = () => setView(b.dataset.calView);
$('#cal-today').onclick = () => {
  cal.anchor = Date.now();
  void renderCalendar();
};
function step(dir) {
  if (cal.view === 'month') {
    const d = new Date(cal.anchor);
    d.setDate(1);
    d.setMonth(d.getMonth() + dir);
    cal.anchor = d.getTime();
  } else {
    cal.anchor = addDays(cal.anchor, dir * (cal.view === 'week' ? 7 : 30));
  }
  void renderCalendar();
}
$('#cal-prev').onclick = () => step(-1);
$('#cal-next').onclick = () => step(1);

// ---------- scheduling dialog ----------

const sched = { editing: null, invitees: [], people: [], peopleLoaded: false, emailEnabled: false, availTimer: 0 };

function pad(n) {
  return String(n).padStart(2, '0');
}

function toDateInput(t) {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function toTimeInput(t) {
  const d = new Date(t);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function selectedStart() {
  const date = $('#sc-date').value;
  const time = $('#sc-time').value;
  if (!date || !time) return NaN;
  return new Date(`${date}T${time}`).getTime();
}

function renderChips() {
  const box = $('#sc-chips');
  for (const chip of box.querySelectorAll('.chip')) chip.remove();
  for (const email of sched.invitees) {
    const person = sched.people.find((p) => p.email === email);
    const chip = el('span', 'chip');
    chip.append(el('span', '', person ? person.name : email));
    if (person) chip.title = email;
    const x = el('button', 'chip-x');
    x.type = 'button';
    x.setAttribute('aria-label', `Remove ${person?.name ?? email}`);
    x.append(icon('x', 'xs'));
    x.onclick = () => {
      sched.invitees = sched.invitees.filter((e) => e !== email);
      renderChips();
      queueAvailability();
    };
    chip.append(x);
    box.insertBefore(chip, $('#sc-invite'));
  }
}

/** Takes what was typed: an email, or a teammate's name from the list. */
function addInvitee(raw) {
  const text = raw.trim().replace(/[,;]$/, '');
  if (!text) return true;
  const person =
    sched.people.find((p) => p.email.toLowerCase() === text.toLowerCase()) ??
    sched.people.find((p) => p.name.toLowerCase() === text.toLowerCase()) ??
    sched.people.find((p) => `${p.name} <${p.email}>`.toLowerCase() === text.toLowerCase());
  const email = (person?.email ?? text).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    $('#sc-error').textContent = `"${text}" is not a teammate's name or an email address.`;
    return false;
  }
  if (email !== me()?.email && !sched.invitees.includes(email)) sched.invitees.push(email);
  $('#sc-error').textContent = '';
  renderChips();
  queueAvailability();
  return true;
}

$('#sc-invite').addEventListener('keydown', (e) => {
  if (['Enter', ',', ';', 'Tab'].includes(e.key) && e.currentTarget.value.trim()) {
    e.preventDefault();
    if (addInvitee(e.currentTarget.value)) e.currentTarget.value = '';
  } else if (e.key === 'Backspace' && !e.currentTarget.value && sched.invitees.length) {
    sched.invitees.pop();
    renderChips();
    queueAvailability();
  }
});
// Picking from the suggestions fills the input completely; take it right away.
$('#sc-invite').addEventListener('input', (e) => {
  const v = e.currentTarget.value;
  if (sched.people.some((p) => `${p.name} <${p.email}>` === v)) {
    addInvitee(v);
    e.currentTarget.value = '';
  }
});
$('#sc-chips').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) $('#sc-invite').focus();
});

async function loadPeople() {
  if (sched.peopleLoaded) return;
  try {
    const [people, calendar] = await Promise.all([api('GET', '/api/people'), api('GET', '/api/calendar')]);
    sched.people = people.people.filter((p) => p.email !== me()?.email);
    sched.emailEnabled = calendar.emailEnabled;
    const list = $('#sc-people');
    list.textContent = '';
    for (const p of sched.people) list.append(new Option(`${p.name} <${p.email}>`));
    sched.peopleLoaded = true;
  } catch {
    /* typing emails still works */
  }
}

function queueAvailability() {
  clearTimeout(sched.availTimer);
  sched.availTimer = setTimeout(() => void renderAvailability(), 300);
}

/** One row per person: their busy times on the chosen day, and the chosen slot on top. */
async function renderAvailability() {
  const start = selectedStart();
  const box = $('#sc-avail');
  if (!Number.isFinite(start)) {
    box.hidden = true;
    return;
  }
  const dayStart = startOfDay(start);
  const from = dayStart + 7 * 3_600_000;
  const to = dayStart + 21 * 3_600_000;
  const emails = [me()?.email, ...sched.invitees].filter(Boolean);
  let data;
  try {
    data = await api('GET', `/api/calendar/busy?from=${dayStart}&to=${addDays(dayStart, 1)}&emails=${encodeURIComponent(emails.join(','))}`);
  } catch {
    box.hidden = true;
    return;
  }
  const end = start + Number($('#sc-duration').value) * 60_000;
  const rows = $('#sc-avail-rows');
  rows.textContent = '';
  const conflicts = [];
  const scale = el('div', 'avail-row avail-scale');
  scale.append(el('span'));
  const ticks = el('div', 'avail-track');
  for (let h = 8; h <= 20; h += 2) {
    const t = el('span', 'avail-tick', hourFmt.format(new Date(2026, 0, 1, h)));
    t.style.left = `${((h - 7) / 14) * 100}%`;
    ticks.append(t);
  }
  scale.append(ticks);
  rows.append(scale);
  for (const email of emails) {
    const info = data.busy[email];
    const row = el('div', 'avail-row');
    const isMe = email === me()?.email;
    row.append(el('span', 'avail-name', isMe ? 'You' : info?.name || email));
    const track = el('div', 'avail-track');
    const slot = el('div', 'avail-slot');
    slot.style.left = `${Math.max(0, ((start - from) / (to - from)) * 100)}%`;
    slot.style.width = `${Math.max(0.5, ((Math.min(end, to) - Math.max(start, from)) / (to - from)) * 100)}%`;
    if (!info || info.busy === null) {
      track.classList.add('unknown');
      track.title = 'No calendar shared: an outside guest, or someone who has not connected a calendar';
    } else {
      for (const b of info.busy) {
        if (b.end <= from || b.start >= to) continue;
        const bar = el('div', 'avail-busy');
        bar.style.left = `${((Math.max(b.start, from) - from) / (to - from)) * 100}%`;
        bar.style.width = `${((Math.min(b.end, to) - Math.max(b.start, from)) / (to - from)) * 100}%`;
        track.append(bar);
        // Editing a meeting should not flag the meeting itself as a clash.
        const self =
          sched.editing &&
          b.end - b.start === sched.editing.durationMin * 60_000 &&
          new Date(b.start).getHours() * 60 + new Date(b.start).getMinutes() ===
            new Date(sched.editing.startsAt).getHours() * 60 + new Date(sched.editing.startsAt).getMinutes() &&
          (!b.title || b.title === sched.editing.title);
        if (!self && b.start < end && b.end > start) conflicts.push(isMe ? 'you' : info.name || email);
      }
    }
    if (start < to && end > from) track.append(slot);
    row.append(track);
    rows.append(row);
  }
  const unique = [...new Set(conflicts)];
  $('#sc-avail-note').textContent = unique.length ? `Busy then: ${unique.join(', ')}` : 'Everyone with a shared calendar is free then.';
  $('#sc-avail-note').classList.toggle('warn', unique.length > 0);
  box.hidden = false;
}

for (const id of ['#sc-date', '#sc-time', '#sc-duration']) $(id).addEventListener('change', queueAvailability);

// ---------- repeats ----------

/** Shows the repeat options that apply to the chosen kind of repeat. */
function syncRepeatUi() {
  const kind = $('#sc-repeat').value;
  $('#sc-repeat-more').hidden = !kind;
  $('#sc-days').hidden = !['weekly', 'biweekly'].includes(kind);
  const ends = $('#sc-ends').value;
  $('#sc-until-wrap').hidden = ends !== 'until';
  $('#sc-count-wrap').hidden = ends !== 'count';
}

function setDays(days) {
  for (const b of document.querySelectorAll('#sc-days [data-day]')) b.setAttribute('aria-pressed', String(days.includes(Number(b.dataset.day))));
}

function chosenDays() {
  return [...document.querySelectorAll('#sc-days [aria-pressed="true"]')].map((b) => Number(b.dataset.day));
}

$('#sc-repeat').addEventListener('change', () => {
  // Weekly starts on the meeting's own weekday.
  if (['weekly', 'biweekly'].includes($('#sc-repeat').value) && !chosenDays().length) {
    const start = selectedStart();
    setDays([Number.isFinite(start) ? new Date(start).getDay() : 1]);
  }
  syncRepeatUi();
});
$('#sc-ends').addEventListener('change', () => {
  if ($('#sc-ends').value === 'until' && !$('#sc-until').value) {
    const start = selectedStart();
    $('#sc-until').value = toDateInput(addDays(Number.isFinite(start) ? start : Date.now(), 90));
  }
  syncRepeatUi();
});
for (const b of document.querySelectorAll('#sc-days [data-day]')) {
  b.onclick = () => {
    const on = b.getAttribute('aria-pressed') !== 'true';
    // At least one day stays chosen.
    if (!on && chosenDays().length === 1) return;
    b.setAttribute('aria-pressed', String(on));
  };
}

/** The dialog's repeat choice as the API's rule, or null. */
function readRecurrence() {
  const kind = $('#sc-repeat').value;
  if (!kind) return null;
  const custom = /^custom-(daily|weekly|monthly)-(\d+)$/.exec(kind);
  if (custom) {
    const rule = { freq: custom[1], interval: Number(custom[2]), byDay: custom[1] === 'weekly' ? chosenDays() : [], until: null, count: null };
    if ($('#sc-ends').value === 'until' && $('#sc-until').value) rule.until = new Date(`${$('#sc-until').value}T23:59:59`).getTime();
    else if ($('#sc-ends').value === 'count') rule.count = Math.max(1, Math.min(1000, Number($('#sc-count').value) || 1));
    return rule;
  }
  const rule = {
    freq: kind === 'weekdays' || kind === 'biweekly' ? 'weekly' : kind,
    interval: kind === 'biweekly' ? 2 : 1,
    byDay: kind === 'weekdays' ? [1, 2, 3, 4, 5] : ['weekly', 'biweekly'].includes(kind) ? chosenDays() : [],
    until: null,
    count: null,
  };
  const ends = $('#sc-ends').value;
  if (ends === 'until' && $('#sc-until').value) {
    // Through the end of that day, local time.
    rule.until = new Date(`${$('#sc-until').value}T23:59:59`).getTime();
  } else if (ends === 'count') {
    rule.count = Math.max(1, Math.min(1000, Number($('#sc-count').value) || 1));
  }
  return rule;
}

/** Fills the repeat controls from a saved rule. */
function writeRecurrence(rule, startsAt) {
  let kind = '';
  if (rule) {
    const weekdays = rule.freq === 'weekly' && rule.interval === 1 && [...rule.byDay].sort().join() === '1,2,3,4,5';
    if (weekdays) kind = 'weekdays';
    else if (rule.freq === 'weekly') kind = rule.interval === 2 ? 'biweekly' : 'weekly';
    else kind = rule.freq;
    // Intervals the menu does not offer (every 3 weeks) are kept as they are.
    if (rule.interval > (rule.freq === 'weekly' ? 2 : 1)) {
      const value = `custom-${rule.freq}-${rule.interval}`;
      if (![...$('#sc-repeat').options].some((o) => o.value === value)) {
        $('#sc-repeat').add(new Option(`Every ${rule.interval} ${{ daily: 'days', weekly: 'weeks', monthly: 'months' }[rule.freq]}`, value));
      }
      kind = value;
    }
  }
  $('#sc-repeat').value = kind;
  setDays(rule?.byDay?.length ? rule.byDay : [new Date(startsAt).getDay()]);
  $('#sc-ends').value = rule?.until ? 'until' : rule?.count ? 'count' : 'never';
  $('#sc-until').value = rule?.until ? toDateInput(rule.until) : '';
  $('#sc-count').value = String(rule?.count ?? 10);
  syncRepeatUi();
}

/** Opens the dialog to schedule (prefill.startsAt) or to edit a meeting (detail from the API). */
async function openSchedule(prefill = {}, editing = null) {
  sched.editing = editing;
  const dialog = $('#schedule-dialog');
  $('#schedule-title').textContent = editing ? 'Edit meeting' : 'Schedule a meeting';
  $('#sc-submit').textContent = editing ? 'Save changes' : 'Schedule';
  $('#sc-error').textContent = '';
  let start = editing?.startsAt ?? prefill.startsAt;
  if (!start) {
    // The next half hour.
    const d = new Date(Date.now() + 30 * 60_000);
    d.setMinutes(d.getMinutes() < 30 ? 30 : 60, 0, 0);
    start = d.getTime();
  }
  $('#sc-title').value = editing?.title ?? '';
  $('#sc-date').value = toDateInput(start);
  $('#sc-time').value = toTimeInput(start);
  const duration = String(editing?.durationMin ?? 30);
  if (![...$('#sc-duration').options].some((o) => o.value === duration)) $('#sc-duration').add(new Option(`${duration} min`, duration));
  $('#sc-duration').value = duration;
  $('#sc-desc').value = editing?.description ?? '';
  writeRecurrence(editing?.recurrence ?? null, start);
  sched.invitees = editing ? editing.inviteeList.map((i) => i.email) : [];
  $('#sc-invite').value = '';
  $('#sc-zone').textContent = `Times are in your time zone, ${localZone}. Everyone sees them in their own.`;
  dialog.showModal();
  $('#sc-title').focus();
  await loadPeople();
  renderChips();
  $('#sc-notify').disabled = !sched.emailEnabled;
  $('#sc-notify').checked = sched.emailEnabled;
  $('#sc-notify-label').textContent = sched.emailEnabled
    ? editing
      ? 'Email the changes'
      : 'Email the invitation'
    : 'Email is not set up on this server; share the link yourself';
  queueAvailability();
}

for (const b of document.querySelectorAll('#schedule-dialog [data-close]')) b.onclick = () => $('#schedule-dialog').close();

$('#schedule-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const pending = $('#sc-invite').value.trim();
  if (pending && !addInvitee(pending)) return;
  $('#sc-invite').value = '';
  const startsAt = selectedStart();
  const body = {
    title: $('#sc-title').value.trim(),
    description: $('#sc-desc').value.trim(),
    startsAt,
    durationMin: Number($('#sc-duration').value),
    timeZone: localZone,
    invitees: sched.invitees,
    notify: $('#sc-notify').checked,
    recurrence: readRecurrence(),
  };
  if (body.recurrence?.until && body.recurrence.until < startsAt) {
    $('#sc-error').textContent = 'The repeat must end after the first meeting.';
    return;
  }
  if (!body.title) {
    $('#sc-error').textContent = 'Give the meeting a title.';
    return;
  }
  const submit = $('#sc-submit');
  submit.disabled = true;
  submit.textContent = body.notify && sched.invitees.length ? 'Sending invitations…' : 'Saving…';
  try {
    const data = sched.editing
      ? await api('PATCH', `/api/meetings/${sched.editing.id}`, body)
      : await api('POST', '/api/meetings', body);
    $('#schedule-dialog').close();
    const problems = [...(data.emailErrors ?? []), ...(data.syncErrors ?? [])];
    pendingFlash = {
      text: `${sched.editing ? 'Saved.' : 'Scheduled.'}${data.emailed ? ` Emailed ${data.emailed} ${data.emailed === 1 ? 'person' : 'people'}.` : ''}${problems.length ? ` Some sends failed: ${problems.join('; ')}` : ''}`,
      state: problems.length ? 'bad' : 'ok',
    };
    // Already on this meeting's page (an edit): reload it; otherwise go there.
    if (location.pathname === `/meetings/${data.meeting.id}`) void loadMeeting(data.meeting.id);
    else navigate(`/meetings/${data.meeting.id}`);
  } catch (err) {
    $('#sc-error').textContent = err.message;
    $('#sc-error').focus();
  } finally {
    submit.disabled = false;
    submit.textContent = sched.editing ? 'Save changes' : 'Schedule';
  }
});

document.addEventListener('click', (e) => {
  const trigger = e.target.closest?.('[data-schedule]');
  if (trigger) void openSchedule();
});

// ---------- one meeting ----------

let current = null;
/** The date shown for a repeating meeting: the one opened from the calendar, or the next one. */
let currentStart = null;
/** A result from the dialog ("Scheduled. Emailed 2 people."), shown once on the meeting page. */
let pendingFlash = null;

function flash(text, state = 'ok') {
  const note = $('#md-join-note');
  note.textContent = text;
  note.dataset.state = state;
}

async function loadMeeting(id) {
  $('#md-error').textContent = '';
  let data;
  try {
    data = await api('GET', `/api/meetings/${id}`);
  } catch (err) {
    $('#md-body').hidden = true;
    $('#md-error').textContent = err.message;
    return;
  }
  const m = data.meeting;
  current = m;
  const at = Number(new URLSearchParams(location.search).get('at'));
  currentStart = m.recurrence ? (at && !m.skipped.includes(at) ? at : m.nextStart) : m.startsAt;
  const shown = { ...m, startsAt: currentStart ?? m.startsAt };
  document.title = `${m.title} · Mirror`;
  $('#md-body').hidden = false;
  $('#md-badge').hidden = !m.cancelled;
  $('#md-title').textContent = m.title;
  $('#md-when').textContent = m.recurrence && currentStart === null ? 'No dates left in this series' : `${dayLabel(shown.startsAt)}, ${range(shown)}`;
  $('#md-repeats').hidden = !m.repeats;
  $('#md-repeats').textContent = m.repeats
    ? `${m.repeats}${m.skipped.length ? ` · ${m.skipped.length} ${m.skipped.length === 1 ? 'date' : 'dates'} skipped` : ''}`
    : '';
  $('#md-organizer').textContent = m.isOrganizer ? 'You organize this meeting.' : `Organized by ${m.organizerName}`;
  $('#md-join').href = `/${m.code}`;
  $('#md-join').hidden = m.cancelled;
  $('#md-copy').hidden = m.cancelled;
  $('#md-edit').hidden = !m.canEdit || m.cancelled;
  $('#md-skip').hidden = !m.canEdit || m.cancelled || !m.recurrence || currentStart === null;
  $('#md-edit').textContent = m.recurrence ? 'Edit series' : 'Edit';
  $('#md-cancel').textContent = m.recurrence ? 'Cancel series' : 'Cancel meeting';
  $('#md-cancel').hidden = !m.canEdit || m.cancelled;
  if (pendingFlash) {
    flash(pendingFlash.text, pendingFlash.state);
    pendingFlash = null;
  } else {
    flash(
      m.cancelled
        ? 'This meeting was cancelled.'
        : Date.now() > endOf(shown)
          ? m.recurrence
            ? 'This date has passed.'
            : 'This meeting has ended.'
          : 'Guests can join with the link from 15 minutes before the start.',
      'info',
    );
  }
  $('#md-rsvp').hidden = !m.response || m.cancelled;
  for (const b of document.querySelectorAll('[data-rsvp]')) b.setAttribute('aria-pressed', String(b.dataset.rsvp === m.response));
  $('#md-desc-wrap').hidden = !m.description;
  $('#md-desc').textContent = m.description;
  const people = $('#md-people');
  people.textContent = '';
  const row = (name, detail, state) => {
    const li = el('li');
    const text = el('span', 'person-text');
    text.append(el('strong', '', name), el('span', '', detail));
    li.append(text);
    if (state) li.append(el('span', `rec-chip ${state === 'accepted' ? 'ok' : state === 'declined' ? 'muted' : 'wait'}`, RESPONSE_LABEL[state]));
    people.append(li);
  };
  row(m.organizerName, `${m.organizerEmail} · organizer`, null);
  for (const i of m.inviteeList) row(i.name || i.email, i.name ? i.email : 'guest', i.response);
  $('#md-people-title').textContent = `People (${m.inviteeList.length + 1})`;
  $('#md-google').href = m.addToCalendar.google;
  $('#md-outlook').href = m.addToCalendar.outlook;
  $('#md-ics').href = `/api/meetings/${m.id}/ics`;
}

$('#md-copy').onclick = async () => {
  if (!current) return;
  try {
    await navigator.clipboard.writeText(current.link);
    flash('Link copied.');
  } catch {
    flash(current.link, 'info');
  }
};
$('#md-edit').onclick = () => current && void openSchedule({}, current);
$('#md-skip').onclick = async () => {
  if (!current || currentStart === null) return;
  const date = `${dayLabel(currentStart)}, ${timeFmt.format(currentStart)}`;
  if (!confirm(`Skip ${date}? The rest of the series stays.${current.inviteeList.length && sched.emailEnabled ? ' Invitees get the updated series by email.' : ''}`)) return;
  try {
    const data = await api('POST', `/api/meetings/${current.id}/skip`, { start: currentStart });
    pendingFlash = { text: `Skipped ${date}.${data.emailed ? ` Emailed ${data.emailed} ${data.emailed === 1 ? 'person' : 'people'}.` : ''}`, state: 'ok' };
    // Show the next date rather than the skipped one.
    history.replaceState(null, '', `/meetings/${current.id}`);
    void loadMeeting(current.id);
  } catch (err) {
    $('#md-error').textContent = err.message;
  }
};
$('#md-cancel').onclick = async () => {
  if (!current) return;
  const ask = current.inviteeList.length
    ? `Cancel "${current.title}"${current.recurrence ? ' and every date in the series' : ''}? ${sched.emailEnabled ? 'Invitees are emailed, and ' : ''}it is removed from connected calendars.`
    : `Cancel "${current.title}"?`;
  if (!confirm(ask)) return;
  try {
    const data = await api('DELETE', `/api/meetings/${current.id}`);
    pendingFlash = { text: `Cancelled.${data.emailed ? ` Emailed ${data.emailed} ${data.emailed === 1 ? 'person' : 'people'}.` : ''}`, state: 'ok' };
    void loadMeeting(current.id);
  } catch (err) {
    $('#md-error').textContent = err.message;
  }
};
for (const b of document.querySelectorAll('[data-rsvp]')) {
  b.onclick = async () => {
    if (!current) return;
    try {
      await api('POST', `/api/meetings/${current.id}/respond`, { response: b.dataset.rsvp });
      void loadMeeting(current.id);
    } catch (err) {
      $('#md-error').textContent = err.message;
    }
  };
}

// ---------- home: upcoming ----------

async function renderUpcoming() {
  const box = $('#upcoming');
  if (!me()) {
    box.hidden = true;
    return;
  }
  let list = [];
  try {
    list = (await api('GET', `/api/meetings?from=${Date.now() - 3 * 3_600_000}&to=${Date.now() + 7 * DAY}`)).meetings;
  } catch {
    box.hidden = true;
    return;
  }
  list = list.filter((m) => !m.cancelled && endOf(m) > Date.now()).slice(0, 4);
  box.hidden = false;
  const ul = $('#upcoming-list');
  ul.textContent = '';
  if (!list.length) {
    ul.append(el('li', 'upcoming-empty', 'Nothing in the next week.'));
    return;
  }
  for (const m of list) {
    const li = el('li');
    const a = meetingChip(m, 'upcoming-row');
    const when = el('span', 'upcoming-when');
    when.append(el('b', '', startOfDay(m.startsAt) === startOfDay(Date.now()) ? timeFmt.format(m.startsAt) : shortDayFmt.format(m.startsAt)));
    if (startOfDay(m.startsAt) !== startOfDay(Date.now())) when.append(el('small', '', timeFmt.format(m.startsAt)));
    const text = el('span', 'upcoming-text');
    text.append(el('strong', '', m.title), el('span', '', [m.isOrganizer ? `${m.invitees} invited` : `By ${m.organizerName}`, m.repeats].filter(Boolean).join(' · ')));
    a.append(when, text);
    li.append(a);
    if (joinableSoon(m)) {
      const join = el('a', 'btn btn-primary btn-sm', 'Join');
      join.href = `/${m.code}`;
      join.dataset.link = '';
      li.append(join);
    }
    ul.append(li);
  }
}

// ---------- settings: calendar ----------

const PROVIDER_NAMES = { google: 'Google Calendar', microsoft: 'Outlook / Microsoft 365' };

async function renderCalendarSettings() {
  // The result of a connect attempt comes back in the address.
  const params = new URLSearchParams(location.search);
  const connected = params.get('calendar_connected');
  const failed = params.get('calendar_error');
  const flashEl = $('#cal-flash');
  flashEl.hidden = !connected && !failed;
  if (connected) {
    flashEl.textContent = `${PROVIDER_NAMES[connected] ?? connected} is connected. Your Mirror meetings are being added to it.`;
    flashEl.dataset.state = 'ok';
  } else if (failed) {
    flashEl.textContent = `Could not connect the calendar: ${failed}`;
    flashEl.dataset.state = 'bad';
  }
  if (connected || failed) history.replaceState(null, '', `${location.pathname}#calendar`);
  let data;
  try {
    data = await api('GET', '/api/calendar');
  } catch {
    return;
  }
  sched.emailEnabled = data.emailEnabled;
  $('#feed-url').value = data.feedUrl;
  const list = $('#connect-list');
  list.textContent = '';
  let any = false;
  for (const [provider, info] of Object.entries(data.providers)) {
    if (!info.available && !info.connected) continue;
    any = true;
    const li = el('li');
    const text = el('span', 'person-text');
    text.append(el('strong', '', PROVIDER_NAMES[provider]), el('span', '', info.connected ? `Connected${info.email ? ` as ${info.email}` : ''}` : 'Not connected'));
    li.append(text);
    if (info.connected) {
      const off = el('button', 'btn btn-sm', 'Disconnect');
      off.type = 'button';
      off.onclick = async () => {
        if (!confirm(`Disconnect ${PROVIDER_NAMES[provider]}? Meetings already added stay in it.`)) return;
        await api('DELETE', `/api/calendar/${provider}`).catch(() => {});
        void renderCalendarSettings();
      };
      li.append(off);
    } else {
      // A full page load: the provider's consent page is another site.
      const go = el('a', 'btn btn-primary btn-sm', 'Connect');
      go.href = `/oauth/${provider}/start`;
      li.append(go);
    }
    list.append(li);
  }
  $('#connect-none').hidden = any;
}

$('#feed-copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('#feed-url').value);
    $('#feed-copy').lastChild.textContent = ' Copied';
    setTimeout(() => ($('#feed-copy').lastChild.textContent = ' Copy'), 1500);
  } catch {
    $('#feed-url').select();
  }
};
$('#feed-reset').onclick = async () => {
  if (!confirm('Make a new address? Calendars subscribed to the old one stop updating until you add the new one.')) return;
  const data = await api('POST', '/api/calendar/feed/reset').catch(() => null);
  if (data) $('#feed-url').value = data.feedUrl;
};

// ---------- settings: email and calendar apps (admins) ----------

let savedEmail = null;
let savedApps = null;

function fillServerCards(settings) {
  savedEmail = settings.email;
  savedApps = settings.calendarApps;
  const e = settings.email;
  $('#em-host').value = e?.host ?? '';
  $('#em-security').value = e?.security ?? 'starttls';
  $('#em-port').value = e ? String(e.port) : '';
  $('#em-user').value = e?.username ?? '';
  $('#em-pass').value = '';
  $('#em-pass').placeholder = e?.hasPassword ? '•••••••• saved' : '';
  $('#em-from').value = e?.from ?? '';
  const r = e?.replies ?? null;
  $('#em-r-address').value = r?.address ?? '';
  $('#em-r-host').value = r?.host ?? '';
  $('#em-r-security').value = r?.security ?? 'tls';
  $('#em-r-port').value = r ? String(r.port) : '';
  $('#em-r-user').value = r && r.username !== r.address ? r.username : '';
  $('#em-r-pass').value = '';
  $('#em-r-pass').placeholder = r?.hasPassword ? '•••••••• saved' : '';
  $('#em-test').disabled = !e;
  $('#em-off').hidden = !e;
  $('#em-status').textContent = e
    ? `Sending from ${e.from}${r ? `; reading replies at ${r.address}` : ''}`
    : 'Off: invitations are not emailed.';
  $('#app-g-id').value = settings.calendarApps.google?.clientId ?? '';
  $('#app-g-secret').value = '';
  $('#app-g-secret').placeholder = settings.calendarApps.google ? '•••••••• saved' : '';
  $('#app-m-id').value = settings.calendarApps.microsoft?.clientId ?? '';
  $('#app-m-secret').value = '';
  $('#app-m-secret').placeholder = settings.calendarApps.microsoft ? '•••••••• saved' : '';
  $('#redirect-google').textContent = `${location.origin}/oauth/google/callback`;
  $('#redirect-microsoft').textContent = `${location.origin}/oauth/microsoft/callback`;
}

async function saveSettings(patch, statusEl, errorEl) {
  errorEl.textContent = '';
  statusEl.textContent = 'Saving…';
  try {
    const data = await api('PUT', '/admin/settings', patch);
    fillServerCards(data.settings);
    statusEl.textContent = 'Saved.';
    return true;
  } catch (err) {
    statusEl.textContent = '';
    errorEl.textContent = err.message;
    return false;
  }
}

$('#em-security').addEventListener('change', () => {
  if (!$('#em-port').value || ['465', '587', '25'].includes($('#em-port').value)) {
    $('#em-port').value = $('#em-security').value === 'tls' ? '465' : $('#em-security').value === 'starttls' ? '587' : '25';
  }
});
$('#em-r-security').addEventListener('change', () => {
  if (!$('#em-r-port').value || ['993', '143'].includes($('#em-r-port').value)) {
    $('#em-r-port').value = $('#em-r-security').value === 'tls' ? '993' : '143';
  }
});
$('#email-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const email = {
    host: $('#em-host').value.trim(),
    security: $('#em-security').value,
    port: Number($('#em-port').value || ($('#em-security').value === 'tls' ? 465 : 587)),
    username: $('#em-user').value.trim(),
    from: $('#em-from').value.trim(),
  };
  if ($('#em-pass').value) email.password = $('#em-pass').value;
  const address = $('#em-r-address').value.trim();
  if (!address) email.replies = null;
  else {
    email.replies = {
      address,
      host: $('#em-r-host').value.trim(),
      security: $('#em-r-security').value,
      port: Number($('#em-r-port').value || ($('#em-r-security').value === 'tls' ? 993 : 143)),
      username: $('#em-r-user').value.trim() || address,
    };
    if ($('#em-r-pass').value) email.replies.password = $('#em-r-pass').value;
  }
  void saveSettings({ email }, $('#em-status'), $('#em-error'));
});
$('#em-off').onclick = () => {
  if (confirm('Turn off email? Invitations are no longer sent.')) void saveSettings({ email: null }, $('#em-status'), $('#em-error'));
};
$('#em-test').onclick = async () => {
  $('#em-error').textContent = '';
  $('#em-status').textContent = 'Sending…';
  try {
    const data = await api('POST', '/admin/email/test', { to: me()?.email });
    if (data.ok) $('#em-status').textContent = `Works: ${data.detail}.`;
    else {
      $('#em-status').textContent = '';
      $('#em-error').textContent = data.error;
    }
  } catch (err) {
    $('#em-status').textContent = '';
    $('#em-error').textContent = err.message;
  }
};
$('#apps-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const app = (idSel, secretSel, saved) => {
    const clientId = $(idSel).value.trim();
    if (!clientId) return saved ? null : undefined; // cleared: remove; never set: leave
    const out = { clientId };
    if ($(secretSel).value.trim()) out.clientSecret = $(secretSel).value.trim();
    return out;
  };
  const calendarApps = {};
  const google = app('#app-g-id', '#app-g-secret', savedApps?.google);
  const microsoft = app('#app-m-id', '#app-m-secret', savedApps?.microsoft);
  if (google !== undefined) calendarApps.google = google;
  if (microsoft !== undefined) calendarApps.microsoft = microsoft;
  void saveSettings({ calendarApps }, $('#apps-status'), $('#apps-error'));
});

async function renderServerCards() {
  const admin = me()?.role === 'admin';
  for (const form of [$('#email-form'), $('#apps-form')]) form.hidden = !admin;
  if (!admin) return;
  try {
    const data = await api('GET', '/admin/settings');
    fillServerCards(data.settings);
  } catch {
    /* shown by the server section */
  }
}

// ---------- page changes ----------

window.addEventListener('mirror:view', (event) => {
  const view = event.detail;
  if (view === 'meetings') void renderCalendar();
  if (view === 'home') void renderUpcoming();
  if (view === 'settings') {
    void renderCalendarSettings();
    void renderServerCards();
  }
});
window.addEventListener('mirror:meeting', (event) => void loadMeeting(event.detail));
