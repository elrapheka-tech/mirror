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

/** A round avatar with initials; outside guests (no name) get a mail icon. */
function avatar(name, className = 'person-avatar') {
  const a = el('span', className);
  if (name) {
    a.textContent = initials(name);
    a.style.setProperty('--avatar', avatarColor(name));
  } else {
    a.classList.add('guest');
    a.append(icon('mail', 'xs'));
  }
  return a;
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
const HOUR = 3_600_000;
/** Guests may join from this long before the start (the server enforces it). */
const EARLY_MS = 15 * 60_000;
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
/** Hour labels for the week grid and availability scale: "10 AM" or "10", by locale. */
const hourFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric' });
const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
const shortDayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
const shortDateFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' });
const monthFmt = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' });
const monthShortFmt = new Intl.DateTimeFormat(undefined, { month: 'short' });
const weekdayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
const longWeekdayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'long' });
const relFmt = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
const listFmt = new Intl.ListFormat(undefined, { style: 'long', type: 'conjunction' });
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

function lengthLabel(min) {
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const rest = min % 60;
  return rest ? `${h} h ${rest} min` : `${h} ${h === 1 ? 'hour' : 'hours'}`;
}

/** Joinable for everyone from 15 minutes before until the end. */
function joinableSoon(m, now = Date.now()) {
  return !m.cancelled && now >= m.startsAt - EARLY_MS && now <= endOf(m);
}

/** Where a meeting stands now: { state: live | soon | later | ended | cancelled, label }. */
function meetingStatus(m, now = Date.now()) {
  if (m.cancelled) return { state: 'cancelled', label: 'Cancelled' };
  const end = endOf(m);
  if (now > end) return { state: 'ended', label: 'Ended' };
  if (now >= m.startsAt) return { state: 'live', label: 'Happening now' };
  const min = Math.round((m.startsAt - now) / 60_000);
  if (min <= 15) return { state: 'soon', label: min <= 1 ? 'Starting now' : `Starts in ${min} min` };
  if (min < 60) return { state: 'later', label: `Starts in ${min} min` };
  const days = Math.round((startOfDay(m.startsAt) - startOfDay(now)) / DAY);
  if (days === 0) return { state: 'later', label: `Starts ${relFmt.format(Math.round(min / 60), 'hour')}` };
  return { state: 'later', label: `Starts ${relFmt.format(days, 'day')}` };
}

/** "Just you", "You and 2 others", or who organizes it. */
function peopleText(m) {
  if (!m.isOrganizer) return `From ${m.organizerName}`;
  if (!m.invitees) return 'Just you';
  return `You and ${m.invitees} ${m.invitees === 1 ? 'other' : 'others'}`;
}

const RESPONSE_LABEL = { accepted: 'Going', tentative: 'Maybe', declined: 'Not going', 'needs-action': 'No reply' };
const RESPONSE_CHIP = { accepted: 'ok', tentative: 'wait', declined: 'muted', 'needs-action': 'muted' };

// ---------- calendar page ----------

const cal = {
  view: ['agenda', 'week', 'month'].includes(readStore('mirrorCalView')) ? readStore('mirrorCalView') : 'agenda',
  anchor: Date.now(),
  load: 0,
};

/** Week grid: pixels per hour. */
const HOUR_PX = 48;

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
  const last = addDays(to, -1);
  // "December 14 – 20, 2026" reads better than two full dates.
  const sameMonth = new Date(from).getMonth() === new Date(last).getMonth();
  const year = new Date(last).getFullYear();
  if (sameMonth) return `${monthFmt.format(from).replace(String(year), '').trim()} ${new Date(from).getDate()} – ${new Date(last).getDate()}, ${year}`;
  return `${shortDateFmt.format(from)} – ${shortDateFmt.format(last)}, ${year}`;
}

function meetingLinkEl(m, className) {
  const now = Date.now();
  const a = el(
    'a',
    [className, m.cancelled && 'cancelled', m.response === 'declined' && 'declined', endOf(m) < now && 'past'].filter(Boolean).join(' '),
  );
  // A repeating meeting's entry opens on that date.
  a.href = m.repeats ? `/meetings/${m.id}?at=${m.startsAt}` : `/meetings/${m.id}`;
  a.dataset.link = '';
  return a;
}

function joinButton(m, className = 'btn btn-primary btn-sm') {
  const join = el('a', className);
  join.append(icon('video', 'sm'), el('span', '', 'Join'));
  join.href = `/${m.code}`;
  join.dataset.link = '';
  return join;
}

function emptyState(title, text) {
  const empty = el('div', 'empty-state');
  const badge = el('span', 'empty-icon');
  badge.append(icon('calendar', 'lg'));
  const go = el('button', 'btn btn-primary');
  go.type = 'button';
  go.dataset.schedule = '';
  go.append(icon('calendar-plus', 'sm'), el('span', '', 'Schedule meeting'));
  empty.append(badge, el('strong', '', title), el('p', '', text), go);
  return empty;
}

