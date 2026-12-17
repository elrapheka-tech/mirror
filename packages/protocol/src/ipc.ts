// SPDX-License-Identifier: Apache-2.0
// Node <-> C worker messages, sent as length-prefixed JSON over the worker's stdin/stdout socketpair.

export type VideoCodec = 'vp9' | 'vp8';

export interface CreateRoomParams {
  roomId: string;
  videoCodec: VideoCodec;
  record: boolean;
  /** Absolute directory the worker writes per-track copy-out files into. Egress composites them into one room file. */
  recordDir: string;
}

export interface CreateParticipantParams {
  roomId: string;
  participantId: string;
  iceUfrag: string;
  icePwd: string;
  /** sha-256 fingerprint from the client's offer, "AA:BB:..." */
  remoteFingerprint: string;
  /** Transport-cc header extension id from the offer; 0 turns transport-cc off for this client. */
  twccExtId: number;
  pub: {
    audioPt: number;
    videoPt: number;
    audioLevelExtId: number;
    /** SSRC of the screen-share stream from the offer; 0 when the client cannot share. */
    screenSsrc: number;
  };
  sub: {
    audioPt: number;
    videoPt: number;
    audioSsrcs: number[];
    videoSsrcs: number[];
    /** SSRC the presenter's screen is forwarded on; 0 when the client cannot receive one. */
    screenSsrc: number;
    /** One audio SSRC per video slot, synced with that slot's video; empty when not offered. */
    pairedAudioSsrcs: number[];
  };
}

export interface PresenterParams {
  roomId: string;
  /** Who is sharing their screen, or null when nobody is. */
  participantId: string | null;
}

export interface ViewerPrefsParams {
  participantId: string;
  pins: string[];
  page: number;
  hidden: boolean;
}

export interface RecordedTrack {
  participantId: string;
  kind: 'audio' | 'video' | 'screen';
  path: string;
  codec: 'opus' | VideoCodec;
  /** Wall-clock time of the first packet written, ms since epoch. */
  startedAtMs: number;
}

export interface WorkerStats {
  rooms: number;
  participants: number;
  rxPackets: number;
  rxBytes: number;
  txPackets: number;
  txBytes: number;
  queueDrops: number;
  dropExpired: number;
  dropBudget: number;
  /** Video packets not forwarded because their temporal layer was above the tile cap. */
  tlDrops: number;
  /** VP9 spatial-layer packets not forwarded because a congested viewer gets a smaller size. */
  slDrops?: number;
  /** The worst viewer congestion level (0 = everything, 4 = tiles paused). */
  maxCongestion?: number;
  estimateKbps: number;
  rembKbps: number;
  maxLossPct: number;
  lossLimited: number;
  /** Subscribers whose send rate is capped by the transport-cc delay estimate right now. */
  delayLimited?: number;
  /** Transport-cc feedback packets received from subscribers, in total. */
  twccFeedback?: number;
  rssBytes: number;
}

export interface WorkerMethods {
  createRoom: { params: CreateRoomParams; result: Record<string, never> };
  closeRoom: { params: { roomId: string }; result: { tracks: RecordedTrack[] } };
  /** Start (fresh recordDir) or stop. Stopping returns the tracks of the session that ended. */
  setRecording: {
    params: { roomId: string; record: boolean; recordDir: string };
    result: { tracks: RecordedTrack[] };
  };
  createParticipant: { params: CreateParticipantParams; result: Record<string, never> };
  closeParticipant: { params: { participantId: string }; result: Record<string, never> };
  setViewerPrefs: { params: ViewerPrefsParams; result: Record<string, never> };
  setPresenter: { params: PresenterParams; result: Record<string, never> };
  getStats: { params: Record<string, never>; result: WorkerStats };
}

export type WorkerMethod = keyof WorkerMethods;

export interface WorkerRequest {
  id: number;
  method: WorkerMethod;
  params: unknown;
}

export interface WorkerResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export type WorkerEvent =
  | { event: 'hello'; data: { fingerprint: string; port: number; pid: number } }
  | { event: 'participantConnected'; data: { participantId: string } }
  | { event: 'participantDisconnected'; data: { participantId: string; reason: string } }
  | {
      event: 'slots';
      data: { participantId: string; video: (string | null)[]; audio: (string | null)[]; paused?: boolean[] };
    }
  | { event: 'speakers'; data: { roomId: string; speakers: string[] } };
