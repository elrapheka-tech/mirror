// SPDX-License-Identifier: Apache-2.0
// The Docker driver: everything the control plane does to a host's containers.
//
// Calls go through the `docker` CLI with an argument list, never a shell string, so a slug or an
// environment value can never be read as a command. DOCKER_HOST in the environment points these
// at a remote daemon, which is how more than one host is served from one control plane.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Long enough for an image pull on a cold host; a plain inspect answers in milliseconds. */
const TIMEOUT_MS = 10 * 60 * 1000;
const MAX_OUTPUT = 4 * 1024 * 1024;

export class DockerError extends Error {
  readonly stderr: string;
  constructor(args: string[], stderr: string) {
    super(
      `docker ${args[0] ?? ''} failed: ${stderr.trim().split('\n').slice(-3).join('; ') || 'no output'}`,
    );
    this.stderr = stderr;
  }
}

async function docker(args: string[], input?: string): Promise<string> {
  try {
    const child = run('docker', args, { timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT });
    if (input !== undefined) {
      child.child.stdin?.end(input);
    }
    const { stdout } = await child;
    return stdout;
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    throw new DockerError(args, e.stderr ?? e.message ?? '');
  }
}

/** Whether a daemon is reachable at all, checked once at start so misconfiguration is loud. */
export async function available(): Promise<boolean> {
  try {
    await docker(['version', '--format', '{{.Server.Version}}']);
    return true;
  } catch {
    return false;
  }
}

export async function networkExists(name: string): Promise<boolean> {
  try {
    const out = await docker([
      'network',
      'ls',
      '--filter',
      `name=^${name}$`,
      '--format',
      '{{.Name}}',
    ]);
    return out.split('\n').some((line) => line.trim() === name);
  } catch {
    return false;
  }
}

export async function imageExists(name: string): Promise<boolean> {
  try {
    await docker(['image', 'inspect', name, '--format', '{{.Id}}']);
    return true;
  } catch {
    return false;
  }
}

export async function volumeExists(name: string): Promise<boolean> {
  try {
    await docker(['volume', 'inspect', name, '--format', '{{.Name}}']);
    return true;
  } catch {
    return false;
  }
}

export async function createVolume(name: string): Promise<void> {
  await docker(['volume', 'create', name]);
}

export async function removeVolume(name: string): Promise<void> {
  await docker(['volume', 'rm', '--force', name]).catch(() => undefined);
}

export interface ContainerSpec {
  name: string;
  image: string;
  env: Record<string, string>;
  labels: Record<string, string>;
  /** `host:container/proto`, e.g. `41000-41001:41000-41001/udp`. */
  publish: string[];
  /** `volume:/path/in/container`. */
  volumes: string[];
  network: string;
  memory: string;
  cpus: string;
}

export async function createContainer(spec: ContainerSpec): Promise<void> {
  const args = ['run', '--detach', '--name', spec.name, '--restart', 'unless-stopped', '--init'];
  for (const [key, value] of Object.entries(spec.env)) args.push('--env', `${key}=${value}`);
  for (const [key, value] of Object.entries(spec.labels)) args.push('--label', `${key}=${value}`);
  for (const p of spec.publish) args.push('--publish', p);
  for (const v of spec.volumes) args.push('--volume', v);
  if (spec.network) args.push('--network', spec.network);
  if (spec.memory) args.push('--memory', spec.memory);
  if (spec.cpus) args.push('--cpus', spec.cpus);
  args.push(spec.image);
  await docker(args);
}

export type ContainerState =
  'running' | 'exited' | 'created' | 'restarting' | 'paused' | 'dead' | 'missing';

export async function containerState(name: string): Promise<ContainerState> {
  try {
    const out = await docker(['inspect', name, '--format', '{{.State.Status}}']);
    return out.trim() as ContainerState;
  } catch {
    return 'missing';
  }
}

/** The container's own healthcheck verdict: `healthy`, `starting`, `unhealthy`, or `none`. */
export async function containerHealth(name: string): Promise<string> {
  try {
    const out = await docker([
      'inspect',
      name,
      '--format',
      '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}',
    ]);
    return out.trim();
  } catch {
    return 'missing';
  }
}

export async function startContainer(name: string): Promise<void> {
  await docker(['start', name]);
}

export async function stopContainer(name: string): Promise<void> {
  await docker(['stop', '--time', '20', name]).catch(() => undefined);
}

export async function removeContainer(name: string): Promise<void> {
  await docker(['rm', '--force', '--volumes=false', name]).catch(() => undefined);
}

/** The tail of a container's log, for showing an operator why an instance would not start. */
export async function logs(name: string, lines = 50): Promise<string> {
  try {
    return await docker(['logs', '--tail', String(lines), name]);
  } catch (err) {
    return err instanceof DockerError ? err.stderr : '';
  }
}

/**
 * How much a volume holds, in bytes. This runs a short container, so it is called rarely: Docker
 * has no cheap way to size one volume (`system df -v` walks every volume on the host).
 */
export async function volumeSizeBytes(volume: string, image: string): Promise<number> {
  const out = await docker([
    'run',
    '--rm',
    '--user',
    '0:0',
    '--network',
    'none',
    '--volume',
    `${volume}:/measure:ro`,
    '--entrypoint',
    'sh',
    image,
    '-c',
    'du -sb /measure 2>/dev/null | cut -f1',
  ]);
  const bytes = Number(out.trim());
  if (!Number.isFinite(bytes)) throw new Error(`could not measure ${volume}: got "${out.trim()}"`);
  return bytes;
}

/**
 * Writes one file into a volume before anything mounts it, as root, then hands it to the uid the
 * image runs as. This is how a new instance's admin account is already in place the first time
 * it starts, rather than waiting to be claimed by whoever visits first.
 */
export async function writeIntoVolume(
  volume: string,
  image: string,
  relativePath: string,
  contents: string,
  uid: number,
): Promise<void> {
  if (relativePath.includes('..') || relativePath.startsWith('/')) {
    throw new Error(`refusing to write outside the volume: ${relativePath}`);
  }
  const target = `/seed/${relativePath}`;
  await docker(
    [
      'run',
      '--rm',
      '--interactive',
      '--user',
      '0:0',
      '--network',
      'none',
      '--volume',
      `${volume}:/seed`,
      '--entrypoint',
      'sh',
      image,
      '-c',
      // The heredoc-free form: read stdin to the file, then lock it down.
      `set -e; mkdir -p "$(dirname ${target})"; cat > ${target}; chmod 600 ${target}; chown ${uid}:${uid} ${target}`,
    ],
    contents,
  );
}
