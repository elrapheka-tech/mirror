// SPDX-License-Identifier: Apache-2.0
// Browser <-> signaling WebSocket messages (JSON text frames).

export interface ParticipantInfo {
  id: string;
  name: string;
  cameraOn: boolean;
  micOn: boolean;
  handRaised: boolean;
}

/** Reactions the server will relay. Anything else is ignored. */
export const REACTIONS = ['👍', '👏', '❤️', '😂', '🎉', '👀'] as const;

/** Longest chat message the server will relay, in characters. */
export const CHAT_MAX_CHARS = 2000;

export type ClientMessage =
  | { type: 'join'; token: string; sdp: string }
  | { type: 'prefs'; pins: string[]; page: number; hidden: boolean }
  | { type: 'camera'; on: boolean }
  | { type: 'mic'; on: boolean }
  | { type: 'hand'; raised: boolean }
  | { type: 'react'; emoji: string }
  | { type: 'chat'; text: string }
  /** Ask the server to start or stop recording the room. Any participant may ask. */
  | { type: 'record'; on: boolean }
  /** Start or stop sharing your screen. Starting takes over from anyone already sharing. */
  | { type: 'screen'; on: boolean }
  | { type: 'leave' };

export type ErrorCode =
  | 'bad_request'
  | 'bad_token'
  | 'server_full'
  | 'codec_unsupported'
  | 'worker_unavailable'
  | 'recording_unavailable'
  | 'internal';

export type ServerMessage =
  | {
      type: 'joined';
      participantId: string;
      roomId: string;
      sdp: string;
      /**
       * Offer mids of the receive-only transceivers, in slot order. `screen` carries the shared
       * screen. `pairedAudio[k]` carries the voice of whoever is in video slot k, synced to it;
       * it is empty for clients that offered no paired audio sections.
       */
      slotMids: { video: string[]; audio: string[]; screen: string | null; pairedAudio: string[] };
      /** False when this client's offer had no screen-share send section. */
      canShareScreen: boolean;
      /** Who is sharing their screen when you join, or null. */
      presenter: string | null;
      participants: ParticipantInfo[];
      recording: boolean;
      /** False when an admin has turned recording off for this server. */
      recordingAllowed: boolean;
      /** Recordings on this server are sent to an AI provider for a transcript. */
      transcribing: boolean;
    }
  | { type: 'participantJoined'; participant: ParticipantInfo }
  | { type: 'participantLeft'; id: string }
  /**
   * Who is on each slot. `paused[k]` is true while video slot k carries no video because this
   * connection cannot fit even its smallest layer: show the person, not the last frame.
   */
  | { type: 'slots'; video: (string | null)[]; audio: (string | null)[]; paused: boolean[] }
  | { type: 'speakers'; ids: string[] }
  | { type: 'camera'; id: string; on: boolean }
  | { type: 'mic'; id: string; on: boolean }
  | { type: 'hand'; id: string; raised: boolean }
  | { type: 'react'; id: string; emoji: string }
  /** Sent to everyone in the room, the sender included. `at` is the server's clock in ms. */
  | { type: 'chat'; id: string; name: string; text: string; at: number }
  /** Recording started or stopped by participant `id`, whose display name is `by`. */
  | { type: 'recording'; on: boolean; id: string; by: string; transcribing: boolean }
  /** `id` started sharing their screen, or null when sharing stopped. Sent to everyone. */
  | { type: 'screen'; id: string | null }
  | { type: 'error'; code: ErrorCode; message: string };
