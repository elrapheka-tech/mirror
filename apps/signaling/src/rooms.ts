// SPDX-License-Identifier: Apache-2.0
// Room and participant state. Rooms are pinned to one worker; media never touches Node.
import { randomBytes, randomInt } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

import {
  AUDIO_SLOTS,
  CHAT_MAX_CHARS,
  REACTIONS,
  VIDEO_SLOTS,
  type ErrorCode,
  type ParticipantInfo,
  type RecordedTrack,
  type ServerMessage,
  type VideoCodec,
  type WorkerEvent,
} from '@mirror/protocol';
import { finalizeRoom, freeBytes } from '@mirror/egress';

import { canAdmit, totalMbps } from './admission.ts';
import type { SignalingConfig } from './config.ts';
import type { AccessClaims } from './jwt.ts';
import { buildAnswer, parseOffer, planSession, SdpError, supportedVideoCodecs } from './sdp.ts';
import type { SettingsStore } from './settings.ts';
import type { SfuWorker } from './worker.ts';
import type { WorkerPool } from './workers.ts';

export interface Connection {
  send(msg: ServerMessage): void;
  close(): void;
}

interface Participant {
  id: string;
  identity: string;
  name: string;
  guest: boolean;
  /** The client offered a screen-share stream the worker can tell apart from the camera. */
  canShare: boolean;
  roomId: string;
  conn: Connection;
  cameraOn: boolean;
  micOn: boolean;
  handRaised: boolean;
  lastReactMs: number;
  /** Token bucket for chat: up to 5 messages at once, refilling one per second. */
  chatTokens: number;
  chatRefillMs: number;
}

interface Room {
  id: string;
  worker: SfuWorker;
  codec: VideoCodec;
  /** True while a participant-started recording session is running. */
  record: boolean;
  recordDir: string | null;
  recordStartedAt: number;
  /** Everyone present during the current recording session, for its manifest. */
  recordRoster: Roster;
  /** Set while a start or stop is in flight, so overlapping requests are dropped. */
  recordBusy: boolean;
  /** Who is sharing their screen. One at a time: a new share takes over. */
  presenter: string | null;
  participants: Map<string, Participant>;
  startedAt: number;
  emptyTimer: NodeJS.Timeout | null;
}

type Roster = Record<string, { name: string; identity: string }>;

interface RecordingSession {
  dir: string;
  roster: Roster;
  startedAt: number;
}

export class JoinError extends Error {
  code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

function randomToken(bytes: number): string {
  return randomBytes(bytes).toString('base64url').replace(/[-_]/g, 'x');
}

export class RoomManager {
  private rooms = new Map<string, Room>();
  private creating = new Map<string, Promise<Room>>();
  private participants = new Map<string, Participant>();
  private config: SignalingConfig;
  private pool: WorkerPool;
  private settings: SettingsStore;

  constructor(config: SignalingConfig, pool: WorkerPool, settings: SettingsStore) {
    this.config = config;
    this.pool = pool;
    this.settings = settings;
    pool.on('workerEvent', (worker: SfuWorker, ev: WorkerEvent) => this.onWorkerEvent(worker, ev));
    pool.on('workerExit', (worker: SfuWorker) => this.onWorkerExit(worker));
  }

  roomSizes(): Map<string, number> {
    const sizes = new Map<string, number>();
    for (const r of this.rooms.values()) sizes.set(r.id, r.participants.size);
    return sizes;
  }

  /** Who is in a room, for the pre-join screen. Null when the room is not open. */
  presence(roomId: string): { count: number; names: string[]; recording: boolean } | null {
    const room = this.rooms.get(roomId);
    if (!room) return null;
    const names = [...room.participants.values()].map((p) => p.name);
    return { count: names.length, names: names.slice(0, 3), recording: room.record };
  }

  projectedMbps(): number {
    return totalMbps(this.roomSizes().values(), this.config);
  }

  summary() {
    let recordingRooms = 0;
    for (const r of this.rooms.values()) if (r.record) recordingRooms++;
    return {
      rooms: this.rooms.size,
      recordingRooms,
      participants: this.participants.size,
      projectedMbps: Math.round(this.projectedMbps() * 10) / 10,
      capacityMbps: this.config.capacityMbps,
    };
  }

