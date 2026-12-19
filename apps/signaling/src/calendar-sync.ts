// SPDX-License-Identifier: Apache-2.0
// Google Calendar and Microsoft (Outlook) calendar sync.
//
// A person connects their own calendar with OAuth. From then on, every Mirror meeting they
// organize or are invited to is written into that calendar (and updated or removed with it),
// and their busy times there can be read when someone schedules with them. An admin registers
// one OAuth app per provider in Settings > Server; tokens are kept in a file readable only by
// the server user. Nothing is sent to invitees by Google or Microsoft: events are added to each
// connected person's own calendar, without attendees.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { meetingEnd, meetingLink, rrule, zonedParts, type Meeting } from './meetings.ts';
import type { CalendarAppSetting } from './settings.ts';

export type Provider = 'google' | 'microsoft';

const GRAPH_DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** A Mirror repeat as a Microsoft Graph patternedRecurrence, or null for a one-off meeting. */
function graphRecurrence(m: Meeting, local: (ms: number) => string) {
  const r = m.recurrence;
  if (!r) return null;
  const startDate = local(m.startsAt).slice(0, 10);
  return {
    pattern: {
      type: r.freq === 'monthly' ? 'absoluteMonthly' : r.freq,
      interval: r.interval,
      ...(r.freq === 'weekly' ? { daysOfWeek: r.byDay.map((d) => GRAPH_DAYS[d]), firstDayOfWeek: 'monday' } : {}),
      ...(r.freq === 'monthly' ? { dayOfMonth: zonedParts(m.startsAt, m.timeZone).day } : {}),
    },
    range:
      r.until !== null
        ? { type: 'endDate', startDate, endDate: local(r.until).slice(0, 10), recurrenceTimeZone: m.timeZone }
        : r.count !== null
          ? { type: 'numbered', startDate, numberOfOccurrences: r.count, recurrenceTimeZone: m.timeZone }
          : { type: 'noEnd', startDate, recurrenceTimeZone: m.timeZone },
  };
}
export const PROVIDERS: Provider[] = ['google', 'microsoft'];

interface Link {
  userId: string;
  provider: Provider;
  accountEmail: string;
  refreshToken: string;
  accessToken: string;
  expiresAt: number;
}

interface PushedEvent {
  meetingId: string;
  userId: string;
  provider: Provider;
  eventId: string;
}

interface SyncFile {
  version: 1;
  links: Link[];
  events: PushedEvent[];
}

export interface Busy {
  start: number;
  end: number;
}

/**
 * Provider endpoints. CALENDAR_TEST_BASE points them all at a local stand-in, for tests only:
 * real OAuth needs registered apps and real accounts.
 */
function endpoints(provider: Provider) {
  const test = process.env.CALENDAR_TEST_BASE;
  if (provider === 'google') {
    const g = test ? `${test}/google` : null;
    return {
      authorize: g ? `${g}/authorize` : 'https://accounts.google.com/o/oauth2/v2/auth',
      token: g ? `${g}/token` : 'https://oauth2.googleapis.com/token',
      api: g ? `${g}/calendar/v3` : 'https://www.googleapis.com/calendar/v3',
      scope: 'openid email https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.freebusy',
    };
  }
  const m = test ? `${test}/microsoft` : null;
  return {
    authorize: m ? `${m}/authorize` : 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    token: m ? `${m}/token` : 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    api: m ? `${m}/v1.0` : 'https://graph.microsoft.com/v1.0',
    scope: 'openid email offline_access User.Read Calendars.ReadWrite',
  };
}

export class CalendarSyncError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

async function request(url: string, init: RequestInit, what: string): Promise<Response> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  if (!res.ok && res.status !== 404 && res.status !== 410) {
    const body = (await res.text().catch(() => '')).slice(0, 300).replace(/\s+/g, ' ');
    throw new Error(`${what} returned ${res.status}${body ? `: ${body}` : ''}`);
  }
  return res;
}

export class CalendarSync {
  private file: string;
  private secret: string;
  private apps: () => { google: CalendarAppSetting | null; microsoft: CalendarAppSetting | null };
  private data: SyncFile = { version: 1, links: [], events: [] };
  private writing: Promise<void> = Promise.resolve();