function renderAgenda(list) {
  const body = el('div', 'agenda');
  if (!list.length) {
    body.append(emptyState('Nothing scheduled', 'Meetings you organize or are invited to show up here, with their link ready to share.'));
    return body;
  }
  let lastDay = 0;
  let group = null;
  for (const m of list) {
    const day = startOfDay(m.startsAt);
    if (day !== lastDay) {
      lastDay = day;
      const section = el('section', 'agenda-day');
      const h = el('h3');
      h.append(el('span', '', dayLabel(m.startsAt)));
      if (dayLabel(m.startsAt) !== dayFmt.format(m.startsAt)) h.append(el('small', '', dayFmt.format(m.startsAt)));
      section.append(h);
      group = el('ul', 'agenda-list');
      section.append(group);
      body.append(section);
    }
    const status = meetingStatus(m);
    const li = el('li', `agenda-item is-${status.state}`);
    const row = meetingLinkEl(m, 'agenda-row');
    const when = el('span', 'agenda-time');
    when.append(el('b', '', timeFmt.format(m.startsAt)), el('span', '', timeFmt.format(endOf(m))));
    const text = el('span', 'agenda-text');
    const meta = el('span', 'agenda-meta');
    if (m.repeats) {
      const rep = el('span', 'agenda-repeat');
      rep.title = m.repeats;
      rep.append(icon('refresh', 'xs'), el('span', '', m.repeats));
      meta.append(rep);
    }
    meta.append(el('span', '', peopleText(m)));
    text.append(el('strong', '', m.title), meta);
    row.append(when, el('span', 'agenda-bar'), text);
    li.append(row);
    const side = el('span', 'agenda-side');
    if (status.state === 'cancelled') side.append(el('span', 'rec-chip bad', 'Cancelled'));
    else if (m.response && m.response !== 'accepted') side.append(el('span', `rec-chip ${RESPONSE_CHIP[m.response]}`, RESPONSE_LABEL[m.response]));
    if (status.state === 'live' || status.state === 'soon') side.append(el('span', `live-pill ${status.state}`, status.label));
    if (joinableSoon(m)) side.append(joinButton(m));
    if (side.childElementCount) li.append(side);
    group.append(li);
  }
  return body;
}

/** Side-by-side columns for overlapping events; events that overlap nothing keep the full width. */
function layoutDay(items) {
  const sorted = [...items].sort((a, b) => a.start - b.start || b.end - a.end);
  let cluster = [];
  let clusterEnd = 0;
  let cols = [];
  const close = () => {
    for (const it of cluster) it.cols = cols.length;
    cluster = [];
    cols = [];
  };
  for (const it of sorted) {
    if (cluster.length && it.start >= clusterEnd) close();
    let c = cols.findIndex((end) => end <= it.start);
    if (c < 0) {
      c = cols.length;
      cols.push(0);
    }
    cols[c] = it.end;
    it.col = c;
    cluster.push(it);
    clusterEnd = Math.max(clusterEnd, it.end);
  }
  close();
  return sorted;
}

