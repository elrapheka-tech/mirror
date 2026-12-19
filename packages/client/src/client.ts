// SPDX-License-Identifier: Apache-2.0
// Browser client for Mirror: one RTCPeerConnection that publishes mic+camera(+screen) and
// receives server-assigned audio/video slots. The server decides slot contents and speaker
// layout; this SDK keeps both ends of the wire protocol in sync and emits UI-friendly events.

import { TypedEmitter } from './events.ts';
import {
  AUDIO_SLOTS,
  CHAT_MAX_CHARS,
  REACTIONS,
  VIDEO_SLOTS,
  type ChatMessage,
  type ClientMessage,
  type ConnectionQuality,
  type DeviceKind,
  type ErrorCode,
  type JoinOptions,
  type JoinedInfo,
  type MirrorClientEvents,
  type MirrorClientOptions,
  type ParticipantInfo,
  type QualityInfo,
  type ScreenShareState,
  type ServerMessage,
  type Slots,
} from './types.ts';

const AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
};
const VIDEO_CONSTRAINTS: MediaTrackConstraints = {
  width: { ideal: 1280 },
  height: { ideal: 720 },
  frameRate: { ideal: 30, max: 30 },
};

/** Mirrors the web client: fewer people get a sharper picture, full grids step down. */
export const VIDEO_TIERS = [
  { maxOthers: 1, width: 1280, height: 720, bitrate: 1_200_000 },
  { maxOthers: 3, width: 960, height: 540, bitrate: 700_000 },
  { maxOthers: 8, width: 640, height: 360, bitrate: 350_000 },
  { maxOthers: Infinity, width: 320, height: 180, bitrate: 180_000 },
] as const;

const QUALITY_NAMES: ConnectionQuality[] = ['checking', 'poor', 'fair', 'good', 'excellent'];
const JOIN_TIMEOUT_MS = 15_000;
// scalabilityMode is supported by Chromium/Safari but not yet in every TypeScript DOM lib.
const L1T3_ENCODINGS = [
  { maxBitrate: 1_200_000, maxFramerate: 30, scalabilityMode: 'L1T3' },
] as unknown as RTCRtpEncodingParameters[];

export type ClientErrorCode =
  | ErrorCode
  | 'already_joined'
  | 'not_joined'
  | 'network'
  | 'timeout'
  | 'token_failed'
  | 'media_unavailable'
  | 'cannot_share_screen'
  | 'screen_share_failed';

export class MirrorError extends Error {
  code: ClientErrorCode;
  constructor(code: ClientErrorCode, message: string) {
    super(message);
    this.name = 'MirrorError';
    this.code = code;
  }
}

interface ScreenMix {
  ctx: AudioContext;
  dest: MediaStreamAudioDestinationNode;
  shared: MediaStreamAudioSourceNode;
  mic: MediaStreamAudioSourceNode | null;
  screenAudio: MediaStreamTrack;
}

interface Session {
  ws: WebSocket;
  pc: RTCPeerConnection;
  participantId: string;
  roomId: string;
  audioSender: RTCRtpSender | null;
  videoSender: RTCRtpSender | null;
  screenSender: RTCRtpSender | null;
  remoteAudioTracks: (MediaStreamTrack | null)[];
  remoteVideoTracks: (MediaStreamTrack | null)[];
  remoteScreenTrack: MediaStreamTrack | null;
  videoSlots: (string | null)[];
  audioSlots: (string | null)[];
  participants: Map<string, ParticipantInfo>;
  speakers: Set<string>;
  presenter: string | null;
  recording: boolean;
  transcribing: boolean;
  recordingAllowed: boolean;
  canShareScreen: boolean;
  screenTrack: MediaStreamTrack | null;
  screenMix: ScreenMix | null;
  qualityKey: string;
  lossSample: { lost: number; received: number } | null;
  prefs: { pins: string[]; page: number; hidden: boolean };
  qualityTimer: ReturnType<typeof setInterval> | null;
}

function preferCodecs(transceiver: RTCRtpTransceiver): void {
  const receiverCaps =
    typeof RTCRtpReceiver !== 'undefined' ? RTCRtpReceiver.getCapabilities?.('video') : undefined;
  if (!receiverCaps || !transceiver.setCodecPreferences) return;
  const rank = (c: { mimeType: string }): number => {
    const t = c.mimeType.toLowerCase();
    if (t === 'video/vp9') return 0;
    if (t === 'video/vp8') return 1;
    if (t === 'video/rtx') return 2;
    return 9;
  };
  const codecs = receiverCaps.codecs.filter((c) => rank(c) < 9).sort((a, b) => rank(a) - rank(b));
  try {
    transceiver.setCodecPreferences(codecs);
  } catch {
    /* browser without codec preference support keeps its default order */
  }
}

function defaultUrl(): string {
  if (typeof location === 'undefined') throw new MirrorError('network', 'Pass { url } to MirrorClient outside a browser page.');
  return location.origin;
}

function makeParticipant(id: string, name: string): ParticipantInfo {
  return { id, name, cameraOn: true, micOn: true, handRaised: false };
}

export class MirrorClient extends TypedEmitter<MirrorClientEvents> {
  private baseUrl: string;
  private iceServers: RTCIceServer[] | undefined;
  private credentials: RequestCredentials;
  private autoVideoQuality: boolean;
  private fetchFn: typeof fetch;
  private WebSocketCtor: typeof WebSocket;
  private PeerConnectionCtor: typeof RTCPeerConnection;