  private workerLoad(worker: SfuWorker): number {
    let n = 0;
    for (const r of this.rooms.values()) if (r.worker === worker) n += r.participants.size + 1;
    return n;
  }

  private async getOrCreateRoom(roomId: string, offerCodecs: VideoCodec[]): Promise<Room> {
    const existing = this.rooms.get(roomId);
    if (existing) return existing;
    const pending = this.creating.get(roomId);
    if (pending) return pending;

    const create = (async (): Promise<Room> => {
      const worker = this.pool.pick((w) => this.workerLoad(w));
      if (!worker) throw new JoinError('worker_unavailable', 'no media worker is running');
      const codec = offerCodecs[0];
      if (!codec) throw new JoinError('codec_unsupported', 'no common video codec');

      // Rooms start unrecorded; a participant turns recording on with setRecording.
      await worker.request('createRoom', { roomId, videoCodec: codec, record: false, recordDir: '' });
      const room: Room = {
        id: roomId,
        worker,
        codec,
        record: false,
        recordDir: null,
        recordStartedAt: 0,
        recordRoster: {},
        recordBusy: false,
        presenter: null,
        participants: new Map(),
        startedAt: Date.now(),
        emptyTimer: null,
      };
      this.rooms.set(roomId, room);
      this.onActivity();
      return room;
    })();
    this.creating.set(roomId, create);
    try {
      return await create;
    } finally {
      this.creating.delete(roomId);
    }
  }

  async join(conn: Connection, claims: AccessClaims, sdp: string): Promise<string> {
    let offer;
    try {
      offer = parseOffer(sdp);
    } catch {
      throw new JoinError('bad_request', 'could not parse SDP offer');
    }
    const admit = canAdmit(this.roomSizes(), claims.room, this.config);
    if (!admit.ok) {
      throw new JoinError(
        'server_full',
        `server is at capacity (${admit.projectedMbps.toFixed(0)} of ${this.config.capacityMbps} Mbps projected)`,
      );
    }

    const offerCodecs = supportedVideoCodecs(offer, this.config.videoCodecs);
    const room = await this.getOrCreateRoom(claims.room, offerCodecs);
    if (room.emptyTimer) {
      clearTimeout(room.emptyTimer);
      room.emptyTimer = null;
    }

    let plan;
    try {
      plan = planSession(offer, room.codec);
    } catch (err) {
      if (err instanceof SdpError) throw new JoinError(err.code, err.message);
      throw err;
    }

    const id = `P_${randomToken(9)}`;
    const iceUfrag = randomToken(6);
    const icePwd = randomToken(18);
    const used = new Set<number>();
    const ssrc = () => {
      let v;
      do v = randomInt(1, 0xffffffff);
      while (used.has(v));
      used.add(v);
      return v;
    };
    const audioSsrcs = Array.from({ length: AUDIO_SLOTS }, ssrc);
    const videoSsrcs = Array.from({ length: VIDEO_SLOTS }, ssrc);
    const screenSsrc = plan.recvScreen ? ssrc() : 0;
    const pairedAudioSsrcs = plan.pairedAudio.map(() => ssrc());

    await room.worker.request('createParticipant', {
      roomId: room.id,
      participantId: id,
      iceUfrag,
      icePwd,
      remoteFingerprint: plan.remoteFingerprint,
      twccExtId: plan.twccExtId,
      pub: {
        audioPt: claims.canPublish ? plan.audioPt : 0,
        videoPt: claims.canPublish ? plan.pubVideoPt : 0,
        audioLevelExtId: plan.audioLevelExtId,
        screenSsrc: claims.canPublish && plan.pubScreen ? plan.pubScreen.ssrc : 0,
      },
      sub: { audioPt: plan.audioPt, videoPt: plan.subVideoPt, audioSsrcs, videoSsrcs, screenSsrc, pairedAudioSsrcs },
    });

    const answer = buildAnswer({
      plan,
      offer,
      iceUfrag,
      icePwd,
      fingerprint: room.worker.fingerprint,
      ip: this.config.announcedIp,
      port: room.worker.port,
      audioSsrcs,
      videoSsrcs,
      screenSsrc,
      pairedAudioSsrcs,
    });

    const participant: Participant = {
      id,
      identity: claims.sub,
      name: claims.name || claims.sub,
      guest: claims.guest === true,
      canShare: claims.canPublish && plan.pubScreen !== null,
      roomId: room.id,
      conn,
      cameraOn: true,
      micOn: true,
      handRaised: false,
      lastReactMs: 0,
      chatTokens: 5,
      chatRefillMs: Date.now(),
    };
    const others = [...room.participants.values()].map((p) => this.info(p));
    room.participants.set(id, participant);
    if (room.record) room.recordRoster[id] = { name: participant.name, identity: participant.identity };
    this.participants.set(id, participant);

    conn.send({
      type: 'joined',
      participantId: id,
      roomId: room.id,
      sdp: answer,
      slotMids: {
        video: plan.recvVideo.map((m) => m.mid),
        audio: plan.recvAudio.map((m) => m.mid),
        screen: plan.recvScreen?.mid ?? null,
        pairedAudio: plan.pairedAudio.map((m) => m.mid),
      },
      canShareScreen: participant.canShare,
      presenter: room.presenter,
      participants: others,
      recording: room.record,
      recordingAllowed: this.settings.get().recordingEnabled && !participant.guest,
      transcribing: this.aiFlags() !== null,
    });
    this.broadcast(room, { type: 'participantJoined', participant: this.info(participant) }, id);
    return id;
  }

