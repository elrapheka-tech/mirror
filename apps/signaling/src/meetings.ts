// SPDX-License-Identifier: Apache-2.0
// Scheduled meetings: who, when, and the fixed link, plus iCalendar output for downloads,
// subscription feeds, and email invitations.
//
// Meetings live in one JSON file next to the accounts. Each has a meeting code (its room) that
// never changes, so the link in a calendar keeps working through edits. Guests may join a
// scheduled meeting from shortly before it starts, without waiting for a member to open it.
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { PublicUser } from './accounts.ts';

export type Response = 'needs-action' | 'accepted' | 'declined' | 'tentative';

export interface Invitee {
  email: string;
  /** Set when the address belongs to a Mirror account. */
  userId: string | null;
  name: string;
  response: Response;
}

export interface Meeting {
  id: string;
  /** The room, abc-defg-hij; the link is https://host/<code>. */
  code: string;
  title: string;
  description: string;
  startsAt: number;
  durationMin: number;
  /** The organizer's IANA time zone, for display in emails. */
  timeZone: string;
  organizerId: string;
  organizerEmail: string;
  organizerName: string;
  invitees: Invitee[];
  createdAt: number;
  updatedAt: number;
  /** iCalendar SEQUENCE: bumped on every change, so calendars apply updates in order. */
  sequence: number;
  cancelled: boolean;
  /** Null for a one-off meeting. */
  recurrence: Recurrence | null;
  /** Start times (ms) of occurrences that were skipped. */
  exdates: number[];
}

/**
 * A repeat rule, expanded in the meeting's time zone, so a 10:00 meeting stays at 10:00 local
 * time across daylight-saving changes. Mirrors a subset of iCalendar RRULE.
 */
export interface Recurrence {
  freq: 'daily' | 'weekly' | 'monthly';
  /** Every n days, weeks, or months. */
  interval: number;
  /** Weekly only: weekdays, 0 = Sunday ... 6 = Saturday. */
  byDay: number[];
  /** Last day an occurrence may start (ms, end of that day), or null. */
  until: number | null;
  /** Number of occurrences, or null. Never both until and count. */
  count: number | null;
}

/** One occurrence of a meeting: the series and when this instance starts. */
export interface Occurrence {
  meeting: Meeting;
  start: number;
  end: number;
}

export interface MeetingInput {
  title?: unknown;
  description?: unknown;
  startsAt?: unknown;
  durationMin?: unknown;
  timeZone?: unknown;
  invitees?: unknown;
  recurrence?: unknown;
}

export class MeetingError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/** Guests may join from this long before the start ... */
export const EARLY_JOIN_MS = 15 * 60 * 1000;
/** ... until this long after the scheduled end. */
const LATE_JOIN_MS = 30 * 60 * 1000;
const MAX_INVITEES = 200;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function newCode(): string {
  const letters = 'abcdefghijkmnopqrstuvwxyz';
  const bytes = randomBytes(10);
  const pick = (from: number, to: number) => Array.from(bytes.subarray(from, to), (b) => letters[b % letters.length]).join('');
  return `${pick(0, 3)}-${pick(3, 7)}-${pick(7, 10)}`;
}

export function meetingEnd(m: Meeting): number {
  return m.startsAt + m.durationMin * 60_000;
}

// ---------- time zones and repeats ----------

const MAX_OCCURRENCES = 1000;

const zoneFormats = new Map<string, Intl.DateTimeFormat>();

/** UTC offset (ms) of a time zone at an instant. */
function zoneOffset(t: number, timeZone: string): number {
  let format = zoneFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    zoneFormats.set(timeZone, format);
  }
  const parts = format.formatToParts(t);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  return asUtc - Math.floor(t / 1000) * 1000;
}

/** Wall-clock parts of an instant in a time zone. */
export function zonedParts(t: number, timeZone: string) {
  const local = new Date(t + zoneOffset(t, timeZone));
  return {
    year: local.getUTCFullYear(),
    month: local.getUTCMonth(),
    day: local.getUTCDate(),
    hour: local.getUTCHours(),
    minute: local.getUTCMinutes(),
    weekday: local.getUTCDay(),
  };
}

