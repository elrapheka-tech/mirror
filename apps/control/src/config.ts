// SPDX-License-Identifier: Apache-2.0
import path from 'node:path';

import { cleanMailerUrl } from '@mirror/signaling/mail-api';

export interface ControlConfig {
  host: string;
  port: number;
  publicDir: string;
  /**
   * The room app's assets, which the control plane serves too when it has none of its own at
   * that path: one stylesheet, one theme script, one icon sprite and one font for both, rather
   * than a copy here that drifts from the app everyone else sees.
   */
  sharedDir: string;
  /** Where org records are kept. Written readable by the server user only. */
  orgsFile: string;
  /** Signs session cookies and verification links. */
  secretFile: string;
  secret: string;
  /** This control plane's own address, e.g. https://app.example.com. Empty: taken per request. */
  publicUrl: string;
  /** Guards /admin/*. When null, admin endpoints only answer requests from localhost. */
  adminApiKey: string | null;

  /** Instances live at <slug>.<baseDomain>. Needs a wildcard A record at the host. */
  baseDomain: string;
  /** The image every instance runs. Build it from this repo's Dockerfile. */
  image: string;
  /** Prefix for container, volume, and Traefik router names. */
  namePrefix: string;
  /** Docker network Traefik reads, so it can route to an instance. Coolify's is `coolify`. */
  proxyNetwork: string;
  /** Traefik entrypoint for HTTPS. */
  traefikEntrypoint: string;
  /**
   * The ACME resolver that issues each instance's certificate. Empty (`none`) leaves the label
   * off, for a Traefik already holding a wildcard certificate for the base domain.
   */
  traefikCertResolver: string;
  /** Extra labels on every instance, as `key=value`. For Coolify tagging, basic auth, etc. */
  extraLabels: string[];

  /** The address browsers send media UDP to: this host's public IP. Traefik does not carry it. */
  announcedIp: string;
  /** Media UDP ports are handed out in blocks from this range. */
  mediaPortMin: number;
  mediaPortMax: number;
  /** Media workers per instance, which is also the size of its UDP port block. */
  workersPerOrg: number;

  /** Shared TURN relay for every instance: one host can only bind 3478 once. */
  turn: { secret: string; urls: string[] } | null;

  /** Memory and CPU caps per instance, as Docker accepts them. Empty: uncapped. */
  memoryLimit: string;
  cpuLimit: string;
  /** How long to wait for a new instance to answer /healthz before calling it failed. */
  provisionTimeoutMs: number;
  /** Instances an account may own. */
  orgsPerOwner: number;

  /** Where per-day usage per org is kept. */
  usageFile: string;
  /** How often each active instance is asked for its current load. 0 turns metering off. */
  meterIntervalSec: number;
  /** How often an instance's recordings volume is measured, which costs a short container run. */
  storageIntervalSec: number;
  /**
   * What an org gets each calendar month before it is suspended, unless its record overrides
   * these. 0 means no limit.
   */
  planLimits: UsageLimits;
  /** Share of a limit at which the owner is warned, once per month. */
  quotaWarnPercent: number;
  /** Off: usage is still measured and shown, but nothing is suspended for it. */
  quotaEnforce: boolean;
  /** Sign-ups allowed from one address per hour. */
  signupsPerHour: number;

  /** Verification and welcome email. Without one, links are logged for an operator instead. */
  mail: MailDelivery | null;
  /**
   * Whether each instance is given the mailer too, so its admin need not set one up. Only the
   * API mailer travels: an instance reads no SMTP settings from its environment.
   */
  shareMailWithInstances: boolean;
}

/** How the control plane's own two messages leave. */
export type MailDelivery =
  | {
      transport: 'api';
      /** The mailer's address, e.g. https://mailer.example.com. */
      url: string;
      /** That mail server's API key. */
      key: string;
      from: string;
    }
  | {
      transport: 'smtp';
      host: string;
      port: number;
      security: 'tls' | 'starttls' | 'none';
      username: string;
      password: string;
      from: string;
    };

/** What an org may use in a calendar month. 0 means no limit. */
export interface UsageLimits {
  participantMinutes: number;
  storageGb: number;
}

const repoRoot = path.resolve(import.meta.dirname, '../../..');

function num(env: NodeJS.ProcessEnv, key: string, def: number): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return def;
  const v = Number(raw);
  if (!Number.isFinite(v)) throw new Error(`${key} must be a number, got "${raw}"`);
  return v;
}

