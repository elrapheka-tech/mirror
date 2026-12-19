// SPDX-License-Identifier: Apache-2.0
// Wire message types and public SDK types. Mirrors @mirror/protocol/signal.ts so the published
// client package has no runtime or type dependency on the server workspace.

export const REACTIONS = ['👍', '👏', '❤️', '😂', '🎉', '👀'] as const;
export type Reaction = (typeof REACTIONS)[number];

/** Video tiles per viewer; must match MAX_VSLOTS in native/sfu-worker/src/room.h. */
export const VIDEO_SLOTS = 10;
/** Audio streams per viewer (3 steady speakers + 2 for instant new speakers). */
export const AUDIO_SLOTS = 5;
export const CHAT_MAX_CHARS = 2000;

export interface ParticipantInfo {
  id: string;
  name: string;
  cameraOn: boolean;
  micOn: boolean;
  handRaised: boolean;
}

export type ErrorCode =
  | 'bad_request'
  | 'bad_token'
  | 'server_full'
  | 'codec_unsupported'
  | 'worker_unavailable'
  | 'recording_unavailable'
  | 'internal';

export interface ChatMessage {
  id: string;
  name: string;
  text: string;
  at: number;
}

export type ClientMessage =
  | { type: 'join'; token: string; sdp: string }
  | { type: 'prefs'; pins: string[]; page: number; hidden: boolean }
  | { type: 'camera'; on: boolean }
  | { type: 'mic'; on: boolean }
  | { type: 'hand'; raised: boolean }
  | { type: 'react'; emoji: string }
  | { type: 'chat'; text: string }
  | { type: 'record'; on: boolean }
  | { type: 'screen'; on: boolean }
  | { type: 'leave' };

export type ServerMessage =
  | {
      type: 'joined';
      participantId: string;
      roomId: string;
      sdp: string;
      slotMids: { video: string[]; audio: string[]; screen: string | null };
      canShareScreen: boolean;
      presenter: string | null;
      participants: ParticipantInfo[];
      recording: boolean;
      recordingAllowed: boolean;
      transcribing: boolean;
    }
  | { type: 'participantJoined'; participant: ParticipantInfo }
  | { type: 'participantLeft'; id: string }
  | { type: 'slots'; video: (string | null)[]; audio: (string | null)[] }
  | { type: 'speakers'; ids: string[] }
  | { type: 'camera'; id: string; on: boolean }
  | { type: 'mic'; id: string; on: boolean }
  | { type: 'hand'; id: string; raised: boolean }
  | { type: 'react'; id: string; emoji: string }
  | { type: 'chat'; id: string; name: string; text: string; at: number }
  | { type: 'recording'; on: boolean; id: string; by: string; transcribing: boolean }
  | { type: 'screen'; id: string | null }
  | { type: 'error'; code: ErrorCode; message: string };

export type ConnectionQuality = 'checking' | 'poor' | 'fair' | 'good' | 'excellent';

export interface MirrorClientOptions {
  /** Origin of the Mirror server, e.g. https://meet.example.com. Defaults to location.origin. */
  url?: string;
  /** ICE servers for RTCPeerConnection. When omitted, join() fetches GET /config. */
  iceServers?: RTCIceServer[];
  /** Credentials mode for POST /tokens (cookie sessions). Default 'include'. */
  credentials?: RequestCredentials;
  /** Autoplay/adjust outgoing camera resolution and bitrate based on room size. Default true. */
  autoVideoQuality?: boolean;
  /** Custom fetch, WebSocket and RTCPeerConnection constructors (tests, polyfills). */
  fetch?: typeof fetch;
  WebSocket?: typeof WebSocket;
  RTCPeerConnection?: typeof RTCPeerConnection;
}

export interface JoinOptions {
  /** Room name matching [A-Za-z0-9_-]{1,48}. */
  room: string;
  /** Display name shown to other participants. */
  name: string;
  /**
   * Pre-minted room token from your backend. Recommended when your app runs on a different
   * origin. When omitted, the SDK calls POST /tokens using the session cookie.
   */
  token?: string;
  /** Credentials mode for the POST /tokens call; overrides the client option. */
  credentials?: RequestCredentials;
  /** Reuse an existing local MediaStream instead of calling getUserMedia. */
  media?: MediaStream;
  /** Publish microphone audio. Default true. */
  audio?: boolean;
  /** Publish camera video. Default true. */
  video?: boolean;
  audioConstraints?: MediaTrackConstraints;
  videoConstraints?: MediaTrackConstraints;
  /** Override the client's iceServers for this join. */
  iceServers?: RTCIceServer[];
}

export interface JoinedInfo {
  participantId: string;
  roomId: string;
  participants: ParticipantInfo[];
  canShareScreen: boolean;
  presenter: string | null;
  recording: boolean;
  recordingAllowed: boolean;
  transcribing: boolean;
}

export interface Slots {
  video: (string | null)[];
  audio: (string | null)[];
}

export interface QualityInfo {
  level: ConnectionQuality;
  rttMs: number | null;
  loss: number;
  label: string;
}

export type DeviceKind = 'audioinput' | 'videoinput';

export interface ScreenShareState {
  active: boolean;
  track: MediaStreamTrack | null;
  /** True when the shared tab/system sound is mixed with the microphone. */
  withAudio: boolean;
}

export interface MirrorClientEvents {
  joined: JoinedInfo;
  /** Full participant snapshot whenever someone joins/leaves or changes camera/mic/hand state. */
  participants: ParticipantInfo[];
  participantJoined: ParticipantInfo;
  participantLeft: ParticipantInfo;
  slots: Slots;
  speakers: string[];
  camera: { id: string; on: boolean };
  mic: { id: string; on: boolean };
  hand: { id: string; raised: boolean };
  react: { id: string; emoji: string };
  chat: ChatMessage;
  recording: { on: boolean; id: string; by: string; transcribing: boolean };
  /** `presenter` is the participant id sharing their screen, or null. */
  screen: { presenter: string | null };
  localScreenShare: ScreenShareState;
  /** Local camera/mic stream, or a fresh one after switchDevice. */
  localMedia: MediaStream;
  connectionState: { connection: RTCPeerConnectionState; ice: RTCIceConnectionState };
  quality: QualityInfo;
  error: { code: ErrorCode; message: string };
  left: { reason: 'local' | 'disconnected' };
}