  private session: Session | null = null;
  private joining = false;
  private localStream: MediaStream | null = null;
  private ownsMedia = false;
  private quality: QualityInfo = { level: 'checking', rttMs: null, loss: 0, label: 'Connection quality: checking' };

  constructor(options: MirrorClientOptions = {}) {
    super();
    this.baseUrl = (options.url ?? defaultUrl()).replace(/\/+$/, '');
    this.iceServers = options.iceServers;
    this.credentials = options.credentials ?? 'include';
    this.autoVideoQuality = options.autoVideoQuality !== false;
    this.fetchFn = options.fetch ?? ((...args) => fetch(...args));
    this.WebSocketCtor = options.WebSocket ?? WebSocket;
    this.PeerConnectionCtor = options.RTCPeerConnection ?? RTCPeerConnection;
  }

  // ---------- state getters ----------

  get joined(): boolean {
    return this.session !== null;
  }

  get participantId(): string | null {
    return this.session?.participantId ?? null;
  }

  get roomId(): string | null {
    return this.session?.roomId ?? null;
  }

  get participants(): ParticipantInfo[] {
    return this.session ? [...this.session.participants.values()].map((p) => ({ ...p })) : [];
  }

  get videoSlots(): (string | null)[] {
    return this.session ? [...this.session.videoSlots] : Array<string | null>(VIDEO_SLOTS).fill(null);
  }

  get audioSlots(): (string | null)[] {
    return this.session ? [...this.session.audioSlots] : Array<string | null>(AUDIO_SLOTS).fill(null);
  }

  get speakers(): string[] {
    return this.session ? [...this.session.speakers] : [];
  }

  /** Participant id sharing their screen, or null. */
  get presenter(): string | null {
    return this.session?.presenter ?? null;
  }

  get recording(): boolean {
    return this.session?.recording ?? false;
  }

  get transcribing(): boolean {
    return this.session?.transcribing ?? false;
  }

  get recordingAllowed(): boolean {
    return this.session?.recordingAllowed ?? false;
  }

  get canShareScreen(): boolean {
    return Boolean(this.session?.canShareScreen);
  }

  /** Your local camera/mic stream while in a call. */
  get media(): MediaStream | null {
    return this.localStream;
  }

  /** Current connection quality from RTCP statistics. */
  get connectionQuality(): QualityInfo {
    return { ...this.quality };
  }

  get connectionState(): { connection: RTCPeerConnectionState; ice: RTCIceConnectionState } | null {
    const pc = this.session?.pc;
    return pc ? { connection: pc.connectionState, ice: pc.iceConnectionState } : null;
  }

  /** The shared-screen video track, whether or not anyone is presenting right now. */
  get remoteScreenTrack(): MediaStreamTrack | null {
    return this.session?.remoteScreenTrack ?? null;
  }

  /** Server-assigned receive video tracks in slot order (10). Bind tile i to this track. */
  get remoteVideoTracks(): (MediaStreamTrack | null)[] {
    return this.session ? [...this.session.remoteVideoTracks] : [];
  }

  /** Server-assigned receive audio tracks in slot order (5). Bind to hidden audio elements. */
  get remoteAudioTracks(): (MediaStreamTrack | null)[] {
    return this.session ? [...this.session.remoteAudioTracks] : [];
  }

  /** The video track currently forwarding participant `id`, or null if they are off-screen. */
  remoteVideoTrack(id: string): MediaStreamTrack | null {
    const s = this.session;
    if (!s) return null;
    const index = s.videoSlots.indexOf(id);
    return index >= 0 ? (s.remoteVideoTracks[index] ?? null) : null;
  }

  /** The audio track currently forwarding participant `id`, or null if they are not audible. */
  remoteAudioTrack(id: string): MediaStreamTrack | null {
    const s = this.session;
    if (!s) return null;
    const index = s.audioSlots.indexOf(id);
    return index >= 0 ? (s.remoteAudioTracks[index] ?? null) : null;
  }

  /** A fresh MediaStream with the participant's current audio/video tracks, or null. */
  remoteStream(id: string): MediaStream | null {
    const tracks: MediaStreamTrack[] = [];
    const video = this.remoteVideoTrack(id);
    const audio = this.remoteAudioTrack(id);
    if (video) tracks.push(video);
    if (audio) tracks.push(audio);
    if (tracks.length === 0) return null;
    return new MediaStream(tracks);
  }

  /** The shared screen as a MediaStream when someone is presenting, else null. */
  get screenStream(): MediaStream | null {
    const s = this.session;
    if (!s || !s.presenter || !s.remoteScreenTrack) return null;
    return new MediaStream([s.remoteScreenTrack]);
  }

  /** Snapshot useful for React useSyncExternalStore-style renderers. */
  get snapshot(): {
    joined: boolean;
    participantId: string | null;
    roomId: string | null;
    participants: ParticipantInfo[];
    videoSlots: (string | null)[];
    audioSlots: (string | null)[];
    speakers: string[];
    presenter: string | null;
    recording: boolean;
    transcribing: boolean;
    recordingAllowed: boolean;
    canShareScreen: boolean;
    quality: QualityInfo;
  } {
    return {
      joined: this.joined,
      participantId: this.participantId,
      roomId: this.roomId,
      participants: this.participants,
      videoSlots: this.videoSlots,
      audioSlots: this.audioSlots,
      speakers: this.speakers,
      presenter: this.presenter,
      recording: this.recording,
      transcribing: this.transcribing,
      recordingAllowed: this.recordingAllowed,
      canShareScreen: this.canShareScreen,
      quality: this.connectionQuality,
    };
  }