  private info(p: Participant): ParticipantInfo {
    return { id: p.id, name: p.name, cameraOn: p.cameraOn, micOn: p.micOn, handRaised: p.handRaised };
  }

  private inRoom(participantId: string): { participant: Participant; room: Room } | null {
    const participant = this.participants.get(participantId);
    const room = participant && this.rooms.get(participant.roomId);
    return participant && room ? { participant, room } : null;
  }

  setCamera(participantId: string, on: boolean): void {
    const found = this.inRoom(participantId);
    if (!found || found.participant.cameraOn === on) return;
    found.participant.cameraOn = on;
    this.broadcast(found.room, { type: 'camera', id: participantId, on });
  }

  setMic(participantId: string, on: boolean): void {
    const found = this.inRoom(participantId);
    if (!found || found.participant.micOn === on) return;
    found.participant.micOn = on;
    this.broadcast(found.room, { type: 'mic', id: participantId, on });
  }

  /** Starts or stops screen sharing. Starting takes over from whoever was sharing. */
  async setScreen(participantId: string, on: boolean): Promise<void> {
    const found = this.inRoom(participantId);
    if (!found) return;
    const { participant, room } = found;
    if (on && !participant.canShare) {
      participant.conn.send({ type: 'error', code: 'bad_request', message: 'This browser cannot share its screen in this meeting.' });
      return;
    }
    const next = on ? participantId : room.presenter === participantId ? null : room.presenter;
    if (next === room.presenter) return;
    await this.setPresenter(room, next);
  }

  private async setPresenter(room: Room, presenter: string | null): Promise<void> {
    room.presenter = presenter;
    await room.worker.request('setPresenter', { roomId: room.id, participantId: presenter }).catch((err) => {
      console.error(`[signaling] setPresenter ${room.id} failed: ${(err as Error).message}`);
    });
    this.broadcast(room, { type: 'screen', id: presenter });
  }

  setHand(participantId: string, raised: boolean): void {
    const found = this.inRoom(participantId);
    if (!found || found.participant.handRaised === raised) return;
    found.participant.handRaised = raised;
    this.broadcast(found.room, { type: 'hand', id: participantId, raised });
  }

  react(participantId: string, emoji: string): void {
    const found = this.inRoom(participantId);
    if (!found || !(REACTIONS as readonly string[]).includes(emoji)) return;
    const now = Date.now();
    if (now - found.participant.lastReactMs < 400) return;
    found.participant.lastReactMs = now;
    this.broadcast(found.room, { type: 'react', id: participantId, emoji });
  }