/** The instant a wall-clock time happens in a time zone (DST gaps resolve forward). */
export function zonedTime(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number {
  const guess = Date.UTC(year, month, day, hour, minute);
  let t = guess - zoneOffset(guess, timeZone);
  const corrected = guess - zoneOffset(t, timeZone);
  if (corrected !== t) t = corrected;
  return t;
}

/** Whether a time zone changes its offset during the year. */
export function hasDaylightSaving(timeZone: string, year = new Date().getUTCFullYear()): boolean {
  return zoneOffset(Date.UTC(year, 0, 1), timeZone) !== zoneOffset(Date.UTC(year, 6, 1), timeZone);
}

/**
 * Start times of a meeting's occurrences that begin before `to` and end after `from`,
 * skipped dates left out. A one-off meeting has exactly one.
 */
export function occurrenceStarts(m: Meeting, from: number, to: number): number[] {
  const dur = m.durationMin * 60_000;
  if (!m.recurrence) return m.startsAt < to && m.startsAt + dur > from ? [m.startsAt] : [];
  const r = m.recurrence;
  const z = zonedParts(m.startsAt, m.timeZone);
  const skipped = new Set(m.exdates);
  const out: number[] = [];
  let made = 0;
  const take = (y: number, mo: number, d: number): boolean => {
    const start = zonedTime(y, mo, d, z.hour, z.minute, m.timeZone);
    if (start < m.startsAt) return true;
    if (r.until !== null && start > r.until) return false;
    if (r.count !== null && made >= r.count) return false;
    made++;
    if (start >= to) return false;
    if (start + dur > from && !skipped.has(start)) out.push(start);
    return out.length < MAX_OCCURRENCES;
  };
  const base = Date.UTC(z.year, z.month, z.day);
  if (r.freq === 'daily') {
    for (let i = 0; ; i += r.interval) {
      const d = new Date(base + i * 86_400_000);
      if (!take(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())) break;
    }
  } else if (r.freq === 'weekly') {
    // Weeks start on Monday (WKST=MO); each chosen weekday in every n-th week.
    const days = [...r.byDay].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
    const monday = base - ((z.weekday + 6) % 7) * 86_400_000;
    outer: for (let w = 0; ; w += r.interval) {
      for (const wd of days) {
        const d = new Date(monday + (w * 7 + ((wd + 6) % 7)) * 86_400_000);
        if (d.getTime() < base) continue;
        if (!take(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())) break outer;
      }
    }
  } else {
    for (let i = 0; ; i += r.interval) {
      const y = z.year + Math.floor((z.month + i) / 12);
      const mo = (z.month + i) % 12;
      // Months without that date (the 31st in April) are skipped, as RRULE does.
      if (new Date(Date.UTC(y, mo, z.day)).getUTCMonth() !== mo) {
        if (i > 12 * 50) break;
        continue;
      }
      if (!take(y, mo, z.day)) break;
    }
  }
  return out;
}

/** The last moment the series has an occurrence, or Infinity if it never ends. */
export function seriesEnd(m: Meeting): number {
  if (!m.recurrence) return meetingEnd(m);
  if (m.recurrence.until === null && m.recurrence.count === null) return Infinity;
  const starts = occurrenceStarts({ ...m, exdates: [] }, m.startsAt, Number.MAX_SAFE_INTEGER);
  return (starts[starts.length - 1] ?? m.startsAt) + m.durationMin * 60_000;
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** "Every week on Monday and Wednesday, until 31 March 2027" */
export function describeRecurrence(m: Meeting): string {
  const r = m.recurrence;
  if (!r) return '';
  const unit = { daily: 'day', weekly: 'week', monthly: 'month' }[r.freq];
  let text = r.interval === 1 ? `Every ${unit}` : `Every ${r.interval} ${unit}s`;
  if (r.freq === 'weekly') {
    const days = [...r.byDay].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
    if (days.join() === '1,2,3,4,5' && r.interval === 1) text = 'Every weekday';
    else {
      const names = days.map((d) => WEEKDAYS[d]);
      text += ` on ${names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0]}`;
    }
  } else if (r.freq === 'monthly') {
    text += ` on day ${zonedParts(m.startsAt, m.timeZone).day}`;
  }
  if (r.until !== null) {
    text += `, until ${new Intl.DateTimeFormat('en-GB', { timeZone: m.timeZone, day: 'numeric', month: 'long', year: 'numeric' }).format(r.until)}`;
  } else if (r.count !== null) {
    text += `, ${r.count} times`;
  }
  return text;
}

function cleanRecurrence(raw: unknown, startsAt: number, timeZone: string): Recurrence | null {
  if (raw === null || raw === undefined || raw === false) return null;
  if (typeof raw !== 'object') throw new MeetingError('Repeat must be a rule or null.');
  const r = raw as Record<string, unknown>;
  const freq = String(r.freq);
  if (!['daily', 'weekly', 'monthly'].includes(freq)) throw new MeetingError('Repeat daily, weekly, or monthly.');
  const interval = Math.round(Number(r.interval ?? 1));
  if (!(interval >= 1 && interval <= 99)) throw new MeetingError('Repeat every 1 to 99 days, weeks, or months.');
  let byDay: number[] = [];
  if (freq === 'weekly') {
    byDay = [...new Set((Array.isArray(r.byDay) ? r.byDay : []).map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))];
    // No days chosen means the start's own weekday.
    if (!byDay.length) byDay = [zonedParts(startsAt, timeZone).weekday];
  }
  let until: number | null = null;
  let count: number | null = null;
  if (r.until !== undefined && r.until !== null && r.until !== '') {
    until = Number(r.until);
    if (!Number.isFinite(until) || until < startsAt) throw new MeetingError('The repeat must end after the first meeting.');
  } else if (r.count !== undefined && r.count !== null && r.count !== '') {
    count = Math.round(Number(r.count));
    if (!(count >= 1 && count <= MAX_OCCURRENCES)) throw new MeetingError(`Repeat 1 to ${MAX_OCCURRENCES} times.`);
  }
  return { freq: freq as Recurrence['freq'], interval, byDay, until, count };
}

/** Whether the user organizes or is invited to the meeting. */
export function involves(m: Meeting, user: PublicUser): boolean {
  return m.organizerId === user.id || m.invitees.some((i) => i.userId === user.id || i.email === user.email);
}

interface MeetingsFile {
  version: 1;
  meetings: Meeting[];
}

export class MeetingStore {
  private file: string;
  private data: MeetingsFile = { version: 1, meetings: [] };
  private writing: Promise<void> = Promise.resolve();

  constructor(file: string) {
    this.file = file;
  }

  async load(): Promise<void> {
    try {
      const saved = JSON.parse(await readFile(this.file, 'utf8')) as Partial<MeetingsFile>;
      // Meetings saved before repeats existed have neither field.
      this.data = { version: 1, meetings: (saved.meetings ?? []).map((m) => ({ ...m, recurrence: m.recurrence ?? null, exdates: m.exdates ?? [] })) };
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

  get(id: string): Meeting | undefined {
    return this.data.meetings.find((m) => m.id === id);
  }

  /** Meetings (whole series) the user organizes or is invited to with any occurrence in [from, to). */
  forUser(user: PublicUser, from: number, to: number): Meeting[] {
    return this.data.meetings
      .filter((m) => involves(m, user) && m.startsAt < to && seriesEnd(m) > from && occurrenceStarts(m, from, to).length > 0)
      .sort((a, b) => a.startsAt - b.startsAt);
  }

  /** Every occurrence in [from, to) of the user's meetings, in time order. */
  occurrencesForUser(user: PublicUser, from: number, to: number): Occurrence[] {
    const out: Occurrence[] = [];
    for (const m of this.data.meetings) {
      if (!involves(m, user) || m.startsAt >= to || seriesEnd(m) <= from) continue;
      for (const start of occurrenceStarts(m, from, to)) out.push({ meeting: m, start, end: start + m.durationMin * 60_000 });
    }
    return out.sort((a, b) => a.start - b.start);
  }

  /** Whether guests may join this room now because a meeting (or an occurrence) is on. */
  scheduledNow(code: string, now = Date.now()): boolean {
    return this.data.meetings.some(
      (m) =>
        !m.cancelled &&
        m.code === code &&
        occurrenceStarts(m, now - LATE_JOIN_MS, now + EARLY_JOIN_MS + 1).length > 0,
    );
  }

  private clean(input: MeetingInput, existing: Meeting | null, resolveUser: (email: string) => PublicUser | null) {
    const title = String(input.title ?? existing?.title ?? '').trim().replace(/\s+/g, ' ').slice(0, 200);
    if (!title) throw new MeetingError('Give the meeting a title.');
    const description = String(input.description ?? existing?.description ?? '').trim().slice(0, 5000);
    const startsAt = input.startsAt === undefined ? existing?.startsAt : Number(input.startsAt);
    if (!startsAt || !Number.isFinite(startsAt)) throw new MeetingError('Choose when the meeting starts.');
    const durationMin = Math.round(Number(input.durationMin ?? existing?.durationMin ?? 30));
    if (!(durationMin >= 5 && durationMin <= 24 * 60)) throw new MeetingError('A meeting lasts between 5 minutes and 24 hours.');
    const timeZone = String(input.timeZone ?? existing?.timeZone ?? 'UTC');
    try {
      new Intl.DateTimeFormat('en', { timeZone });
    } catch {
      throw new MeetingError('Unknown time zone.');
    }
    let invitees = existing?.invitees ?? [];
    if (input.invitees !== undefined) {
      if (!Array.isArray(input.invitees)) throw new MeetingError('Invitees must be a list of email addresses.');
      const seen = new Set<string>();
      const next: Invitee[] = [];
      for (const raw of input.invitees) {
        const email = String(typeof raw === 'object' && raw ? (raw as { email?: unknown }).email : raw)
          .trim()
          .toLowerCase();
        if (!email || seen.has(email)) continue;
        if (!EMAIL.test(email)) throw new MeetingError(`"${email}" is not an email address.`);
        seen.add(email);
        const user = resolveUser(email);
        const before = existing?.invitees.find((i) => i.email === email);
        next.push({
          email,
          userId: user?.id ?? null,
          name: user?.name ?? before?.name ?? '',
          // A changed time asks everyone again; anything else keeps their answer.
          response: before && existing?.startsAt === startsAt ? before.response : 'needs-action',
        });
      }
      if (next.length > MAX_INVITEES) throw new MeetingError(`Invite at most ${MAX_INVITEES} people.`);
      invitees = next;
    }
    const recurrence =
      input.recurrence !== undefined ? cleanRecurrence(input.recurrence, startsAt, timeZone) : (existing?.recurrence ?? null);
    let firstStart = startsAt;
    if (recurrence) {
      // The series starts on its first real date: a Sunday start for a Mon/Wed/Fri meeting moves
      // to Monday, as calendars disagree about a start that is not on the rule.
      const probe = { startsAt, durationMin, timeZone, recurrence, exdates: [] } as unknown as Meeting;
      const first = occurrenceStarts(probe, startsAt, Number.MAX_SAFE_INTEGER)[0];
      if (first === undefined) throw new MeetingError('That repeat has no dates.');
      firstStart = first;
    }
    return { title, description, startsAt: firstStart, durationMin, timeZone, invitees, recurrence };
  }

  async create(organizer: PublicUser, input: MeetingInput, resolveUser: (email: string) => PublicUser | null): Promise<Meeting> {
    const fields = this.clean(input, null, resolveUser);
    let code = newCode();
    while (this.data.meetings.some((m) => m.code === code)) code = newCode();
    const now = Date.now();
    const meeting: Meeting = {
      id: randomUUID(),
      code,
      ...fields,
      // The organizer is not an invitee of their own meeting.
      invitees: fields.invitees.filter((i) => i.email !== organizer.email),
      organizerId: organizer.id,
      organizerEmail: organizer.email,
      organizerName: organizer.name,
      createdAt: now,
      updatedAt: now,
      sequence: 0,
      cancelled: false,
      exdates: [],
    };
    this.data.meetings.push(meeting);
    await this.save();
    return meeting;
  }

  /** Applies a change; returns the meeting before and after, so callers can tell who was added or dropped. */
  async update(
    id: string,
    input: MeetingInput,
    resolveUser: (email: string) => PublicUser | null,
  ): Promise<{ before: Meeting; after: Meeting }> {
    const meeting = this.get(id);
    if (!meeting) throw new MeetingError('No such meeting.', 404);
    if (meeting.cancelled) throw new MeetingError('This meeting was cancelled.', 409);
    const before = structuredClone(meeting);
    const fields = this.clean(input, meeting, resolveUser);
    Object.assign(meeting, fields, {
      invitees: fields.invitees.filter((i) => i.email !== meeting.organizerEmail),
      updatedAt: Date.now(),
      sequence: meeting.sequence + 1,
    });
    await this.save();
    return { before, after: structuredClone(meeting) };
  }

  /** Skips one occurrence of a repeating meeting. */
  async skip(id: string, start: number): Promise<{ before: Meeting; after: Meeting }> {
    const meeting = this.get(id);
    if (!meeting) throw new MeetingError('No such meeting.', 404);
    if (!meeting.recurrence) throw new MeetingError('Only a repeating meeting has dates to skip; cancel this one instead.', 409);
    if (!occurrenceStarts(meeting, start, start + 1).includes(start)) throw new MeetingError('There is no meeting at that time.', 404);
    const before = structuredClone(meeting);
    meeting.exdates.push(start);
    meeting.sequence++;
    meeting.updatedAt = Date.now();
    await this.save();
    return { before, after: structuredClone(meeting) };
  }

  async cancel(id: string): Promise<Meeting> {
    const meeting = this.get(id);
    if (!meeting) throw new MeetingError('No such meeting.', 404);
    if (!meeting.cancelled) {
      meeting.cancelled = true;
      meeting.sequence++;
      meeting.updatedAt = Date.now();
      await this.save();
    }
    return structuredClone(meeting);
  }

  async respond(id: string, user: PublicUser, response: Response): Promise<Meeting> {
    const meeting = this.get(id);
    if (!meeting) throw new MeetingError('No such meeting.', 404);
    const invitee = meeting.invitees.find((i) => i.userId === user.id || i.email === user.email);
    if (!invitee) throw new MeetingError('You are not invited to this meeting.', 403);
    invitee.response = response;
    invitee.userId = user.id;
    invitee.name = user.name;
    meeting.updatedAt = Date.now();
    await this.save();
    return structuredClone(meeting);
  }

  /**
   * Records an answer that came by email (a signed link, or a calendar app's reply). Returns
   * null when the address is not invited.
   */
  async respondByEmail(id: string, email: string, response: Response): Promise<Meeting | null> {
    const meeting = this.get(id);
    const invitee = meeting?.invitees.find((i) => i.email === email.toLowerCase());
    if (!meeting || !invitee || meeting.cancelled) return null;
    if (invitee.response !== response) {
      invitee.response = response;
      meeting.updatedAt = Date.now();
      await this.save();
    }
    return structuredClone(meeting);
  }

  /** Links invitations sent to an address before its account existed. */
  async linkAccount(user: PublicUser): Promise<void> {
    let changed = false;
    for (const m of this.data.meetings) {
      for (const i of m.invitees) {
        if (i.email === user.email && i.userId !== user.id) {
          i.userId = user.id;
          i.name = user.name;
          changed = true;
        }
      }
    }
    if (changed) await this.save();
  }
}

// ---------- iCalendar (RFC 5545) ----------

function icsDate(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function icsText(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

/** Folds a content line at 75 octets, as calendars require, without splitting a character. */
function fold(line: string): string {
  const out: string[] = [];
  let current = '';
  let size = 0;
  for (const ch of line) {
    const bytes = Buffer.byteLength(ch);
    if (size + bytes > (out.length ? 74 : 75)) {
      out.push(current);
      current = '';
      size = 0;
    }
    current += ch;
    size += bytes;
  }
  out.push(current);
  return out.join('\r\n ');
}

function cn(name: string): string {
  return name ? `;CN="${name.replace(/"/g, "'")}"` : '';
}

const PARTSTAT: Record<Response, string> = {
  'needs-action': 'NEEDS-ACTION',
  accepted: 'ACCEPTED',
  declined: 'DECLINED',
  tentative: 'TENTATIVE',
};

export interface IcsOptions {
  /** PUBLISH for downloads and feeds, REQUEST to invite, CANCEL to call off. */
  method: 'PUBLISH' | 'REQUEST' | 'CANCEL';
  baseUrl: string;
  /** Host name for UIDs, so they are stable and unique per server. */
  host: string;
  calendarName?: string;
  /**
   * The address calendar apps send accept and decline replies to. A mailbox Mirror reads, when
   * one is set up; otherwise the organizer's own address.
   */
  replyTo?: string;
}

const RRULE_DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

/** Local time in a zone as an iCalendar DATE-TIME without Z, for DTSTART;TZID=... */
function icsLocal(ms: number, timeZone: string): string {
  const z = zonedParts(ms, timeZone);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${z.year}${p(z.month + 1)}${p(z.day)}T${p(z.hour)}${p(z.minute)}00`;
}

/** The RRULE value, e.g. FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,WE;UNTIL=20270331T225959Z */
export function rrule(m: Meeting): string | null {
  const r = m.recurrence;
  if (!r) return null;
  const parts = [`FREQ=${r.freq.toUpperCase()}`, `INTERVAL=${r.interval}`];
  if (r.freq === 'weekly') parts.push(`WKST=MO`, `BYDAY=${r.byDay.map((d) => RRULE_DAYS[d]).join(',')}`);
  if (r.until !== null) parts.push(`UNTIL=${icsDate(r.until)}`);
  else if (r.count !== null) parts.push(`COUNT=${r.count}`);
  return parts.join(';');
}

export function meetingLink(m: Meeting, baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/${m.code}`;
}

function vevent(m: Meeting, o: IcsOptions): string[] {
  const link = meetingLink(m, o.baseUrl);
  const description = [m.description, `Join: ${link}`].filter(Boolean).join('\n\n');
  const lines = [
    'BEGIN:VEVENT',
    `UID:${m.id}@${o.host}`,
    `DTSTAMP:${icsDate(m.updatedAt)}`,
    // A repeating meeting is anchored in its time zone so it keeps its local time across
    // daylight saving; IANA zone names are understood by Google, Apple, and Outlook calendars.
    ...(m.recurrence
      ? [
          `DTSTART;TZID=${m.timeZone}:${icsLocal(m.startsAt, m.timeZone)}`,
          `DTEND;TZID=${m.timeZone}:${icsLocal(meetingEnd(m), m.timeZone)}`,
          `RRULE:${rrule(m)}`,
          ...(m.exdates.length ? [`EXDATE;TZID=${m.timeZone}:${m.exdates.map((t) => icsLocal(t, m.timeZone)).join(',')}`] : []),
        ]
      : [`DTSTART:${icsDate(m.startsAt)}`, `DTEND:${icsDate(meetingEnd(m))}`]),
    `SEQUENCE:${m.sequence}`,
    `SUMMARY:${icsText(m.title)}`,
    `DESCRIPTION:${icsText(description)}`,
    `LOCATION:${icsText(link)}`,
    `URL:${link}`,
    `STATUS:${m.cancelled || o.method === 'CANCEL' ? 'CANCELLED' : 'CONFIRMED'}`,
    `ORGANIZER${cn(m.organizerName)}:mailto:${o.replyTo ?? m.organizerEmail}`,
  ];
  for (const i of m.invitees) {
    lines.push(
      `ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=${PARTSTAT[i.response]};RSVP=TRUE${cn(i.name)}:mailto:${i.email}`,
    );
  }
  if (!m.cancelled && o.method !== 'CANCEL') {
    lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${icsText(m.title)}`, 'TRIGGER:-PT10M', 'END:VALARM');
  }
  lines.push('END:VEVENT');
  return lines;
}

export function toIcs(meetings: Meeting[], o: IcsOptions): string {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Mirror//Meetings//EN', 'CALSCALE:GREGORIAN', `METHOD:${o.method}`];
  if (o.calendarName) lines.push(`X-WR-CALNAME:${icsText(o.calendarName)}`, 'REFRESH-INTERVAL;VALUE=DURATION:PT15M', 'X-PUBLISHED-TTL:PT15M');
  for (const m of meetings) lines.push(...vevent(m, o));
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}

/** One-click links that open a prefilled event in Google Calendar or Outlook on the web. */
export function addToCalendarLinks(m: Meeting, baseUrl: string): { google: string; outlook: string } {
  const link = meetingLink(m, baseUrl);
  const details = [m.description, `Join: ${link}`].filter(Boolean).join('\n\n');
  const google = new URL('https://calendar.google.com/calendar/render');
  google.searchParams.set('action', 'TEMPLATE');
  google.searchParams.set('text', m.title);
  google.searchParams.set('dates', `${icsDate(m.startsAt)}/${icsDate(meetingEnd(m))}`);
  google.searchParams.set('details', details);
  google.searchParams.set('location', link);
  const rule = rrule(m);
  if (rule) {
    google.searchParams.set('recur', `RRULE:${rule}`);
    google.searchParams.set('ctz', m.timeZone);
  }
  const outlook = new URL('https://outlook.office.com/calendar/0/deeplink/compose');
  outlook.searchParams.set('path', '/calendar/action/compose');
  outlook.searchParams.set('rru', 'addevent');
  outlook.searchParams.set('subject', m.title);
  outlook.searchParams.set('startdt', new Date(m.startsAt).toISOString());
  outlook.searchParams.set('enddt', new Date(meetingEnd(m)).toISOString());
  outlook.searchParams.set('body', details);
  outlook.searchParams.set('location', link);
  return { google: google.toString(), outlook: outlook.toString() };
}