  // ---------- HTTP helpers ----------

  /** GET /config: ICE servers configured on the Mirror server. */
  async getConfig(): Promise<{ iceServers: RTCIceServer[] }> {
    const res = await this.fetchFn(`${this.baseUrl}/config`, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new MirrorError('network', `GET /config failed (${res.status})`);
    const body = (await res.json()) as { iceServers?: RTCIceServer[] };
    return { iceServers: body.iceServers ?? [] };
  }

  /** GET /rooms/:room: who is in a meeting and whether it is open for guests. */
  async getRoom(room: string): Promise<{ count: number; names: string[]; recording: boolean; open: boolean }> {
    const res = await this.fetchFn(`${this.baseUrl}/rooms/${encodeURIComponent(room)}`, {
      headers: { accept: 'application/json' },
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new MirrorError('network', body.error ?? `GET /rooms/${room} failed (${res.status})`);
    }
    return (await res.json()) as { count: number; names: string[]; recording: boolean; open: boolean };
  }

  /**
   * POST /tokens. Works in the browser only when the app is served from the Mirror origin (or
   * behind a same-origin proxy) because Mirror refuses cross-site cookie requests. For apps on
   * another origin, mint tokens on your backend with mintToken() from "@mirror/client/server".
   */
  async getToken(
    room: string,
    name: string,
    credentials: RequestCredentials = this.credentials,
  ): Promise<{ token: string; guest: boolean }> {
    const res = await this.fetchFn(`${this.baseUrl}/tokens`, {
      method: 'POST',
      credentials,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ room, name }),
    });
    const body = (await res.json().catch(() => ({}))) as { token?: string; guest?: boolean; error?: string; code?: ErrorCode };
    if (!res.ok || !body.token) {
      throw new MirrorError(body.code ?? 'token_failed', body.error ?? `token request failed (${res.status})`);
    }
    return { token: body.token, guest: body.guest === true };
  }

  private async getIceServers(): Promise<RTCIceServer[]> {
    try {
      return (await this.getConfig()).iceServers;
    } catch {
      return [];
    }
  }

  // ---------- join / leave ----------

  async join(options: JoinOptions): Promise<JoinedInfo> {
    if (this.session || this.joining) {
      throw new MirrorError('already_joined', 'Already in a call; call leave() first.');
    }
    this.joining = true;
    const audio = options.audio !== false;
    const video = options.video !== false;
    let ownedStream: MediaStream | null = null;
    let pc: RTCPeerConnection | null = null;
    let ws: WebSocket | null = null;
    let settled = false;
    let liveHandler: ((msg: ServerMessage) => void) | null = null;
    const queued: ServerMessage[] = [];
    let joinTimer: ReturnType<typeof setTimeout> | null = null;

    try {
      const [token, iceServers, acquired] = await Promise.all([
        options.token ? Promise.resolve(options.token) : this.requestToken(options),
        options.iceServers ?? this.iceServers
          ? Promise.resolve(options.iceServers ?? this.iceServers ?? [])
          : this.getIceServers(),
        options.media ? Promise.resolve(options.media) : this.acquireMedia(audio, video, options),
      ]);
      if (!options.media && acquired) ownedStream = acquired;

      pc = new this.PeerConnectionCtor({
        iceServers,
        bundlePolicy: 'max-bundle',
        rtcpMuxPolicy: 'require',
      });
      const localStream = acquired ?? null;
      const audioTrack = localStream?.getAudioTracks()[0] ?? null;
      const videoTrack = localStream?.getVideoTracks()[0] ?? null;
      if (videoTrack) videoTrack.contentHint = 'detail';

      const audioTx = audioTrack
        ? pc.addTransceiver(audioTrack, { direction: 'sendonly', streams: [localStream!] })
        : pc.addTransceiver('audio', { direction: 'sendonly' });
      const audioSender = audioTx.sender;

      let videoTx: RTCRtpTransceiver;
      try {
        // L1T3: three temporal layers so the server can drop to 15 or 7.5 fps per viewer.
        const l1t3 = L1T3_ENCODINGS;
        videoTx = videoTrack
          ? pc.addTransceiver(videoTrack, {
              direction: 'sendonly',
              streams: [localStream!],
              sendEncodings: l1t3,
            })
          : pc.addTransceiver('video', {
              direction: 'sendonly',
              sendEncodings: l1t3,
            });
      } catch {
        videoTx = videoTrack
          ? pc.addTransceiver(videoTrack, {
              direction: 'sendonly',
              streams: [localStream!],
              sendEncodings: [{ maxBitrate: 1_200_000, maxFramerate: 30 }],
            })
          : pc.addTransceiver('video', {
              direction: 'sendonly',
              sendEncodings: [{ maxBitrate: 1_200_000, maxFramerate: 30 }],
            });
      }
      const videoSender = videoTx.sender;
      preferCodecs(videoTx);

      // Negotiated up front and idle until you present, so sharing is a replaceTrack, not renegotiation.
      const screenTx = pc.addTransceiver('video', {
        direction: 'sendonly',
        sendEncodings: [{ maxBitrate: 1_500_000, maxFramerate: 15 }],
      });
      const screenSender = screenTx.sender;
      preferCodecs(screenTx);

      const audioTransceivers: RTCRtpTransceiver[] = [];
      for (let i = 0; i < AUDIO_SLOTS; i++) {
        audioTransceivers.push(pc.addTransceiver('audio', { direction: 'recvonly' }));
      }
      const videoTransceivers: RTCRtpTransceiver[] = [];
      for (let i = 0; i < VIDEO_SLOTS; i++) {
        const t = pc.addTransceiver('video', { direction: 'recvonly' });
        preferCodecs(t);
        videoTransceivers.push(t);
      }
      // After the tiles: the server treats the last receive video section as the shared screen.
      const screenRx = pc.addTransceiver('video', { direction: 'recvonly' });
      preferCodecs(screenRx);

      const onConnectionChange = () => {
        if (!this.session || this.session.pc !== pc) return;
        this.emit('connectionState', { connection: pc!.connectionState, ice: pc!.iceConnectionState });
        void this.sampleQuality();
      };
      pc.oniceconnectionstatechange = onConnectionChange;
      pc.onconnectionstatechange = onConnectionChange;

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      ws = new this.WebSocketCtor(this.wsUrl());
      const socket = ws;
      const joinedMsg = await new Promise<Extract<ServerMessage, { type: 'joined' }>>((resolve, reject) => {
        const finishReject = (err: Error) => {
          if (settled) return;
          settled = true;
          if (joinTimer) clearTimeout(joinTimer);
          reject(err);
        };
        joinTimer = setTimeout(
          () => finishReject(new MirrorError('timeout', 'Timed out joining the room.')),
          JOIN_TIMEOUT_MS,
        );
        socket.onerror = () => finishReject(new MirrorError('network', 'Could not reach the signaling server.'));
        socket.onclose = () => {
          if (!settled) finishReject(new MirrorError('network', 'The signaling connection closed before joining.'));
          else if (this.session?.ws === socket) this.teardown('disconnected');
        };
        socket.onopen = () => {
          socket.send(JSON.stringify({ type: 'join', token, sdp: pc!.localDescription!.sdp }));
        };
        socket.onmessage = (ev) => {
          let msg: ServerMessage;
          try {
            msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)) as ServerMessage;
          } catch {
            return;
          }
          if (!settled) {
            if (msg.type === 'joined') {
              settled = true;
              if (joinTimer) clearTimeout(joinTimer);
              resolve(msg);
            } else if (msg.type === 'error') {
              finishReject(new MirrorError(msg.code, msg.message));
            } else {
              queued.push(msg);
            }
            return;
          }
          if (liveHandler) liveHandler(msg);
          else queued.push(msg);
        };
      });