function renderWeek(list, busy) {
  const { from } = calRange();
  const wrap = el('div', 'week');
  const head = el('div', 'week-head');
  head.append(el('span', 'week-zone', new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' }).formatToParts(Date.now()).find((p) => p.type === 'timeZoneName')?.value ?? ''));
  const today = startOfDay(Date.now());
  for (let i = 0; i < 7; i++) {
    const d = addDays(from, i);
    const h = el('button', `week-day${d === today ? ' today' : ''}${d < today ? ' past' : ''}`);
    h.type = 'button';
    h.title = 'Show this day';
    h.onclick = () => {
      cal.anchor = d;
      setView('agenda');
    };
    h.append(el('small', '', weekdayFmt.format(d)), el('b', '', String(new Date(d).getDate())));
    head.append(h);
  }
  const scroll = el('div', 'week-scroll');
  const grid = el('div', 'week-grid');
  grid.style.height = `${24 * HOUR_PX}px`;
  const hours = el('div', 'week-hours');
  for (let h = 1; h < 24; h++) {
    const label = el('span', '', hourFmt.format(new Date(2026, 0, 1, h)));
    label.style.top = `${h * HOUR_PX}px`;
    hours.append(label);
  }
  grid.append(hours);
  const shown = list.filter((m) => !m.cancelled);
  for (let i = 0; i < 7; i++) {
    const dayStart = addDays(from, i);
    const dayEnd = addDays(from, i + 1);
    const col = el('div', `week-col${dayStart === today ? ' today' : ''}`);
    col.dataset.day = String(dayStart);
    const items = [
      ...busy.filter((b) => b.end > dayStart && b.start < dayEnd).map((b) => ({ start: Math.max(b.start, dayStart), end: Math.min(b.end, dayEnd), busy: true })),
      ...shown.filter((m) => endOf(m) > dayStart && m.startsAt < dayEnd).map((m) => ({ start: Math.max(m.startsAt, dayStart), end: Math.min(endOf(m), dayEnd), m })),
    ];
    for (const it of layoutDay(items)) {
      const top = ((it.start - dayStart) / HOUR) * HOUR_PX;
      const tall = ((it.end - it.start) / HOUR) * HOUR_PX;
      const block = it.busy ? el('div', 'week-busy') : meetingLinkEl(it.m, 'week-event');
      block.style.top = `${top}px`;
      block.style.height = `${Math.max(tall - 2, 20)}px`;
      block.style.left = `calc(${(it.col / it.cols) * 100}% + 2px)`;
      block.style.width = `calc(${100 / it.cols}% - 5px)`;
      if (it.busy) {
        block.title = 'Busy in your connected calendar';
        if (tall >= 20) block.append(el('span', '', 'Busy'));
      } else {
        // Short meetings get one line: "Standup, 2:30 PM".
        if (tall < 40) block.classList.add('short');
        if (it.m.repeats) block.classList.add('repeats');
        block.append(el('strong', '', it.m.title), el('span', '', tall < 40 ? timeFmt.format(it.m.startsAt) : range(it.m)));
        block.title = `${it.m.title}\n${range(it.m)}${it.m.repeats ? `\n${it.m.repeats}` : ''}`;
      }
      col.append(block);
    }
    if (dayStart === today) {
      const now = el('div', 'week-now');
      now.style.top = `${((Date.now() - dayStart) / HOUR) * HOUR_PX}px`;
      col.append(now);
    }
    // Hover shows the half hour a click would schedule.
    const ghost = el('div', 'week-ghost');
    ghost.hidden = true;
    col.append(ghost);
    const slotAt = (e) => {
      const rect = col.getBoundingClientRect();
      return Math.max(0, Math.min(47, Math.floor((e.clientY - rect.top) / (HOUR_PX / 2)))) * 30;
    };
    col.addEventListener('mousemove', (e) => {
      if (e.target !== col && e.target !== ghost) {
        ghost.hidden = true;
        return;
      }
      const minutes = slotAt(e);
      ghost.hidden = dayStart + (minutes + 30) * 60_000 < Date.now();
      ghost.style.top = `${(minutes / 60) * HOUR_PX}px`;
      ghost.textContent = `+ ${timeFmt.format(dayStart + minutes * 60_000)}`;
    });
    col.addEventListener('mouseleave', () => (ghost.hidden = true));
    col.addEventListener('click', (e) => {
      if (e.target !== col && e.target !== ghost) return;
      const at = dayStart + slotAt(e) * 60_000;
      if (at + 30 * 60_000 > Date.now()) void openSchedule({ startsAt: at });
    });
    grid.append(col);
  }
  scroll.append(grid);
  wrap.append(head, scroll);
  // Start at the earliest meeting this week, or around the working day.
  const first = shown.filter((m) => m.startsAt >= from).map((m) => new Date(m.startsAt).getHours());
  const startHour = Math.max(0, Math.min(8, ...first) - 1);
  requestAnimationFrame(() => {
    scroll.scrollTop = startHour * HOUR_PX - 10;
  });
  return wrap;
}

function renderMonth(list) {
  const { from } = calRange();
  const month = new Date(cal.anchor).getMonth();
  const wrap = el('div', 'month');
  for (let i = 0; i < 7; i++) wrap.append(el('span', 'month-dow', weekdayFmt.format(addDays(from, i))));
  const today = startOfDay(Date.now());
  const shown = list.filter((m) => !m.cancelled);
  for (let i = 0; i < 42; i++) {
    const day = addDays(from, i);
    const cell = el('div', `month-cell${new Date(day).getMonth() !== month ? ' other' : ''}${day === today ? ' today' : ''}${day < today ? ' past' : ''}`);
    const num = el('button', 'month-num', String(new Date(day).getDate()));
    num.type = 'button';
    num.title = 'Show this day';
    num.onclick = () => {
      cal.anchor = day;
      setView('agenda');
    };
    cell.append(num);
    const items = shown.filter((m) => startOfDay(m.startsAt) === day);
    const fit = items.length > 3 ? 2 : 3;
    for (const m of items.slice(0, fit)) {
      const chip = meetingLinkEl(m, 'month-chip');
      chip.append(el('span', 'month-dot'), el('span', 'month-time', timeFmt.format(m.startsAt)), el('span', 'month-title', m.title));
      chip.title = `${m.title}\n${range(m)}`;
      cell.append(chip);
    }
    if (items.length > fit) {
      const more = el('button', 'month-more', `${items.length - fit} more`);
      more.type = 'button';
      more.onclick = num.onclick;
      cell.append(more);
    }
    cell.title = day >= today ? 'Click to schedule on this day' : '';
    cell.addEventListener('click', (e) => {
      if (e.target !== cell || day < today) return;
      const d = new Date(day);
      d.setHours(10);
      void openSchedule({ startsAt: d.getTime() });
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
  const body = $('#cal-body');
  body.setAttribute('aria-busy', 'true');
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
  body.removeAttribute('aria-busy');
  body.textContent = '';
  body.dataset.view = cal.view;
  if (cal.view === 'week') body.append(renderWeek(list, busy));
  else if (cal.view === 'month') body.append(renderMonth(list));
  else body.append(renderAgenda(list.filter((m) => endOf(m) > Date.now() - HOUR || cal.anchor < startOfDay(Date.now()))));
  $('#cal-busy-note').hidden = !(cal.view === 'week' && busy.length);
  $('#cal-hint').textContent = cal.view === 'week' ? 'Click an empty time to schedule.' : cal.view === 'month' ? 'Click a day to schedule.' : '';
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

const sched = { editing: null, invitees: [], people: [], peopleLoaded: false, emailEnabled: false, availTimer: 0, suggestions: [], active: -1 };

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

function selectedLength() {
  return Number($('#sc-duration').value);
}

/** "Friday, December 25 · 4:00 – 4:30 PM · Africa/Accra" under the date and time. */
function renderWhenSummary() {
  const start = selectedStart();
  if (!Number.isFinite(start)) {
    $('#sc-zone').textContent = `Times are in ${localZone}.`;
    return;
  }
  $('#sc-zone').textContent = `${dayFmt.format(start)} · ${range({ startsAt: start, durationMin: selectedLength() })} · ${localZone.replace(/_/g, ' ')} time. Everyone sees it in their own.`;
}

function renderChips() {
  const box = $('#sc-chips');
  for (const chip of box.querySelectorAll('.chip')) chip.remove();
  for (const email of sched.invitees) {
    const person = sched.people.find((p) => p.email === email);
    const chip = el('span', `chip${person ? '' : ' guest'}`);
    chip.title = person ? `${person.name} <${email}>` : `${email} (guest)`;
    chip.append(avatar(person?.name ?? '', 'chip-avatar'), el('span', '', person ? person.name : email));
    const x = el('button', 'chip-x');
    x.type = 'button';
    x.setAttribute('aria-label', `Remove ${person?.name ?? email}`);
    x.append(icon('x', 'xs'));
    x.onclick = () => {
      sched.invitees = sched.invitees.filter((e) => e !== email);
      renderChips();
      queueAvailability();
      $('#sc-invite').focus();
    };
    chip.append(x);
    box.insertBefore(chip, $('#sc-invite'));
  }
  $('#sc-invite').placeholder = sched.invitees.length ? 'Add more' : 'Add teammates or guest emails';
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Takes what was typed: an email, or a teammate's name. */
function addInvitee(raw) {
  const text = raw.trim().replace(/[,;]$/, '');
  if (!text) return true;
  const person =
    sched.people.find((p) => p.email.toLowerCase() === text.toLowerCase()) ??
    sched.people.find((p) => p.name.toLowerCase() === text.toLowerCase());
  const email = (person?.email ?? text).toLowerCase();
  if (!EMAIL_RE.test(email)) {
    $('#sc-error').textContent = `"${text}" is not a teammate's name or an email address.`;
    return false;
  }
  if (email !== me()?.email && !sched.invitees.includes(email)) sched.invitees.push(email);
  $('#sc-error').textContent = '';
  renderChips();
  queueAvailability();
  return true;
}

/** The suggestion list under the people box: matching teammates, then "Invite <email>". */
function renderSuggestions() {
  const input = $('#sc-invite');
  const list = $('#sc-suggest');
  const q = input.value.trim().toLowerCase();
  const matches = sched.people
    .filter((p) => !sched.invitees.includes(p.email))
    .filter((p) => !q || p.name.toLowerCase().includes(q) || p.email.toLowerCase().includes(q))
    .slice(0, 6)
    .map((p) => ({ email: p.email, name: p.name }));
  if (q && EMAIL_RE.test(q) && !matches.some((p) => p.email === q) && !sched.invitees.includes(q)) matches.push({ email: q, name: '', guest: true });
  sched.suggestions = matches;
  if (sched.active >= matches.length) sched.active = matches.length - 1;
  list.textContent = '';
  matches.forEach((p, i) => {
    const li = el('li', `suggest-item${i === sched.active ? ' active' : ''}`);
    li.id = `sc-suggest-${i}`;
    li.setAttribute('role', 'option');
    li.setAttribute('aria-selected', String(i === sched.active));
    const text = el('span', 'person-text');
    text.append(el('strong', '', p.guest ? `Invite ${p.email}` : p.name), el('span', '', p.guest ? 'Outside guest, by email' : p.email));
    li.append(avatar(p.name, 'person-avatar'), text);
    // mousedown, so the input keeps focus.
    li.addEventListener('mousedown', (e) => {
      e.preventDefault();
      pickSuggestion(i);
    });
    list.append(li);
  });
  const open = document.activeElement === input && matches.length > 0;
  list.hidden = !open;
  input.setAttribute('aria-expanded', String(open));
  if (sched.active >= 0) input.setAttribute('aria-activedescendant', `sc-suggest-${sched.active}`);
  else input.removeAttribute('aria-activedescendant');
}

function pickSuggestion(i) {
  const p = sched.suggestions[i];
  if (!p) return;
  addInvitee(p.email);
  $('#sc-invite').value = '';
  sched.active = -1;
  renderSuggestions();
}

$('#sc-invite').addEventListener('keydown', (e) => {
  const input = e.currentTarget;
  const open = !$('#sc-suggest').hidden;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (!sched.suggestions.length) return;
    e.preventDefault();
    const n = sched.suggestions.length;
    sched.active = e.key === 'ArrowDown' ? (sched.active + 1) % n : (sched.active - 1 + n) % n;
    renderSuggestions();
  } else if (e.key === 'Enter' && open && sched.active >= 0) {
    e.preventDefault();
    pickSuggestion(sched.active);
  } else if (e.key === 'Escape' && open) {
    // Close the list, not the dialog.
    e.preventDefault();
    e.stopPropagation();
    $('#sc-suggest').hidden = true;
  } else if (['Enter', ',', ';'].includes(e.key) || (e.key === 'Tab' && input.value.trim())) {
    if (!input.value.trim()) {
      if (e.key === 'Enter') e.preventDefault();
      return;
    }
    e.preventDefault();
    // A partial name that matches one teammate picks them.
    const only = sched.suggestions.length === 1 ? sched.suggestions[0].email : null;
    if (addInvitee(EMAIL_RE.test(input.value.trim()) || !only ? input.value : only)) {
      input.value = '';
      sched.active = -1;
      renderSuggestions();
    }
  } else if (e.key === 'Backspace' && !input.value && sched.invitees.length) {
    sched.invitees.pop();
    renderChips();
    queueAvailability();
  }
});
$('#sc-invite').addEventListener('input', () => {
  sched.active = $('#sc-invite').value.trim() ? 0 : -1;
  $('#sc-error').textContent = '';
  renderSuggestions();
});
$('#sc-invite').addEventListener('focus', () => renderSuggestions());
$('#sc-invite').addEventListener('blur', () => {
  $('#sc-suggest').hidden = true;
  $('#sc-invite').setAttribute('aria-expanded', 'false');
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
    sched.peopleLoaded = true;
  } catch {
    /* typing emails still works */
  }
}

function queueAvailability() {
  clearTimeout(sched.availTimer);
  sched.availTimer = setTimeout(() => void renderAvailability(), 250);
}

/** One row per person: their busy times around the chosen time, and the chosen slot on top. */
async function renderAvailability() {
  const start = selectedStart();
  const box = $('#sc-avail');
  if (!Number.isFinite(start)) {
    box.hidden = true;
    return;
  }
  const dayStart = startOfDay(start);
  // 13 hours around the meeting: 7 AM to 8 PM for a daytime meeting.
  const span = 13;
  const fromHour = Math.max(0, Math.min(24 - span, Math.min(7, new Date(start).getHours() - 2)));
  const from = dayStart + fromHour * HOUR;
  const to = from + span * HOUR;
  const emails = [me()?.email, ...sched.invitees].filter(Boolean);
  let data;
  try {
    data = await api('GET', `/api/calendar/busy?from=${dayStart}&to=${addDays(dayStart, 1)}&emails=${encodeURIComponent(emails.join(','))}`);
  } catch {
    box.hidden = true;
    return;
  }
  if (selectedStart() !== start) return; // changed while loading
  const mineKnown = Array.isArray(data.busy[me()?.email]?.busy);
  // Nothing to compare: no one invited and no calendar of your own.
  if (!sched.invitees.length && !mineKnown) {
    box.hidden = true;
    return;
  }
  const end = start + selectedLength() * 60_000;
  const pct = (t) => ((t - from) / (to - from)) * 100;
  const rows = $('#sc-avail-rows');
  rows.textContent = '';
  rows.style.setProperty('--hours', String(span));
  const conflicts = [];
  const unknown = [];
  const scale = el('div', 'avail-row avail-scale');
  scale.append(el('span'));
  const ticks = el('div', 'avail-track');
  for (let h = fromHour + 1; h < fromHour + span; h += 2) {
    const t = el('span', 'avail-tick', hourFmt.format(new Date(2026, 0, 1, h)));
    t.style.left = `${((h - fromHour) / span) * 100}%`;
    ticks.append(t);
  }
  scale.append(ticks);
  rows.append(scale);
  for (const email of emails) {
    const info = data.busy[email];
    const isMe = email === me()?.email;
    const name = isMe ? 'You' : info?.name || email;
    const row = el('div', 'avail-row');
    const who = el('span', 'avail-name');
    who.append(avatar(isMe ? me()?.name ?? 'You' : info?.name ?? '', 'chip-avatar'), el('span', '', name));
    who.title = email;
    row.append(who);
    const track = el('div', 'avail-track');
    if (!info || info.busy === null) {
      track.classList.add('unknown');
      track.append(el('span', 'avail-unknown', info?.name ? 'No calendar connected' : 'Outside guest'));
      unknown.push(name);
    } else {
      for (const b of info.busy) {
        if (b.end <= from || b.start >= to) continue;
        // Editing a meeting should not flag the meeting itself as a clash.
        const self =
          sched.editing &&
          b.end - b.start === sched.editing.durationMin * 60_000 &&
          new Date(b.start).getHours() * 60 + new Date(b.start).getMinutes() ===
            new Date(sched.editing.startsAt).getHours() * 60 + new Date(sched.editing.startsAt).getMinutes() &&
          (!b.title || b.title === sched.editing.title);
        if (self) continue;
        const bar = el('div', 'avail-busy');
        bar.style.left = `${pct(Math.max(b.start, from))}%`;
        bar.style.width = `${pct(Math.min(b.end, to)) - pct(Math.max(b.start, from))}%`;
        bar.title = `${b.title || 'Busy'}, ${timeFmt.format(b.start)} – ${timeFmt.format(b.end)}`;
        track.append(bar);
        if (b.start < end && b.end > start) conflicts.push(name);
      }
    }
    if (start < to && end > from) {
      const slot = el('div', 'avail-slot');
      slot.style.left = `${Math.max(0, pct(start))}%`;
      slot.style.width = `${Math.max(0.8, pct(Math.min(end, to)) - Math.max(0, pct(start)))}%`;
      track.append(slot);
    }
    // Clicking a time moves the meeting there, to the quarter hour.
    track.addEventListener('click', (e) => {
      const rect = track.getBoundingClientRect();
      const at = from + ((e.clientX - rect.left) / rect.width) * (to - from);
      const minutes = Math.round((at - dayStart) / 60_000 / 15) * 15;
      $('#sc-time').value = toTimeInput(dayStart + Math.max(0, Math.min(1425, minutes)) * 60_000);
      onWhenChanged();
    });
    row.append(track);
    rows.append(row);
  }
  const busyNames = [...new Set(conflicts)];
  const note = $('#sc-avail-note');
  note.textContent = '';
  note.className = `sc-avail-note ${busyNames.length ? 'warn' : 'ok'}`;
  note.append(
    icon(busyNames.length ? 'alert' : 'check', 'sm'),
    el(
      'span',
      '',
      busyNames.length
        ? `${listFmt.format(busyNames.map((n, i) => (n === 'You' && i > 0 ? 'you' : n)))} ${busyNames.length === 1 && busyNames[0] !== 'You' ? 'is' : 'are'} busy then`
        : unknown.length === emails.length
          ? 'No shared calendars to check'
          : 'Everyone with a shared calendar is free',
    ),
  );
  box.hidden = false;
}

function onWhenChanged() {
  renderWhenSummary();
  renderRepeatSummary();
  queueAvailability();
}

$('#sc-date').addEventListener('change', () => {
  // A weekly meeting on one day follows the date to its weekday.
  const start = selectedStart();
  if (Number.isFinite(start) && chosenDays().length === 1) setDays([new Date(start).getDay()]);
  refreshRepeatLabels();
  onWhenChanged();
});
for (const id of ['#sc-time', '#sc-duration']) $(id).addEventListener('change', onWhenChanged);
$('#sc-time').addEventListener('input', renderWhenSummary);

// ---------- repeats ----------

/** Labels that name the chosen date: "Monthly on day 21". */
function refreshRepeatLabels() {
  const start = selectedStart();
  const date = Number.isFinite(start) ? new Date(start) : new Date();
  const monthly = $('#sc-repeat').querySelector('option[value="monthly"]');
  if (monthly) monthly.textContent = `Monthly on day ${date.getDate()}`;
}

/** Shows the repeat options that apply to the chosen kind of repeat. */
function syncRepeatUi() {
  const kind = $('#sc-repeat').value;
  $('#sc-repeat-more').hidden = !kind;
  $('#sc-days-line').hidden = !(['weekly', 'biweekly'].includes(kind) || /^custom-weekly-/.test(kind));
  const ends = $('#sc-ends').value;
  $('#sc-until-wrap').hidden = ends !== 'until';
  $('#sc-count-wrap').hidden = ends !== 'count';
  renderRepeatSummary();
}

function setDays(days) {
  for (const b of document.querySelectorAll('#sc-days [data-day]')) b.setAttribute('aria-pressed', String(days.includes(Number(b.dataset.day))));
}

function chosenDays() {
  return [...document.querySelectorAll('#sc-days [aria-pressed="true"]')].map((b) => Number(b.dataset.day));
}

/** The first date the rule actually lands on: a weekly Monday meeting set for a Sunday starts Monday. */
function firstOccurrence(rule, start) {
  if (!rule || rule.freq !== 'weekly' || !rule.byDay.length) return start;
  for (let i = 0; i < 7; i++) {
    const t = addDays(start, i);
    if (rule.byDay.includes(new Date(t).getDay())) return t;
  }
  return start;
}

/** The repeat in words, like the server's description: "Every week on Monday and Friday, 10 times". */
function describeRule(rule, start) {
  if (!rule) return '';
  const unit = { daily: ['day', 'days'], weekly: ['week', 'weeks'], monthly: ['month', 'months'] }[rule.freq];
  let text = rule.interval === 1 ? `Every ${unit[0]}` : `Every ${rule.interval} ${unit[1]}`;
  if (rule.freq === 'weekly') {
    const days = [...rule.byDay].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
    if (rule.interval === 1 && days.join() === '1,2,3,4,5') text = 'Every weekday';
    else text += ` on ${listFmt.format(days.map((d) => longWeekdayFmt.format(new Date(2026, 1, d + 1))))}`;
  } else if (rule.freq === 'monthly') {
    text += ` on day ${new Date(start).getDate()}`;
  }
  if (rule.until) text += `, until ${shortDateFmt.format(rule.until)}`;
  else if (rule.count) text += `, ${rule.count} ${rule.count === 1 ? 'time' : 'times'}`;
  return text;
}

function renderRepeatSummary() {
  const box = $('#sc-repeat-summary');
  const rule = readRecurrence();
  const start = selectedStart();
  if (!rule || !Number.isFinite(start)) {
    box.textContent = '';
    return;
  }
  const first = firstOccurrence(rule, start);
  box.textContent = `${describeRule(rule, start)}.${first !== start ? ` The first one is ${dayFmt.format(first)}.` : ''}`;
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
for (const id of ['#sc-until', '#sc-count']) $(id).addEventListener('input', renderRepeatSummary);
for (const b of document.querySelectorAll('#sc-days [data-day]')) {
  b.onclick = () => {
    const on = b.getAttribute('aria-pressed') !== 'true';
    // At least one day stays chosen.
    if (!on && chosenDays().length === 1) return;
    b.setAttribute('aria-pressed', String(on));
    renderRepeatSummary();
  };
}

/** The dialog's repeat choice as the API's rule, or null. */
function readRecurrence() {
  const kind = $('#sc-repeat').value;
  if (!kind) return null;
  const custom = /^custom-(daily|weekly|monthly)-(\d+)$/.exec(kind);
  const rule = custom
    ? { freq: custom[1], interval: Number(custom[2]), byDay: custom[1] === 'weekly' ? chosenDays() : [], until: null, count: null }
    : {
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
  refreshRepeatLabels();
  syncRepeatUi();
}

/** Opens the dialog to schedule (prefill.startsAt) or to edit a meeting (detail from the API). */
async function openSchedule(prefill = {}, editing = null) {
  if (!me()) return;
  sched.editing = editing;
  const dialog = $('#schedule-dialog');
  $('#schedule-title').textContent = editing ? (editing.recurrence ? 'Edit series' : 'Edit meeting') : 'New meeting';
  $('#sc-submit').textContent = editing ? 'Save' : 'Schedule';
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
  $('#sc-date').min = editing ? '' : toDateInput(Date.now());
  $('#sc-time').value = toTimeInput(start);
  const duration = String(editing?.durationMin ?? 30);
  if (![...$('#sc-duration').options].some((o) => o.value === duration)) $('#sc-duration').add(new Option(lengthLabel(Number(duration)), duration));
  $('#sc-duration').value = duration;
  $('#sc-desc').value = editing?.description ?? '';
  writeRecurrence(editing?.recurrence ?? null, start);
  sched.invitees = editing ? editing.inviteeList.map((i) => i.email) : [];
  $('#sc-invite').value = '';
  $('#sc-suggest').hidden = true;
  $('#sc-avail').hidden = true;
  renderWhenSummary();
  dialog.showModal();
  $('#sc-title').focus();
  await loadPeople();
  renderChips();
  $('#sc-notify').disabled = !sched.emailEnabled;
  $('#sc-notify').checked = sched.emailEnabled;
  $('#sc-notify').closest('.check').classList.toggle('off', !sched.emailEnabled);
  $('#sc-notify-label').textContent = sched.emailEnabled ? (editing ? 'Email the changes' : 'Email invitations') : 'Email is off on this server';
  $('#sc-notify').closest('.check').title = sched.emailEnabled ? '' : 'An admin can set up email in Settings > Server. Until then, share the link yourself.';
  queueAvailability();
}

for (const b of document.querySelectorAll('#schedule-dialog [data-close]')) b.onclick = () => $('#schedule-dialog').close();
// A click on the backdrop closes the dialog, unless something was typed.
$('#schedule-dialog').addEventListener('click', (e) => {
  if (e.target === e.currentTarget && !$('#sc-title').value.trim() && !sched.invitees.length) e.currentTarget.close();
});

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
    durationMin: selectedLength(),
    timeZone: localZone,
    invitees: sched.invitees,
    notify: $('#sc-notify').checked,
    recurrence: readRecurrence(),
  };
  const fail = (text, focus) => {
    $('#sc-error').textContent = text;
    (focus ?? $('#sc-error')).focus();
  };
  if (!body.title) return fail('Give the meeting a title.', $('#sc-title'));
  if (!Number.isFinite(startsAt)) return fail('Pick a date and a start time.', $('#sc-date'));
  if (body.recurrence?.until && body.recurrence.until < startsAt) return fail('The repeat must end after the first meeting.', $('#sc-until'));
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
      text: `${sched.editing ? 'Saved.' : 'Scheduled.'}${data.emailed ? ` Invitations sent to ${data.emailed} ${data.emailed === 1 ? 'person' : 'people'}.` : ''}${problems.length ? ` Some sends failed: ${problems.join('; ')}` : ''}`,
      state: problems.length ? 'bad' : 'ok',
    };
    // Already on this meeting's page (an edit): reload it; otherwise go there.
    if (location.pathname === `/meetings/${data.meeting.id}`) void loadMeeting(data.meeting.id);
    else navigate(`/meetings/${data.meeting.id}`);
  } catch (err) {
    fail(err.message);
  } finally {
    submit.disabled = false;
    submit.textContent = sched.editing ? 'Save' : 'Schedule';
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
/** A result from the dialog ("Scheduled. Invitations sent to 2 people."), shown once on the meeting page. */
let pendingFlash = null;

function flash(text, state = 'ok') {
  const note = $('#md-join-note');
  note.hidden = !text;
  note.textContent = text;
  note.dataset.state = state;
}

async function copyLink(button) {
  if (!current) return;
  const label = button.querySelector('span');
  try {
    await navigator.clipboard.writeText(current.link);
    if (label) {
      label.textContent = 'Copied';
      setTimeout(() => (label.textContent = 'Copy link'), 1500);
    } else {
      button.classList.add('done');
      setTimeout(() => button.classList.remove('done'), 1500);
    }
  } catch {
    flash(current.link, 'info');
  }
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
  const over = m.recurrence && currentStart === null;
  document.title = `${m.title} · Mirror`;
  $('#md-body').hidden = false;
  $('#md-body').classList.toggle('is-cancelled', m.cancelled);

  const tile = $('#md-date');
  tile.querySelector('small').textContent = monthShortFmt.format(shown.startsAt);
  tile.querySelector('b').textContent = String(new Date(shown.startsAt).getDate());
  const status = over ? { state: 'ended', label: 'Series ended' } : meetingStatus(shown);
  $('#md-status').textContent = status.label;
  $('#md-status').dataset.state = status.state;
  $('#md-title').textContent = m.title;
  $('#md-when').textContent = over
    ? 'No dates left in this series'
    : `${dayLabel(shown.startsAt)}${dayLabel(shown.startsAt) === dayFmt.format(shown.startsAt) ? '' : `, ${shortDateFmt.format(shown.startsAt)}`} · ${range(shown)} · ${lengthLabel(m.durationMin)}`;
  $('#md-repeats').hidden = !m.repeats;
  $('#md-repeats').querySelector('span').textContent = m.repeats;

  const live = status.state === 'live' || status.state === 'soon';
  $('#md-join').href = `/${m.code}`;
  $('#md-join').hidden = m.cancelled;
  $('#md-join').classList.toggle('btn-primary', !m.cancelled);
  $('#md-join-label').textContent = live ? 'Join now' : 'Join';
  $('#md-copy').hidden = m.cancelled;
  $('#md-edit').hidden = !m.canEdit || m.cancelled;
  $('#md-edit').textContent = m.recurrence ? 'Edit series' : 'Edit';
  $('#md-cancel').textContent = m.recurrence ? 'Cancel series' : 'Cancel meeting';
  $('#md-cancel').hidden = !m.canEdit || m.cancelled;
  if (pendingFlash) {
    flash(pendingFlash.text, pendingFlash.state);
    pendingFlash = null;
  } else {
    flash(m.cancelled ? `This ${m.recurrence ? 'series' : 'meeting'} was cancelled.` : '', 'bad');
  }

  $('#md-rsvp').hidden = !m.response || m.cancelled;
  for (const b of document.querySelectorAll('[data-rsvp]')) b.setAttribute('aria-pressed', String(b.dataset.rsvp === m.response));
  $('#md-desc-wrap').hidden = !m.description;
  $('#md-desc').textContent = m.description;

  const people = $('#md-people');
  people.textContent = '';
  const row = (name, email, chip) => {
    const li = el('li');
    const text = el('span', 'person-text');
    text.append(el('strong', '', name || email), el('span', '', name ? email : 'Outside guest'));
    li.append(avatar(name), text);
    if (chip) li.append(el('span', `rec-chip ${chip[1]}`, chip[0]));
    people.append(li);
  };
  row(m.organizerName, m.organizerEmail, ['Organizer', 'accent']);
  for (const i of m.inviteeList) row(i.name, i.email, [RESPONSE_LABEL[i.response], RESPONSE_CHIP[i.response]]);
  $('#md-people-title').textContent = `People · ${m.inviteeList.length + 1}`;
  const count = (r) => m.inviteeList.filter((i) => i.response === r).length;
  $('#md-people-summary').textContent = m.inviteeList.length
    ? [
        count('accepted') && `${count('accepted')} going`,
        count('tentative') && `${count('tentative')} maybe`,
        count('declined') && `${count('declined')} not going`,
        count('needs-action') && `${count('needs-action')} no reply`,
      ]
        .filter(Boolean)
        .join(' · ')
    : '';

  $('#md-link').textContent = m.link.replace(/^https?:\/\//, '');
  $('#md-guest-note').textContent = m.recurrence
    ? 'Anyone with the link can join from 15 minutes before each date.'
    : 'Anyone with the link can join from 15 minutes before the start.';
  $('#md-google').href = m.addToCalendar.google;
  $('#md-outlook').href = m.addToCalendar.outlook;
  $('#md-ics').href = `/api/meetings/${m.id}/ics`;
  // With nothing for the main column, the side cards spread across the page.
  $('.md-layout').classList.toggle('solo', $('#md-rsvp').hidden && $('#md-desc-wrap').hidden && (!m.recurrence || m.cancelled));
  void renderDates(m);
}

/** A repeating meeting's next dates, each with a Skip button for the organizer. */
async function renderDates(m) {
  const wrap = $('#md-dates-wrap');
  if (!m.recurrence || m.cancelled) {
    wrap.hidden = true;
    return;
  }
  let list = [];
  try {
    const from = Date.now() - HOUR;
    list = (await api('GET', `/api/meetings?from=${from}&to=${from + 400 * DAY}`)).meetings.filter((x) => x.id === m.id);
  } catch {
    /* the rest of the page still works */
  }
  if (current?.id !== m.id) return;
  const ul = $('#md-dates');
  ul.textContent = '';
  for (const o of list.slice(0, 6)) {
    const li = el('li', o.startsAt === currentStart ? 'current' : '');
    const a = el('a', 'md-date-link');
    a.href = `/meetings/${m.id}?at=${o.startsAt}`;
    a.dataset.link = '';
    a.append(el('b', '', dayLabel(o.startsAt) === dayFmt.format(o.startsAt) ? shortDayFmt.format(o.startsAt) : dayLabel(o.startsAt)), el('span', '', range(o)));
    if (o.startsAt === currentStart) a.append(el('span', 'rec-chip accent', 'Shown above'));
    li.append(a);
    if (m.canEdit) {
      const skip = el('button', 'btn btn-sm btn-ghost', 'Skip');
      skip.type = 'button';
      skip.title = 'Cancel just this date';
      skip.onclick = () => void skipDate(o.startsAt);
      li.append(skip);
    }
    ul.append(li);
  }
  if (list.length > 6) ul.append(el('li', 'md-dates-more', `and ${list.length - 6 >= 994 ? 'more' : `${list.length - 6} more`}`));
  const skipped = m.skipped.length;
  $('#md-skipped').hidden = !skipped;
  $('#md-skipped').textContent = skipped ? `${skipped} ${skipped === 1 ? 'date' : 'dates'} skipped.` : '';
  wrap.hidden = !list.length;
}

async function skipDate(start) {
  if (!current) return;
  const date = `${dayLabel(start)}${dayLabel(start) === dayFmt.format(start) ? '' : `, ${shortDateFmt.format(start)}`} at ${timeFmt.format(start)}`;
  if (!confirm(`Skip ${date}? The rest of the series stays.${current.inviteeList.length && sched.emailEnabled ? ' Invitees get the updated series by email.' : ''}`)) return;
  try {
    const data = await api('POST', `/api/meetings/${current.id}/skip`, { start });
    pendingFlash = { text: `Skipped ${date}.${data.emailed ? ` Emailed ${data.emailed} ${data.emailed === 1 ? 'person' : 'people'}.` : ''}`, state: 'ok' };
    // Show the next date rather than the skipped one.
    if (start === currentStart) history.replaceState(null, '', `/meetings/${current.id}`);
    void loadMeeting(current.id);
  } catch (err) {
    $('#md-error').textContent = err.message;
  }
}

$('#md-copy').onclick = () => void copyLink($('#md-copy'));
$('#md-link-copy').onclick = () => void copyLink($('#md-link-copy'));
$('#md-edit').onclick = () => current && void openSchedule({}, current);
$('#md-cancel').onclick = async () => {
  if (!current) return;
  const ask = current.inviteeList.length
    ? `Cancel "${current.title}"${current.recurrence ? ' and every date in the series' : ''}? ${sched.emailEnabled ? 'Invitees are emailed, and ' : ''}it is removed from connected calendars.`
    : `Cancel "${current.title}"${current.recurrence ? ' and every date in the series' : ''}?`;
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
    // Show the choice at once; the reload confirms it.
    for (const o of document.querySelectorAll('[data-rsvp]')) o.setAttribute('aria-pressed', String(o === b));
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
    list = (await api('GET', `/api/meetings?from=${Date.now() - 3 * HOUR}&to=${Date.now() + 7 * DAY}`)).meetings;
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
    const status = meetingStatus(m);
    const li = el('li', `is-${status.state}`);
    const a = meetingLinkEl(m, 'upcoming-row');
    const when = el('span', 'upcoming-when');
    const today = startOfDay(m.startsAt) === startOfDay(Date.now());
    when.append(el('b', '', today ? timeFmt.format(m.startsAt) : shortDayFmt.format(m.startsAt)));
    when.append(el('small', '', today ? 'Today' : timeFmt.format(m.startsAt)));
    const text = el('span', 'upcoming-text');
    const meta = el('span', 'agenda-meta');
    if (m.repeats) {
      const rep = el('span', 'agenda-repeat');
      rep.title = m.repeats;
      rep.append(icon('refresh', 'xs'), el('span', '', m.repeats));
      meta.append(rep);
    }
    meta.append(el('span', '', peopleText(m)));
    text.append(el('strong', '', m.title), meta);
    a.append(when, text);
    li.append(a);
    if (status.state === 'live' || status.state === 'soon') li.append(el('span', `live-pill ${status.state}`, status.label));
    if (joinableSoon(m)) li.append(joinButton(m));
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
  $('#em-transport').value = e?.transport ?? 'smtp';
  showEmailTransport();
  $('#em-api-url').value = e?.apiUrl ?? '';
  $('#em-api-key').value = '';
  $('#em-api-key').placeholder = e?.hasApiKey ? '•••••••• saved' : '';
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
    ? `Sending from ${e.from} through ${e.transport === 'api' ? e.apiUrl : e.host}${r ? `; reading replies at ${r.address}` : ''}`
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

// One of the two halves at a time: an SMTP server, or a mailer's API.
function showEmailTransport() {
  const api = $('#em-transport').value === 'api';
  $('#em-smtp').hidden = api;
  $('#em-api').hidden = !api;
}
$('#em-transport').addEventListener('change', showEmailTransport);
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
  const transport = $('#em-transport').value;
  const email = { transport, from: $('#em-from').value.trim() };
  if (transport === 'api') {
    email.apiUrl = $('#em-api-url').value.trim();
    // Left empty, the saved key is kept.
    if ($('#em-api-key').value) email.apiKey = $('#em-api-key').value;
  } else {
    email.host = $('#em-host').value.trim();
    email.security = $('#em-security').value;
    email.port = Number($('#em-port').value || ($('#em-security').value === 'tls' ? 465 : 587));
    email.username = $('#em-user').value.trim();
    if ($('#em-pass').value) email.password = $('#em-pass').value;
  }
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