  chat(participantId: string, text: string): void {
    const found = this.inRoom(participantId);
    const body = text.trim().slice(0, CHAT_MAX_CHARS);
    if (!found || !body) return;
    const p = found.participant;
    const now = Date.now();
    p.chatTokens = Math.min(5, p.chatTokens + (now - p.chatRefillMs) / 1000);
    p.chatRefillMs = now;
    if (p.chatTokens < 1) return;
    p.chatTokens -= 1;
    this.broadcast(found.room, { type: 'chat', id: p.id, name: p.name, text: body, at: now });
  }

  /** Starts or stops recording the participant's room. Refusals go back to the asker only. */
  async setRecording(participantId: string, on: boolean): Promise<void> {
    const found = this.inRoom(participantId);
    if (!found) return;
    const { participant, room } = found;
    if (room.record === on || room.recordBusy) return;
    const refuse = (message: string) =>
      participant.conn.send({ type: 'error', code: 'recording_unavailable', message });
    if (participant.guest) return refuse('Only team members can start or stop recording.');
    room.recordBusy = true;
    try {
      if (on) {
        if (!this.settings.get().recordingEnabled) return refuse('Recording is turned off on this server.');
        const egress = this.config.egress;
        await mkdir(egress.recordingsDir, { recursive: true });
        const free = await freeBytes(egress.recordingsDir);
        if (free < egress.recordingMinFreeBytes) {
          return refuse(`Recording is unavailable: only ${(free / 1e9).toFixed(1)} GB free on the server.`);
        }
        const dir = path.join(egress.recordingsDir, `${room.id}-${Date.now()}`);
        await mkdir(dir, { recursive: true });
        await room.worker.request('setRecording', { roomId: room.id, record: true, recordDir: dir });
        if (this.rooms.get(room.id) !== room) return;
        room.record = true;
        room.recordDir = dir;
        room.recordStartedAt = Date.now();
        room.recordRoster = {};
        for (const p of room.participants.values()) room.recordRoster[p.id] = { name: p.name, identity: p.identity };
      } else {
        const { tracks } = await room.worker.request('setRecording', { roomId: room.id, record: false, recordDir: '' });
        const session = this.takeSession(room);
        if (session) void this.finalizeSession(room, session, tracks);
      }
      console.log(`[signaling] ${room.id}: recording ${on ? 'started' : 'stopped'} by ${participant.name}`);
      this.broadcast(room, {
        type: 'recording',
        on,
        id: participant.id,
        by: participant.name,
        transcribing: this.aiFlags() !== null,
      });
    } catch (err) {
      refuse(`Could not ${on ? 'start' : 'stop'} recording: ${(err as Error).message}`);
    } finally {
      room.recordBusy = false;
    }
  }

  /** Whether a recording stopped now is queued for transcription and notes. */
  private aiFlags(): { notes: boolean } | null {
    const ai = this.settings.resolvedAi();
    return ai.transcribe ? { notes: Boolean(ai.notes) } : null;
  }

  private takeSession(room: Room): RecordingSession | null {
    const session = room.recordDir
      ? { dir: room.recordDir, roster: room.recordRoster, startedAt: room.recordStartedAt }
      : null;
    room.record = false;
    room.recordDir = null;
    room.recordRoster = {};
    return session;
  }

  /** Called when a room opens or closes, or a recording is staged, so the compose queue can react. */
  onActivity: () => void = () => {};

  private async finalizeSession(room: Room, session: RecordingSession, tracks: RecordedTrack[]): Promise<void> {
    try {
      const manifest = await finalizeRoom({
        roomId: room.id,
        dir: session.dir,
        tracks,
        roster: session.roster,
        startedAt: session.startedAt,
        endedAt: Date.now(),
        codec: room.codec,
        ffmpegPath: this.config.egress.ffmpegPath,
        compose: this.config.egress.composeMode !== 'off',
        ai: this.aiFlags(),
      });
      const queued = manifest.status === 'processing' ? '; room file queued' : '';
      console.log(`[signaling] recording ${room.id}: ${manifest.files.length} person file(s) in ${session.dir}${queued}`);
      this.onActivity();
    } catch (err) {
      console.error(`[signaling] finalize ${room.id} failed: ${(err as Error).message}`);
    }
  }