      await pc.setRemoteDescription({ type: 'answer', sdp: joinedMsg.sdp });

      const byMid = new Map<string, RTCRtpTransceiver>();
      for (const t of pc.getTransceivers()) if (t.mid) byMid.set(t.mid, t);
      const receiverTrack = (mid: string | null): MediaStreamTrack | null => {
        if (!mid) return null;
        return byMid.get(mid)?.receiver.track ?? null;
      };
      const remoteAudioTracks = joinedMsg.slotMids.audio.map(receiverTrack);
      const remoteVideoTracks = joinedMsg.slotMids.video.map(receiverTrack);
      const remoteScreenTrack = receiverTrack(joinedMsg.slotMids.screen);

      const selfId = joinedMsg.participantId;
      const selfName = options.name.trim() || options.name;
      const participants = new Map<string, ParticipantInfo>();
      participants.set(selfId, {
        id: selfId,
        name: selfName,
        cameraOn: Boolean(videoTrack?.enabled),
        micOn: Boolean(audioTrack?.enabled),
        handRaised: false,
      });
      for (const p of joinedMsg.participants) {
        participants.set(p.id, {
          id: p.id,
          name: p.name,
          cameraOn: p.cameraOn !== false,
          micOn: p.micOn !== false,
          handRaised: p.handRaised === true,
        });
      }

      const session: Session = {
        ws: socket,
        pc,
        participantId: selfId,
        roomId: joinedMsg.roomId,
        audioSender,
        videoSender,
        screenSender,
        remoteAudioTracks,
        remoteVideoTracks,
        remoteScreenTrack,
        videoSlots: Array<string | null>(VIDEO_SLOTS).fill(null),
        audioSlots: Array<string | null>(AUDIO_SLOTS).fill(null),
        participants,
        speakers: new Set(),
        presenter: joinedMsg.presenter ?? null,
        recording: joinedMsg.recording === true,
        transcribing: joinedMsg.transcribing === true,
        recordingAllowed: joinedMsg.recordingAllowed === true,
        canShareScreen:
          joinedMsg.canShareScreen === true &&
          typeof navigator !== 'undefined' &&
          typeof navigator.mediaDevices?.getDisplayMedia === 'function',
        screenTrack: null,
        screenMix: null,
        qualityKey: '',
        lossSample: null,
        prefs: { pins: [], page: 0, hidden: false },
        qualityTimer: null,
      };
      this.session = session;
      this.joining = false;
      this.localStream = acquired ?? null;
      this.ownsMedia = ownedStream !== null;
      this.quality = { level: 'checking', rttMs: null, loss: 0, label: 'Connection quality: checking' };
      void audioTransceivers;
      void videoTransceivers;
      void screenRx;