function bool(env: NodeJS.ProcessEnv, key: string, def: boolean): boolean {
  const raw = env[key];
  if (raw === undefined || raw === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
}

function str(env: NodeJS.ProcessEnv, key: string, def: string): string {
  const raw = env[key];
  return raw === undefined || raw === '' ? def : raw;
}

function list(env: NodeJS.ProcessEnv, key: string): string[] {
  return str(env, key, '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

/**
 * The mailer, API first: it is the one that works from a host whose outgoing SMTP ports are
 * closed. With neither, the control plane writes its links to the log instead.
 */
function chooseMailer(
  env: NodeJS.ProcessEnv,
  security: 'tls' | 'starttls' | 'none',
): MailDelivery | null {
  const from = str(env, 'CONTROL_SMTP_FROM', 'Mirror <noreply@localhost>');
  const apiRaw = str(env, 'CONTROL_SMTP_API_URL', '');
  const key = str(env, 'CONTROL_SMTP_API_KEY', '');
  if (apiRaw || key) {
    // Half of a mailer is a typo, not a choice, and silently logging links instead would hide it.
    if (!apiRaw || !key) {
      throw new Error('CONTROL_SMTP_API_URL and CONTROL_SMTP_API_KEY must both be set');
    }
    const url = cleanMailerUrl(apiRaw);
    if (!url)
      throw new Error(
        'CONTROL_SMTP_API_URL must be a full URL, such as https://mailer.example.com',
      );
    return { transport: 'api', url, key, from };
  }
  if (!env.CONTROL_SMTP_HOST) return null;
  return {
    transport: 'smtp',
    host: env.CONTROL_SMTP_HOST,
    port: num(env, 'CONTROL_SMTP_PORT', security === 'tls' ? 465 : 587),
    security,
    username: str(env, 'CONTROL_SMTP_USERNAME', ''),
    password: str(env, 'CONTROL_SMTP_PASSWORD', ''),
    from,
  };
}

export function loadControlConfig(env: NodeJS.ProcessEnv = process.env): ControlConfig {
  const baseDomain = str(env, 'CONTROL_BASE_DOMAIN', '')
    .replace(/^\.+|\.+$/g, '')
    .toLowerCase();
  const mediaPortMin = num(env, 'CONTROL_MEDIA_PORT_MIN', 41000);
  const mediaPortMax = num(env, 'CONTROL_MEDIA_PORT_MAX', 45000);
  if (mediaPortMax <= mediaPortMin)
    throw new Error('CONTROL_MEDIA_PORT_MAX must be above CONTROL_MEDIA_PORT_MIN');
  const certResolver = str(env, 'CONTROL_TRAEFIK_CERT_RESOLVER', 'letsencrypt')
    .trim()
    .toLowerCase();
  const security = str(env, 'CONTROL_SMTP_SECURITY', 'starttls');
  if (security !== 'tls' && security !== 'starttls' && security !== 'none') {
    throw new Error('CONTROL_SMTP_SECURITY must be tls, starttls, or none');
  }
  return {
    host: str(env, 'CONTROL_HOST', '0.0.0.0'),
    port: num(env, 'CONTROL_PORT', 7890),
    publicDir: path.resolve(repoRoot, str(env, 'CONTROL_PUBLIC_DIR', 'apps/control/public')),
    sharedDir: path.resolve(repoRoot, str(env, 'WEB_PUBLIC_DIR', 'apps/web/public')),
    orgsFile: path.resolve(repoRoot, str(env, 'CONTROL_ORGS_FILE', 'data/orgs.json')),
    secretFile: path.resolve(repoRoot, str(env, 'CONTROL_SECRET_FILE', 'data/control.key')),
    secret: str(env, 'CONTROL_SECRET', ''),
    publicUrl: str(env, 'CONTROL_PUBLIC_URL', '').replace(/\/+$/, ''),
    adminApiKey: env.CONTROL_ADMIN_API_KEY ? env.CONTROL_ADMIN_API_KEY : null,

    baseDomain,
    image: str(env, 'CONTROL_IMAGE', 'mirror:latest'),
    namePrefix: str(env, 'CONTROL_NAME_PREFIX', 'mirror-org'),
    proxyNetwork: str(env, 'CONTROL_PROXY_NETWORK', 'coolify'),
    traefikEntrypoint: str(env, 'CONTROL_TRAEFIK_ENTRYPOINT', 'https'),
    traefikCertResolver: certResolver === 'none' ? '' : certResolver,
    extraLabels: list(env, 'CONTROL_EXTRA_LABELS'),

    announcedIp: str(env, 'CONTROL_ANNOUNCED_IP', ''),
    mediaPortMin,
    mediaPortMax,
    workersPerOrg: Math.max(1, num(env, 'CONTROL_WORKERS_PER_ORG', 2)),

    turn: env.CONTROL_TURN_SECRET
      ? {
          secret: env.CONTROL_TURN_SECRET,
          urls: list(env, 'CONTROL_TURN_URLS'),
        }
      : null,

    memoryLimit: str(env, 'CONTROL_MEMORY_LIMIT', '2g'),
    cpuLimit: str(env, 'CONTROL_CPU_LIMIT', ''),
    provisionTimeoutMs: num(env, 'CONTROL_PROVISION_TIMEOUT_SEC', 180) * 1000,
    orgsPerOwner: Math.max(1, num(env, 'CONTROL_ORGS_PER_OWNER', 1)),

    usageFile: path.resolve(repoRoot, str(env, 'CONTROL_USAGE_FILE', 'data/usage.json')),
    meterIntervalSec: Math.max(0, num(env, 'CONTROL_METER_INTERVAL_SEC', 60)),
    storageIntervalSec: Math.max(60, num(env, 'CONTROL_STORAGE_INTERVAL_SEC', 3600)),
    planLimits: {
      participantMinutes: Math.max(0, num(env, 'CONTROL_PLAN_PARTICIPANT_MINUTES', 10_000)),
      storageGb: Math.max(0, num(env, 'CONTROL_PLAN_STORAGE_GB', 10)),
    },
    quotaWarnPercent: Math.min(100, Math.max(1, num(env, 'CONTROL_QUOTA_WARN_PERCENT', 80))),
    quotaEnforce: bool(env, 'CONTROL_QUOTA_ENFORCE', true),
    signupsPerHour: Math.max(1, num(env, 'CONTROL_SIGNUPS_PER_HOUR', 5)),

    mail: chooseMailer(env, security),
    shareMailWithInstances: bool(env, 'CONTROL_SMTP_SHARE_WITH_INSTANCES', true),
  };
}