  async setPrefs(participantId: string, pins: string[], page: number, hidden: boolean) {
    const p = this.participants.get(participantId);
    const room = p && this.rooms.get(p.roomId);
    if (!room) return;
    await room.worker
      .request('setViewerPrefs', {
        participantId,
        pins: pins.slice(0, 16).map(String),
        page: Math.max(0, Math.floor(page) || 0),
        hidden: Boolean(hidden),
      })
      .catch(() => undefined);
  }

  /** Removes a participant. workerAlreadyRemoved skips the IPC call (worker-initiated). */
  async leave(participantId: string, workerAlreadyRemoved = false): Promise<void> {
    const p = this.participants.get(participantId);
    if (!p) return;
    this.participants.delete(participantId);
    const room = this.rooms.get(p.roomId);
    if (!room) return;
    room.participants.delete(participantId);
    if (!workerAlreadyRemoved) {
      await room.worker.request('closeParticipant', { participantId }).catch(() => undefined);
    }
    this.broadcast(room, { type: 'participantLeft', id: participantId });
    // The worker drops a departed presenter's stream itself; viewers still need telling.
    if (room.presenter === participantId) await this.setPresenter(room, null);
    if (room.participants.size === 0 && !room.emptyTimer) {
      room.emptyTimer = setTimeout(() => void this.endRoom(room), this.config.roomEmptyTimeoutMs);
    }
  }

  private async endRoom(room: Room, workerDied = false): Promise<void> {
    if (this.rooms.get(room.id) !== room) return;
    this.rooms.delete(room.id);
    this.onActivity();
    if (room.emptyTimer) clearTimeout(room.emptyTimer);
    for (const p of room.participants.values()) {
      this.participants.delete(p.id);
      p.conn.close();
    }
    let tracks: RecordedTrack[] = [];
    if (!workerDied) {
      try {
        tracks = (await room.worker.request('closeRoom', { roomId: room.id })).tracks;
      } catch (err) {
        console.error(`[signaling] closeRoom ${room.id} failed: ${(err as Error).message}`);
      }
    }
    console.log(`[signaling] room ${room.id} ended (${tracks.length} recorded tracks)`);
    const session = this.takeSession(room);
    // Recovery on next start handles rooms whose worker died (no track list).
    if (!session || workerDied) return;
    await this.finalizeSession(room, session, tracks);
  }

  private broadcast(room: Room, msg: ServerMessage, exceptId?: string): void {
    for (const p of room.participants.values()) if (p.id !== exceptId) p.conn.send(msg);
  }

  private onWorkerEvent(worker: SfuWorker, ev: WorkerEvent): void {
    switch (ev.event) {
      case 'slots': {
        const p = this.participants.get(ev.data.participantId);
        p?.conn.send({ type: 'slots', video: ev.data.video, audio: ev.data.audio, paused: ev.data.paused ?? [] });
        break;
      }
      case 'speakers': {
        const room = this.rooms.get(ev.data.roomId);
        if (room && room.worker === worker) this.broadcast(room, { type: 'speakers', ids: ev.data.speakers });
        break;
      }
      case 'participantDisconnected': {
        const p = this.participants.get(ev.data.participantId);
        if (!p) break;
        console.log(`[signaling] ${p.id} disconnected by worker: ${ev.data.reason}`);
        p.conn.send({ type: 'error', code: 'internal', message: `media connection lost (${ev.data.reason})` });
        p.conn.close();
        void this.leave(p.id, true);
        break;
      }
      default:
        break;
    }
  }

  private onWorkerExit(worker: SfuWorker): void {
    for (const room of [...this.rooms.values()]) {
      if (room.worker !== worker) continue;
      this.broadcast(room, { type: 'error', code: 'worker_unavailable', message: 'media worker restarted' });
      void this.endRoom(room, true);
    }
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.rooms.values()].map((r) => this.endRoom(r)));
  }
}