      const joinedInfo: JoinedInfo = {
        participantId: selfId,
        roomId: joinedMsg.roomId,
        participants: this.participants,
        canShareScreen: session.canShareScreen,
        presenter: session.presenter,
        recording: session.recording,
        recordingAllowed: session.recordingAllowed,
        transcribing: session.transcribing,
      };

      liveHandler = (msg) => this.handleServerMessage(session, msg);
      for (const msg of queued.splice(0)) liveHandler(msg);

      // Correct the server's default "on" presence when we joined without a mic or camera.
      const self = session.participants.get(selfId);
      if (self && !self.cameraOn) this.send(session, { type: 'camera', on: false });
      if (self && !self.micOn) this.send(session, { type: 'mic', on: false });

      session.qualityTimer = setInterval(() => void this.sampleQuality(), 2000);
      this.autoApplyVideoQuality(session);
      this.emit('joined', joinedInfo);
      this.emit('participants', this.participants);
      return joinedInfo;
    } catch (err) {
      this.joining = false;
      if (joinTimer) clearTimeout(joinTimer);
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
          ws.close();
        } catch {
          /* already closed */
        }
      }
      if (pc) {
        pc.oniceconnectionstatechange = null;
        pc.onconnectionstatechange = null;
        try {
          pc.close();
        } catch {
          /* already closed */
        }
      }
      if (ownedStream) for (const t of ownedStream.getTracks()) t.stop();
      this.session = null;
      this.localStream = null;
      this.ownsMedia = false;
      throw err;
    }
  }

  private wsUrl(): string {
    return `${this.baseUrl.replace(/^http/i, 'ws')}/ws`;
  }

  private async requestToken(options: JoinOptions): Promise<string> {
    const result = await this.getToken(options.room, options.name, options.credentials ?? this.credentials);
    return result.token;
  }

  private async acquireMedia(
    audio: boolean,
    video: boolean,
    options: JoinOptions,
  ): Promise<MediaStream | undefined> {
    if (!audio && !video) return undefined;
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      throw new MirrorError('media_unavailable', 'Camera access needs HTTPS or localhost.');
    }
    const constraints: MediaStreamConstraints = {
      audio: audio ? { ...AUDIO_CONSTRAINTS, ...(options.audioConstraints ?? {}) } : false,
      video: video ? { ...VIDEO_CONSTRAINTS, ...(options.videoConstraints ?? {}) } : false,
    };
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    const cam = stream.getVideoTracks()[0];
    if (cam) cam.contentHint = 'detail';
    return stream;
  }

  /** Leaves the call, closes media/signaling, and stops any local stream the SDK acquired. */
  leave(): void {
    const session = this.session;
    if (!session) return;
    this.send(session, { type: 'leave' });
    this.teardown('local');
  }

  private teardown(reason: 'local' | 'disconnected'): void {
    const session = this.session;
    if (!session) return;
    this.session = null;
    if (session.qualityTimer) clearInterval(session.qualityTimer);

    const screenTrack = session.screenTrack;
    session.screenTrack = null;
    screenTrack?.stop();
    this.stopScreenAudio(session);

    session.ws.onopen = null;
    session.ws.onmessage = null;
    session.ws.onerror = null;
    session.ws.onclose = null;
    try {
      session.ws.close();
    } catch {
      /* already closed */
    }
    session.pc.oniceconnectionstatechange = null;
    session.pc.onconnectionstatechange = null;
    try {
      session.pc.close();
    } catch {
      /* already closed */
    }

    if (this.ownsMedia) this.localStream?.getTracks().forEach((t) => t.stop());
    this.localStream = null;
    this.ownsMedia = false;
    this.quality = { level: 'checking', rttMs: null, loss: 0, label: 'Connection quality: checking' };
    this.emit('left', { reason });
  }

  // ---------- signaling ----------

  private send(session: Session, msg: ClientMessage): boolean {
    if (session.ws.readyState !== this.WebSocketCtor.OPEN) return false;
    session.ws.send(JSON.stringify(msg));
    return true;
  }

  private handleServerMessage(session: Session, msg: ServerMessage): void {
    if (this.session !== session) return;
    switch (msg.type) {
      case 'joined':
        break;
      case 'participantJoined': {
        const p: ParticipantInfo = {
          id: msg.participant.id,
          name: msg.participant.name,
          cameraOn: msg.participant.cameraOn !== false,
          micOn: msg.participant.micOn !== false,
          handRaised: msg.participant.handRaised === true,
        };
        session.participants.set(p.id, p);
        this.emit('participantJoined', { ...p });
        this.emit('participants', this.participants);
        this.autoApplyVideoQuality(session);
        break;
      }
      case 'participantLeft': {
        const previous = session.participants.get(msg.id) ?? makeParticipant(msg.id, msg.id);
        session.participants.delete(msg.id);
        session.speakers.delete(msg.id);
        this.emit('participantLeft', { ...previous });
        this.emit('participants', this.participants);
        this.autoApplyVideoQuality(session);
        break;
      }
      case 'slots': {
        session.videoSlots = msg.video.slice();
        session.audioSlots = msg.audio.slice();
        const slots: Slots = { video: [...session.videoSlots], audio: [...session.audioSlots] };
        this.emit('slots', slots);
        break;
      }
      case 'speakers': {
        session.speakers = new Set(msg.ids);
        this.emit('speakers', [...session.speakers]);
        break;
      }
      case 'camera': {
        this.updatePresence(session, msg.id, { cameraOn: msg.on === true });
        this.emit('camera', { id: msg.id, on: msg.on === true });
        break;
      }
      case 'mic': {
        this.updatePresence(session, msg.id, { micOn: msg.on === true });
        this.emit('mic', { id: msg.id, on: msg.on === true });
        break;
      }
      case 'hand': {
        this.updatePresence(session, msg.id, { handRaised: msg.raised === true });
        this.emit('hand', { id: msg.id, raised: msg.raised === true });
        break;
      }
      case 'react': {
        this.emit('react', { id: msg.id, emoji: msg.emoji });
        break;
      }
      case 'chat': {
        const chat: ChatMessage = { id: msg.id, name: msg.name, text: msg.text, at: msg.at };
        this.emit('chat', chat);
        break;
      }
      case 'recording': {
        session.recording = msg.on === true;
        session.transcribing = msg.transcribing === true;
        this.emit('recording', {
          on: session.recording,
          id: msg.id,
          by: msg.by,
          transcribing: session.transcribing,
        });
        break;
      }
      case 'screen': {
        const previous = session.presenter;
        const next = msg.id ?? null;
        session.presenter = next;
        if (session.screenTrack && next !== session.participantId) {
          // Someone else started presenting, which ends your share.
          this.stopScreenShare(false);
        }
        if (previous !== next) this.emit('screen', { presenter: next });
        break;
      }
      case 'error': {
        this.emit('error', { code: msg.code, message: msg.message });
        break;
      }
    }
  }

  private updatePresence(session: Session, id: string, patch: Partial<ParticipantInfo>): void {
    const current = session.participants.get(id);
    if (!current) return;
    const next = { ...current, ...patch };
    if (
      next.cameraOn === current.cameraOn &&
      next.micOn === current.micOn &&
      next.handRaised === current.handRaised
    ) {
      return;
    }
    session.participants.set(id, next);
    this.emit('participants', this.participants);
  }

  // ---------- actions ----------

  setMicEnabled(on: boolean): boolean {
    const track = this.localStream?.getAudioTracks()[0];
    if (!track) return false;
    track.enabled = on;
    if (this.session) this.send(this.session, { type: 'mic', on });
    return on;
  }

  setCameraEnabled(on: boolean): boolean {
    const track = this.localStream?.getVideoTracks()[0];
    if (!track) return false;
    track.enabled = on;
    if (this.session) this.send(this.session, { type: 'camera', on });
    return on;
  }

  toggleMic(): boolean {
    const track = this.localStream?.getAudioTracks()[0];
    if (!track) return false;
    return this.setMicEnabled(!track.enabled);
  }

  toggleCamera(): boolean {
    const track = this.localStream?.getVideoTracks()[0];
    if (!track) return false;
    return this.setCameraEnabled(!track.enabled);
  }

  setHandRaised(raised: boolean): boolean {
    if (!this.session) return false;
    return this.send(this.session, { type: 'hand', raised });
  }

  toggleHand(): boolean {
    const self = this.session?.participants.get(this.session.participantId);
    return this.setHandRaised(!self?.handRaised);
  }

  sendReaction(emoji: string): boolean {
    if (!this.session || !(REACTIONS as readonly string[]).includes(emoji)) return false;
    return this.send(this.session, { type: 'react', emoji });
  }

  sendChat(text: string): boolean {
    if (!this.session) return false;
    const body = String(text).trim().slice(0, CHAT_MAX_CHARS);
    if (!body) return false;
    return this.send(this.session, { type: 'chat', text: body });
  }

  setRecording(on: boolean): boolean {
    if (!this.session) return false;
    return this.send(this.session, { type: 'record', on });
  }

  startRecording(): boolean {
    return this.setRecording(true);
  }

  stopRecording(): boolean {
    return this.setRecording(false);
  }

  /** Server-side viewer preferences used for pinning and paging the speaker-driven layout. */
  setPrefs(patch: Partial<{ pins: string[]; page: number; hidden: boolean }>): boolean {
    const session = this.session;
    if (!session) return false;
    if (patch.pins) session.prefs.pins = patch.pins.slice(0, 16);
    if (patch.page !== undefined) session.prefs.page = Math.max(0, Math.floor(patch.page) || 0);
    if (patch.hidden !== undefined) session.prefs.hidden = Boolean(patch.hidden);
    return this.send(session, { type: 'prefs', ...session.prefs });
  }

  // ---------- devices ----------

  async listDevices(): Promise<MediaDeviceInfo[]> {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) return [];
    try {
      return await navigator.mediaDevices.enumerateDevices();
    } catch {
      return [];
    }
  }

  /**
   * Switches the active microphone or camera track in place (replaceTrack, no renegotiation).
   * The returned track is also in client.media; the old track is stopped.
   */
  async switchDevice(kind: DeviceKind, deviceId: string): Promise<MediaStreamTrack> {
    const stream = this.localStream;
    if (!stream) throw new MirrorError('not_joined', 'No active local media to switch.');
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      throw new MirrorError('media_unavailable', 'Device access needs HTTPS or localhost.');
    }
    const isAudio = kind === 'audioinput';
    const old = isAudio ? stream.getAudioTracks()[0] : stream.getVideoTracks()[0];
    if (old?.getSettings().deviceId === deviceId) return old;
    const previousId = old?.getSettings().deviceId;
    const open = (id: string, strict: boolean): Promise<MediaStreamTrack> =>
      navigator.mediaDevices
        .getUserMedia(
          isAudio
            ? {
                audio: {
                  ...AUDIO_CONSTRAINTS,
                  deviceId: strict ? { exact: id } : { ideal: id },
                },
              }
            : {
                video: {
                  ...VIDEO_CONSTRAINTS,
                  deviceId: strict ? { exact: id } : { ideal: id },
                },
              },
        )
        .then((s) => s.getTracks()[0]!);

    let fresh: MediaStreamTrack;
    // Some cameras cannot be opened twice, so release the old one first.
    if (!isAudio) old?.stop();
    try {
      fresh = await open(deviceId, true);
    } catch (err) {
      if (isAudio || !previousId) {
        if (old && old.readyState === 'live') old.enabled = old.enabled;
        throw err;
      }
      fresh = await open(previousId, false);
    }
    fresh.enabled = old?.enabled ?? true;
    if (!isAudio) fresh.contentHint = 'detail';
    const session = this.session;
    const sender = isAudio ? session?.audioSender : session?.videoSender;
    try {
      // While shared audio is mixed in, the sender keeps the mix; the new mic joins it instead.
      if (isAudio && session?.screenMix) this.relinkMixMic(session, fresh);
      else if (sender) await sender.replaceTrack(fresh);
    } catch (err) {
      fresh.stop();
      throw err;
    }
    if (old) {
      old.stop();
      stream.removeTrack(old);
    }
    stream.addTrack(fresh);
    if (!isAudio && session) {
      session.qualityKey = '';
      this.autoApplyVideoQuality(session);
    }
    this.emit('localMedia', stream);
    return fresh;
  }

  // ---------- screen sharing ----------

  async startScreenShare(options?: DisplayMediaStreamOptions): Promise<boolean> {
    const session = this.session;
    if (!session) throw new MirrorError('not_joined', 'Join a room before sharing your screen.');
    if (session.screenTrack) return true;
    if (!session.canShareScreen) {
      throw new MirrorError(
        'cannot_share_screen',
        'Presenting needs a computer browser with screen capture support.',
      );
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 15, max: 30 } },
        // Tab or system sound, unprocessed: echo cancelling and noise suppression would mangle music.
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        systemAudio: 'include',
        selfBrowserSurface: 'exclude',
        surfaceSwitching: 'include',
        ...options,
      } as DisplayMediaStreamOptions);
    } catch (err) {
      const name = (err as { name?: string })?.name;
      if (name === 'NotAllowedError' || name === 'AbortError') return false;
      throw new MirrorError('screen_share_failed', 'Could not share your screen.');
    }
    const track = stream.getVideoTracks()[0];
    if (!track || !this.session || this.session !== session) {
      stream.getTracks().forEach((t) => t.stop());
      return false;
    }
    track.contentHint = 'detail';
    track.addEventListener('ended', () => {
      if (this.session === session && session.screenTrack === track) this.stopScreenShare(true);
    });
    try {
      await (session.screenSender as RTCRtpSender).replaceTrack(track);
    } catch {
      track.stop();
      throw new MirrorError('screen_share_failed', 'Could not share your screen.');
    }
    session.screenTrack = track;
    const [screenAudio] = stream.getAudioTracks();
    const withAudio = screenAudio ? await this.startScreenAudio(session, screenAudio) : false;
    if (!session.screenTrack || this.session !== session) {
      // Share was stopped while the audio mix was starting.
      track.stop();
      return false;
    }
    this.send(session, { type: 'screen', on: true });
    const state: ScreenShareState = { active: true, track, withAudio };
    this.emit('localScreenShare', state);
    return true;
  }

  /** Stops your share. `notify` is false when the server already knows (someone took over). */
  stopScreenShare(notify = true): void {
    const session = this.session;
    const track = session?.screenTrack;
    if (!session || !track) return;
    session.screenTrack = null;
    track.stop();
    this.stopScreenAudio(session);
    void session.screenSender?.replaceTrack(null).catch(() => {});
    if (notify) this.send(session, { type: 'screen', on: false });
    this.emit('localScreenShare', { active: false, track: null, withAudio: false });
  }

  toggleScreenShare(): Promise<boolean> | void {
    if (this.session?.screenTrack) {
      this.stopScreenShare(true);
      return;
    }
    return this.startScreenShare();
  }

  private async startScreenAudio(session: Session, screenAudio: MediaStreamTrack): Promise<boolean> {
    const AudioCtx =
      typeof AudioContext !== 'undefined'
        ? AudioContext
        : (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx || !session.audioSender) return false;
    try {
      const ctx = new AudioCtx();
      await ctx.resume();
      const dest = ctx.createMediaStreamDestination();
      const shared = ctx.createMediaStreamSource(new MediaStream([screenAudio]));
      shared.connect(dest);
      const mix: ScreenMix = { ctx, dest, shared, mic: null, screenAudio };
      session.screenMix = mix;
      this.relinkMixMic(session, this.localStream?.getAudioTracks()[0] ?? null);
      await session.audioSender.replaceTrack(dest.stream.getAudioTracks()[0]!);
      // Voice settings flatten music; give the sound more room while it is shared.
      await this.setAudioBitrate(session, 96_000);
      return true;
    } catch {
      this.stopScreenAudio(session);
      return false;
    }
  }

  /** Points the mix at a (new) mic. A muted mic track feeds silence, so muting still works. */
  private relinkMixMic(session: Session, track: MediaStreamTrack | null): void {
    const mix = session.screenMix;
    if (!mix) return;
    mix.mic?.disconnect();
    mix.mic = null;
    if (track) {
      mix.mic = mix.ctx.createMediaStreamSource(new MediaStream([track]));
      mix.mic.connect(mix.dest);
    }
  }

  private stopScreenAudio(session: Session): void {
    const mix = session.screenMix;
    if (!mix) return;
    session.screenMix = null;
    mix.mic?.disconnect();
    mix.shared.disconnect();
    mix.screenAudio.stop();
    void mix.ctx.close().catch(() => {});
    const mic = this.localStream?.getAudioTracks()[0] ?? null;
    void session.audioSender?.replaceTrack(mic).catch(() => {});
    void this.setAudioBitrate(session, null);
  }

  private async setAudioBitrate(session: Session, bps: number | null): Promise<void> {
    const sender = session.audioSender;
    if (!sender?.getParameters) return;
    try {
      const params = sender.getParameters();
      if (!params.encodings?.length) return;
      if (bps) params.encodings[0]!.maxBitrate = bps;
      else delete params.encodings[0]!.maxBitrate;
      await sender.setParameters(params);
    } catch {
      /* a browser without per-sender bitrate keeps its default */
    }
  }

  // ---------- video quality and connection stats ----------

  private autoApplyVideoQuality(session: Session): void {
    if (!this.autoVideoQuality || this.session !== session) return;
    void this.applyVideoQuality(session);
  }

  private async applyVideoQuality(session: Session): Promise<void> {
    const sender = session.videoSender;
    const track = this.localStream?.getVideoTracks()[0];
    if (!sender || !track) return;
    const others = Math.max(0, session.participants.size - 1);
    const tier = VIDEO_TIERS.find((item) => others <= item.maxOthers) ?? VIDEO_TIERS[VIDEO_TIERS.length - 1]!;
    const key = `${tier.width}x${tier.bitrate}`;
    if (session.qualityKey === key) return;
    session.qualityKey = key;
    try {
      await track.applyConstraints({
        width: { ideal: tier.width },
        height: { ideal: tier.height },
        frameRate: { ideal: 30, max: 30 },
      });
    } catch {
      /* constraints unsupported on this device */
    }
    try {
      const params = sender.getParameters();
      if (!params.encodings.length) params.encodings = [{}];
      params.encodings[0]!.maxBitrate = tier.bitrate;
      params.encodings[0]!.maxFramerate = 30;
      params.degradationPreference = 'maintain-resolution';
      await sender.setParameters(params);
    } catch {
      /* browser without sender parameters keeps its default bitrate */
    }
  }

  /** Runs one stats sample (the SDK also does this every 2 s while joined). */
  async sampleQuality(): Promise<QualityInfo | null> {
    const session = this.session;
    if (!session) return null;
    let rtt: number | null = null;
    let lost = 0;
    let received = 0;
    try {
      const report = await session.pc.getStats();
      report.forEach((s) => {
        const stat = s as RTCRtpContributingSourceStatsLike & RTCIceCandidatePairStatsLike;
        if (stat.type === 'candidate-pair') {
          const pair = s as RTCIceCandidatePairStats;
          if (pair.nominated && pair.state === 'succeeded' && pair.currentRoundTripTime != null) {
            rtt = pair.currentRoundTripTime;
            return;
          }
        }
        if (stat.type === 'inbound-rtp') {
          const inbound = s as RTCInboundRtpStreamStats;
          lost += inbound.packetsLost ?? 0;
          received += inbound.packetsReceived ?? 0;
        }
      });
    } catch {
      return null;
    }
    if (this.session !== session) return null;
    const prev = session.lossSample;
    session.lossSample = { lost, received };
    const dLost = prev ? Math.max(0, lost - prev.lost) : 0;
    const dRecv = prev ? Math.max(0, received - prev.received) : 0;
    const loss = dLost + dRecv > 0 ? dLost / (dLost + dRecv) : 0;
    const ice = session.pc.iceConnectionState;
    let levelIndex = 0;
    if (ice === 'failed' || ice === 'disconnected') levelIndex = 1;
    else if (rtt != null) {
      if (rtt < 0.15 && loss < 0.02) levelIndex = 4;
      else if (rtt < 0.3 && loss < 0.05) levelIndex = 3;
      else if (rtt < 0.5 && loss < 0.12) levelIndex = 2;
      else levelIndex = 1;
    }
    const level = QUALITY_NAMES[levelIndex]!;
    const detail = rtt != null ? ` · ${Math.round(rtt * 1000)} ms · ${(loss * 100).toFixed(1)}% loss` : '';
    const quality: QualityInfo = {
      level,
      rttMs: rtt,
      loss,
      label: `Connection quality: ${level}${detail}`,
    };
    this.quality = quality;
    this.emit('quality', quality);
    return quality;
  }
}

// Lightweight structural types so this file compiles without depending on browser-specific stats typings.
interface RTCRtpContributingSourceStatsLike {
  type: string;
}
interface RTCIceCandidatePairStatsLike {
  nominated?: boolean;
  state?: string;
  currentRoundTripTime?: number;
}