  constructor(
    file: string,
    secret: string,
    apps: () => { google: CalendarAppSetting | null; microsoft: CalendarAppSetting | null },
  ) {
    this.file = file;
    this.secret = secret;
    this.apps = apps;
  }

  async load(): Promise<void> {
    try {
      const saved = JSON.parse(await readFile(this.file, 'utf8')) as Partial<SyncFile>;
      this.data = { version: 1, links: saved.links ?? [], events: saved.events ?? [] };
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

  /** Which providers this server can connect, and which this user has connected. */
  status(userId: string) {
    const apps = this.apps();
    return Object.fromEntries(
      PROVIDERS.map((p) => {
        const link = this.data.links.find((l) => l.userId === userId && l.provider === p);
        return [p, { available: Boolean(apps[p]), connected: Boolean(link), email: link?.accountEmail ?? null }];
      }),
    ) as Record<Provider, { available: boolean; connected: boolean; email: string | null }>;
  }

  connectedUsers(): Set<string> {
    return new Set(this.data.links.map((l) => l.userId));
  }

  // ---------- connecting ----------

  private sign(payload: string): string {
    return createHmac('sha256', this.secret).update(`calendar.${payload}`).digest('base64url');
  }

  /** The provider's consent page. The state ties the callback to this user, for 10 minutes. */
  authorizeUrl(provider: Provider, userId: string, redirectUri: string): string {
    const app = this.apps()[provider];
    if (!app) throw new CalendarSyncError('An admin has not set up this calendar provider yet.', 409);
    const payload = Buffer.from(JSON.stringify({ u: userId, p: provider, e: Date.now() + 10 * 60_000, n: randomBytes(8).toString('hex') })).toString('base64url');
    const url = new URL(endpoints(provider).authorize);
    url.searchParams.set('client_id', app.clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', endpoints(provider).scope);
    url.searchParams.set('state', `${payload}.${this.sign(payload)}`);
    if (provider === 'google') {
      url.searchParams.set('access_type', 'offline');
      url.searchParams.set('prompt', 'consent');
    } else {
      url.searchParams.set('response_mode', 'query');
    }
    return url.toString();
  }

  /** Finishes the OAuth flow. Returns the user it was for. */
  async complete(provider: Provider, code: string, state: string, redirectUri: string): Promise<string> {
    const [payload, sig] = state.split('.');
    const expected = payload ? Buffer.from(this.sign(payload)) : Buffer.alloc(0);
    const given = Buffer.from(sig ?? '');
    if (!payload || given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new CalendarSyncError('This sign-in link is not valid. Try connecting again.', 400);
    }
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { u: string; p: string; e: number };
    if (claims.p !== provider || claims.e < Date.now()) throw new CalendarSyncError('The sign-in took too long. Try connecting again.', 400);
    const app = this.apps()[provider];
    if (!app) throw new CalendarSyncError('This calendar provider is not set up.', 409);
    const res = await request(
      endpoints(provider).token,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: app.clientId,
          client_secret: app.clientSecret,
          code,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
          ...(provider === 'microsoft' ? { scope: endpoints(provider).scope } : {}),
        }),
      },
      `${provider} sign-in`,
    );
    const tokens = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number; id_token?: string };
    if (!tokens.access_token || !tokens.refresh_token) {
      throw new CalendarSyncError(`${provider === 'google' ? 'Google' : 'Microsoft'} did not grant offline access. Try connecting again.`, 400);
    }
    let accountEmail = '';
    if (tokens.id_token) {
      try {
        const body = JSON.parse(Buffer.from(tokens.id_token.split('.')[1] ?? '', 'base64url').toString('utf8')) as {
          email?: string;
          preferred_username?: string;
        };
        accountEmail = body.email ?? body.preferred_username ?? '';
      } catch {
        /* no email shown */
      }
    }
    this.data.links = this.data.links.filter((l) => !(l.userId === claims.u && l.provider === provider));
    this.data.links.push({
      userId: claims.u,
      provider,
      accountEmail,
      refreshToken: tokens.refresh_token,
      accessToken: tokens.access_token,
      expiresAt: Date.now() + (tokens.expires_in ?? 3600) * 1000,
    });
    await this.save();
    return claims.u;
  }

  async disconnect(userId: string, provider: Provider): Promise<void> {
    this.data.links = this.data.links.filter((l) => !(l.userId === userId && l.provider === provider));
    this.data.events = this.data.events.filter((e) => !(e.userId === userId && e.provider === provider));
    await this.save();
  }

  /** Forgets everything about a removed account. */
  async forgetUser(userId: string): Promise<void> {
    this.data.links = this.data.links.filter((l) => l.userId !== userId);
    this.data.events = this.data.events.filter((e) => e.userId !== userId);
    await this.save();
  }

  private async token(link: Link): Promise<string> {
    if (link.expiresAt - Date.now() > 60_000) return link.accessToken;
    const app = this.apps()[link.provider];
    if (!app) throw new Error(`${link.provider} is no longer set up on this server`);
    const res = await request(
      endpoints(link.provider).token,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: app.clientId,
          client_secret: app.clientSecret,
          refresh_token: link.refreshToken,
          grant_type: 'refresh_token',
          ...(link.provider === 'microsoft' ? { scope: endpoints(link.provider).scope } : {}),
        }),
      },
      `${link.provider} token refresh`,
    );
    const tokens = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
    if (!tokens.access_token) throw new Error(`${link.provider} token refresh gave no token`);
    link.accessToken = tokens.access_token;
    if (tokens.refresh_token) link.refreshToken = tokens.refresh_token; // Microsoft rotates them
    link.expiresAt = Date.now() + (tokens.expires_in ?? 3600) * 1000;
    await this.save();
    return link.accessToken;
  }

  // ---------- writing meetings into calendars ----------

  private eventBody(provider: Provider, m: Meeting, baseUrl: string) {
    const link = meetingLink(m, baseUrl);
    const details = [m.description, `Join: ${link}`].filter(Boolean).join('\n\n');
    const rule = rrule(m);
    // Wall-clock time in the meeting's zone, e.g. 2027-01-04T10:00:00: a repeat follows local time.
    const local = (ms: number) => {
      const z = zonedParts(ms, m.timeZone);
      const p = (n: number) => String(n).padStart(2, '0');
      return `${z.year}-${p(z.month + 1)}-${p(z.day)}T${p(z.hour)}:${p(z.minute)}:00`;
    };
    if (provider === 'google') {
      const exdate = m.exdates.length
        ? [`EXDATE;TZID=${m.timeZone}:${m.exdates.map((t) => local(t).replace(/[-:]/g, '')).join(',')}`]
        : [];
      return {
        summary: m.title,
        description: details,
        location: link,
        start: { dateTime: local(m.startsAt), timeZone: m.timeZone },
        end: { dateTime: local(meetingEnd(m)), timeZone: m.timeZone },
        // An empty list turns a repeating event back into a single one.
        recurrence: rule ? [`RRULE:${rule}`, ...exdate] : [],
        source: { title: 'Mirror', url: link },
      };
    }
    return {
      subject: m.title,
      body: { contentType: 'text', content: details },
      start: { dateTime: local(m.startsAt), timeZone: m.timeZone },
      end: { dateTime: local(meetingEnd(m)), timeZone: m.timeZone },
      location: { displayName: link },
      recurrence: graphRecurrence(m, local),
    };
  }

  /** Graph has no EXDATE: a skipped date is removed by deleting that instance of the series. */
  private async removeGraphInstances(base: string, eventId: string, m: Meeting, headers: Record<string, string>) {
    for (const start of m.exdates) {
      const url = new URL(`${base}/${encodeURIComponent(eventId)}/instances`);
      url.searchParams.set('startDateTime', new Date(start - 60_000).toISOString());
      url.searchParams.set('endDateTime', new Date(start + m.durationMin * 60_000 + 60_000).toISOString());
      const res = await request(url.toString(), { headers }, 'microsoft calendar');
      const body = (await res.json()) as { value?: { id: string }[] };
      for (const instance of body.value ?? []) {
        await request(`${base}/${encodeURIComponent(instance.id)}`, { method: 'DELETE', headers }, 'microsoft calendar');
      }
    }
  }

  /**
   * Brings every connected calendar in line with this meeting: people involved get the event
   * created or updated, people no longer involved (or a cancelled meeting) get it removed.
   */
  async syncMeeting(m: Meeting, involvedUserIds: Set<string>, baseUrl: string): Promise<string[]> {
    const errors: string[] = [];
    const relevant = this.data.links.filter((l) => involvedUserIds.has(l.userId) || this.data.events.some((e) => e.meetingId === m.id && e.userId === l.userId && e.provider === l.provider));
    for (const link of relevant) {
      const pushed = this.data.events.find((e) => e.meetingId === m.id && e.userId === link.userId && e.provider === link.provider);
      const keep = !m.cancelled && involvedUserIds.has(link.userId);
      try {
        const token = await this.token(link);
        const api = endpoints(link.provider).api;
        const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
        const base = link.provider === 'google' ? `${api}/calendars/primary/events` : `${api}/me/events`;
        if (!keep) {
          if (pushed) {
            await request(`${base}/${encodeURIComponent(pushed.eventId)}`, { method: 'DELETE', headers }, `${link.provider} calendar`);
            this.data.events = this.data.events.filter((e) => e !== pushed);
          }
          continue;
        }
        const body = JSON.stringify(this.eventBody(link.provider, m, baseUrl));
        if (pushed) {
          const res = await request(`${base}/${encodeURIComponent(pushed.eventId)}`, { method: 'PATCH', headers, body }, `${link.provider} calendar`);
          if (res.status !== 404 && res.status !== 410) {
            if (link.provider === 'microsoft') await this.removeGraphInstances(base, pushed.eventId, m, headers);
            continue;
          }
          // The person deleted it in their calendar; put it back.
          this.data.events = this.data.events.filter((e) => e !== pushed);
        }
        const res = await request(base, { method: 'POST', headers, body }, `${link.provider} calendar`);
        const created = (await res.json()) as { id?: string };
        if (created.id) {
          this.data.events.push({ meetingId: m.id, userId: link.userId, provider: link.provider, eventId: created.id });
          if (link.provider === 'microsoft') await this.removeGraphInstances(base, created.id, m, headers);
        }
      } catch (err) {
        errors.push(`${link.provider} for ${link.accountEmail || link.userId}: ${(err as Error).message}`);
      }
    }
    await this.save();
    return errors;
  }

  // ---------- reading busy times ----------

  /** Busy times in a user's connected calendars, merged. Unknown (nothing connected) is null. */
  async busy(userId: string, from: number, to: number): Promise<Busy[] | null> {
    const links = this.data.links.filter((l) => l.userId === userId);
    if (!links.length) return null;
    const out: Busy[] = [];
    for (const link of links) {
      try {
        const token = await this.token(link);
        const api = endpoints(link.provider).api;
        if (link.provider === 'google') {
          const res = await request(
            `${api}/freeBusy`,
            {
              method: 'POST',
              headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
              body: JSON.stringify({ timeMin: new Date(from).toISOString(), timeMax: new Date(to).toISOString(), items: [{ id: 'primary' }] }),
            },
            'Google free/busy',
          );
          const body = (await res.json()) as { calendars?: Record<string, { busy?: { start: string; end: string }[] }> };
          for (const b of body.calendars?.primary?.busy ?? []) out.push({ start: Date.parse(b.start), end: Date.parse(b.end) });
        } else {
          const url = new URL(`${api}/me/calendarView`);
          url.searchParams.set('startDateTime', new Date(from).toISOString());
          url.searchParams.set('endDateTime', new Date(to).toISOString());
          url.searchParams.set('$select', 'start,end,showAs');
          url.searchParams.set('$top', '200');
          const res = await request(url.toString(), { headers: { authorization: `Bearer ${token}`, prefer: 'outlook.timezone="UTC"' } }, 'Outlook calendar');
          const body = (await res.json()) as { value?: { start: { dateTime: string }; end: { dateTime: string }; showAs?: string }[] };
          for (const e of body.value ?? []) {
            if (e.showAs === 'free') continue;
            out.push({ start: Date.parse(`${e.start.dateTime}Z`), end: Date.parse(`${e.end.dateTime}Z`) });
          }
        }
      } catch (err) {
        console.warn(`[calendar] busy times for ${link.accountEmail || userId}: ${(err as Error).message}`);
      }
    }
    // Mirror's own meetings are in the calendar too once synced; merge overlapping blocks.
    out.sort((a, b) => a.start - b.start);
    const merged: Busy[] = [];
    for (const b of out) {
      const last = merged[merged.length - 1];
      if (last && b.start <= last.end) last.end = Math.max(last.end, b.end);
      else merged.push({ ...b });
    }
    return merged;
  }
}
