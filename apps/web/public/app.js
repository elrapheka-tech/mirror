// SPDX-License-Identifier: Apache-2.0
// Mirror web client. One RTCPeerConnection: publish mic+camera, receive 5 audio and 10 video
// server-assigned slots. The server decides who is in each slot; this page only renders it.

import { canEnhanceVideo, enhanceVideo } from './enhancer.js';

const AUDIO_SLOTS = 5;
const VIDEO_SLOTS = 10;
const NOISE_KEY = 'mirrorNoise';
const ISOLATION_KEY = 'mirrorVoiceIsolation';
const ENHANCE_KEY = 'mirrorEnhanceVideo';
const NOISE_MODES = ['off', 'standard', 'strong'];
/** Browsers that can ask the device for voice isolation (it also quiets other voices nearby). */
const canIsolateVoice = Boolean(navigator.mediaDevices?.getSupportedConstraints?.().voiceIsolation);

function noiseMode() {
  const saved = readStore(NOISE_KEY);
  return NOISE_MODES.includes(saved) ? saved : 'strong';
}

function voiceIsolationOn() {
  return canIsolateVoice && readStore(ISOLATION_KEY) !== 'off';
}

/**
 * Microphone processing for the chosen mode. Echo cancellation and gain control always stay on.
 * "Standard" is the browser's own noise suppression; "strong" turns it off, because the AI model
 * (see processedMic) does that job far better, and two suppressors in a row thin out the voice.
 */
function audioConstraints() {
  return {
    echoCancellation: true,
    autoGainControl: true,
    noiseSuppression: noiseMode() === 'standard',
    ...(canIsolateVoice ? { voiceIsolation: voiceIsolationOn() } : {}),
  };
}
/** Cameras run at 24 fps in two temporal layers (12 + 12), so a struggling viewer can get 12. */
const CAMERA_FPS = 24;
const VIDEO_CONSTRAINTS = {
  width: { ideal: 1280 },
  height: { ideal: 720 },
  frameRate: { ideal: CAMERA_FPS, max: CAMERA_FPS },
};
const DEVICE_KEYS = { audioinput: 'mirrorMic', videoinput: 'mirrorCam', audiooutput: 'mirrorSpeaker' };
const DEVICE_NAMES = { audioinput: 'Microphone', videoinput: 'Camera', audiooutput: 'Speaker' };
const LAYOUT_KEY = 'mirrorLayout';
const canPickSpeaker = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;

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

/** aria-pressed="true" means the thing the button controls is off (muted, hidden). */
function setToggle(button, pressed, label, shortcut = '') {
  if (!button) return;
  button.setAttribute('aria-pressed', String(pressed));
  button.setAttribute('aria-label', label);
  // Toolbar buttons show a styled tooltip with their shortcut; others use the native title.
  if (button.dataset.tip !== undefined) button.dataset.tip = label;
  else button.title = shortcut ? `${label} (${shortcut})` : label;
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

const form = $('#join-form');
const grid = $('#grid');
const people = $('#people');

function freshCallState() {
  return {
    ws: null,
    pc: null,
    participantId: null,
    roomId: null,
    names: new Map(),
    speakers: new Set(),
    lastSpeaker: null,
    pins: [],
    page: 0,
    videoSlots: Array(VIDEO_SLOTS).fill(null),
    /** Slots the server paused because this connection cannot carry them; see renderTiles. */
    pausedSlots: Array(VIDEO_SLOTS).fill(false),
    /** Extra receive buffering in ms while the connection is poor, or null for the default. */
    jitterTarget: null,
    audioSlots: Array(AUDIO_SLOTS).fill(null),
    videoTransceivers: [],
    audioTransceivers: [],
    audioSender: null,
    videoSender: null,
    screenSender: null,
    /** Your own screen capture while you present. */
    screenTrack: null,
    /** While you share a tab's or the system's sound: it is mixed with your mic and sent in its place. */
    screenMix: null,
    /** Who is presenting their screen, or null. */
    presenter: null,
    canShare: false,
    /** The camera sends VP9 spatial layers (three sizes). */
    spatial: false,
    spatialUnsupported: false,
    spatialRetryAt: 0,
    /** Serializes camera setParameters calls; see updateCameraParams. */
    paramsChain: Promise.resolve(),
    /** The room's video codec is VP9, the one with spatial layers. */
    vp9: false,
    lastFramesEncoded: null,
    stallSamples: 0,
    qualityKey: '',
    /** id -> { cameraOn, micOn, handRaised } */
    presence: new Map(),
    reactions: new Map(),
    lastMessage: null,
    recording: false,
    recordPending: false,
    transcribing: false,
    unread: 0,
    joinedAt: 0,
    clockTimer: 0,
    statsTimer: 0,
    lossSample: null,
  };
}

const state = {
  localStream: null,
  tiles: [],
  layout: readStore(LAYOUT_KEY) === 'speaker' ? 'speaker' : 'grid',
  panel: 'people',
  sideOpen: false,
  ...freshCallState(),
};

function displayName(id) {
  return state.names.get(id) ?? id;
}

function initials(name) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const chars = (value) => Array.from(value);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return chars(parts[0]).slice(0, 2).join('').toUpperCase();
  return `${chars(parts[0])[0] ?? ''}${chars(parts[1])[0] ?? ''}`.toUpperCase();
}

function avatarColor(id) {
  let hash = 0;
  for (const ch of id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return `hsl(${hash % 360} 32% 42%)`;
}

function presenceOf(id) {
  return state.presence.get(id) ?? { cameraOn: true, micOn: true, handRaised: false };
}

function setPresence(id, patch) {
  state.presence.set(id, { ...presenceOf(id), ...patch });
}

function hasPicture(video) {
  const stream = video?.srcObject;
  const track = stream instanceof MediaStream ? stream.getVideoTracks()[0] : null;
  return Boolean(track && track.enabled && track.readyState === 'live' && !track.muted && video.videoWidth > 0);
}

function showingVideo(id, video) {
  return presenceOf(id).cameraOn && hasPicture(video);
}

function paintAvatar(el, id, visible) {
  if (!el) return;
  el.classList.toggle('show', visible);
  el.style.setProperty('--avatar', avatarColor(id));
  const letter = el.querySelector('span');
  if (letter) letter.textContent = initials(displayName(id));
}

function personAvatar(id) {
  const el = document.createElement('span');
  el.className = 'person-avatar';
  el.setAttribute('aria-hidden', 'true');
  el.style.setProperty('--avatar', avatarColor(id));
  el.textContent = initials(displayName(id));
  return el;
}

function watchPicture(video) {
  const refresh = () => renderTiles();
  video.addEventListener('resize', refresh);
  video.addEventListener('emptied', refresh);
  const stream = video.srcObject;
  const track = stream instanceof MediaStream ? stream.getVideoTracks()[0] : null;
  if (!track) return;
  track.addEventListener('mute', refresh);
  track.addEventListener('unmute', refresh);
  track.addEventListener('ended', refresh);
}

async function getToken(room, name) {
  const fromUrl = new URLSearchParams(location.search).get('token');
  if (fromUrl) return fromUrl;
  // Signed-in members are known from their session cookie; everyone else joins as a guest.
  const res = await fetch('/tokens', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ room, name }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error ?? `token request failed (${res.status})`);
  return body.token;
}

function preferCodecs(transceiver) {
  const caps = RTCRtpReceiver.getCapabilities?.('video');
  if (!caps || !transceiver.setCodecPreferences) return;
  const rank = (c) => {
    const t = c.mimeType.toLowerCase();
    if (t === 'video/vp9') return 0;
    if (t === 'video/vp8') return 1;
    if (t === 'video/rtx') return 2;
    return 9;
  };
  const codecs = caps.codecs.filter((c) => rank(c) < 9).sort((a, b) => rank(a) - rank(b));
  try {
    transceiver.setCodecPreferences(codecs);
  } catch (err) {
    console.warn('setCodecPreferences failed', err);
  }
}

// ---------- devices ----------

/** The saved device is a preference, not a requirement: a missing device falls back to the default. */
async function openMedia() {
  const mic = readStore(DEVICE_KEYS.audioinput);
  const cam = readStore(DEVICE_KEYS.videoinput);
  return navigator.mediaDevices.getUserMedia({
    audio: { ...audioConstraints(), ...(mic ? { deviceId: { ideal: mic } } : {}) },
    video: { ...VIDEO_CONSTRAINTS, ...(cam ? { deviceId: { ideal: cam } } : {}) },
  });
}

function currentDevice(kind) {
  if (kind === 'audiooutput') return readStore(DEVICE_KEYS.audiooutput) || 'default';
  const tracks =
    kind === 'audioinput' ? state.localStream?.getAudioTracks() : state.localStream?.getVideoTracks();
  return tracks?.[0]?.getSettings().deviceId ?? readStore(DEVICE_KEYS[kind]);
}

async function refreshDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  let devices = [];
  try {
    devices = await navigator.mediaDevices.enumerateDevices();
  } catch {
    return;
  }
  for (const select of document.querySelectorAll('.device-select')) {
    const kind = select.dataset.kind;
    const holder = select.closest('.device, .field');
    if (kind === 'audiooutput' && holder) holder.hidden = !canPickSpeaker;
    const list = devices.filter((d) => d.kind === kind && d.deviceId);
    select.textContent = '';
    if (!list.length) {
      select.append(new Option(kind === 'audiooutput' ? 'System default' : `No ${DEVICE_NAMES[kind].toLowerCase()} found`, ''));
      select.disabled = true;
      continue;
    }
    select.disabled = false;
    list.forEach((d, i) => select.append(new Option(d.label || `${DEVICE_NAMES[kind]} ${i + 1}`, d.deviceId)));
    const current = currentDevice(kind);
    select.value = list.some((d) => d.deviceId === current) ? current : list[0].deviceId;
    select.title = select.selectedOptions[0]?.textContent ?? '';
  }
}

async function chooseDevice(kind, deviceId, reopen = false) {
  writeStore(DEVICE_KEYS[kind], deviceId);
  if (kind === 'audiooutput') {
    for (const audio of $('#audio-sink').children) audio.setSinkId?.(deviceId).catch(() => {});
    await refreshDevices();
    return;
  }
  const stream = state.localStream;
  if (!stream) {
    await startPreview();
    return;
  }
  const isAudio = kind === 'audioinput';
  const old = isAudio ? stream.getAudioTracks()[0] : stream.getVideoTracks()[0];
  if (old?.getSettings().deviceId === deviceId && !reopen) return;
  const previousId = old?.getSettings().deviceId;
  const open = (id, strict) =>
    navigator.mediaDevices
      .getUserMedia(
        isAudio
          ? { audio: { ...audioConstraints(), deviceId: strict ? { exact: id } : { ideal: id } } }
          : { video: { ...VIDEO_CONSTRAINTS, deviceId: strict ? { exact: id } : { ideal: id } } },
      )
      .then((s) => s.getTracks()[0]);
  let fresh;
  // Some cameras cannot be opened twice, so release the old one first.
  if (!isAudio) old?.stop();
  try {
    fresh = await open(deviceId, true);
  } catch (err) {
    toast(mediaErrorText(err));
    writeStore(DEVICE_KEYS[kind], previousId ?? '');
    if (isAudio || !previousId) {
      await refreshDevices();
      return;
    }
    try {
      fresh = await open(previousId, false);
    } catch {
      await refreshDevices();
      return;
    }
  }
  fresh.enabled = old?.enabled ?? true;
  const sender = isAudio ? state.audioSender : state.videoSender;
  try {
    // The call gets the mic with noise removed; the preview and level meter use it as is.
    const outgoing = isAudio && state.participantId ? await processedMic(fresh) : fresh;
    // While shared audio is mixed in, the sender keeps the mix; the new mic joins it instead.
    if (isAudio && state.screenMix) relinkMixMic(outgoing);
    else if (isAudio) await sender?.replaceTrack(outgoing);
  } catch (err) {
    console.warn('replaceTrack', err);
  }
  if (old) {
    old.stop();
    stream.removeTrack(old);
  }
  stream.addTrack(fresh);
  if (isAudio) {
    startMeter(stream);
  } else {
    await enhanceCamera();
    await sender?.replaceTrack(outgoingCamera()).catch((err) => console.warn('replaceTrack', err));
    state.qualityKey = '';
    void applyVideoQuality();
    const target = state.participantId ? $('#self') : $('#preview');
    target.srcObject = localView();
    watchPicture(target);
    fresh.addEventListener('mute', renderPreview);
    fresh.addEventListener('unmute', renderPreview);
    target.play().catch(() => {});
  }
  renderPreview();
  renderTiles();
  await refreshDevices();
}

// ---------- video enhancement ----------

/** The camera cleaned up on this device's GPU (see enhancer.js), one pipeline per camera track. */
const enhance = { pipe: null, view: null, slow: false };

function enhanceOn() {
  return canEnhanceVideo() && !enhance.slow && readStore(ENHANCE_KEY) !== 'off';
}

function releaseEnhancer() {
  enhance.pipe?.stop();
  enhance.pipe = null;
  enhance.view = null;
}

/**
 * Makes the enhancer match the setting and the current camera: starts it, keeps it, or removes
 * it. Turning the camera off still works through the raw track. Falls back to the raw camera on
 * any failure, and for the rest of the visit if this device turns out too slow.
 */
async function enhanceCamera() {
  const raw = state.localStream?.getVideoTracks()[0];
  if (enhance.pipe && enhance.pipe.source === raw && raw.readyState === 'live' && enhanceOn()) return;
  releaseEnhancer();
  if (!raw || raw.readyState !== 'live' || !enhanceOn()) return;
  try {
    const pipe = await enhanceVideo(raw, {
      onSlow: () => {
        enhance.slow = true;
        toast('Video enhancement is off: this device could not keep up with it.');
        void enhanceCamera().then(showCamera);
        renderEnhanceControls();
      },
    });
    // The camera changed, or another call got here first, while this one was starting.
    if (state.localStream?.getVideoTracks()[0] !== raw || enhance.pipe) {
      pipe.stop();
      return;
    }
    enhance.pipe = pipe;
    enhance.view = new MediaStream([pipe.track]);
  } catch (err) {
    console.warn('video enhancement', err);
  }
}

/** What the call currently sends as the camera. */
function outgoingCamera() {
  return enhance.pipe?.track ?? state.localStream?.getVideoTracks()[0] ?? null;
}

/** What your own tiles and previews show: the picture as others receive it. */
function localView() {
  return enhance.view ?? state.localStream;
}

/** Points the call and every visible preview of yourself at the current camera output. */
async function showCamera() {
  const view = localView();
  for (const video of [$('#self'), ...document.querySelectorAll('video.local-preview')]) {
    if (!video.srcObject || video.srcObject === view) continue;
    video.srcObject = view;
    video.play().catch(() => {});
    if (video.id === 'self') watchPicture(video);
  }
  renderPreview();
  if (state.participantId) renderTiles();
  await state.videoSender?.replaceTrack(outgoingCamera()).catch((err) => console.warn('replaceTrack', err));
}

function renderEnhanceControls() {
  for (const row of document.querySelectorAll('.video-enhance')) row.hidden = !canEnhanceVideo();
  for (const toggle of document.querySelectorAll('.video-enhance-toggle')) {
    toggle.checked = enhanceOn();
    toggle.disabled = enhance.slow;
  }
}

// ---------- noise cancellation ----------

const NOISE_DIR = '/vendor/noise-suppressor';
/** The AI noise remover: one audio context and model per page, one graph per microphone. */
const denoise = { loading: null, graph: null, track: null, model: null };

/** GTCRN removes the most noise; RNNoise is lighter and the fallback if GTCRN cannot load. */
function loadDenoiser() {
  denoise.loading ??= (async () => {
    const lib = await import(`${NOISE_DIR}/index.js`);
    const ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    try {
      await ctx.audioWorklet.addModule(`${NOISE_DIR}/gtcrn-worklet.js`);
      const wasm = await lib.loadGtcrn({ url: `${NOISE_DIR}/gtcrn.wasm` });
      return { ctx, kind: 'gtcrn', make: () => new lib.GtcrnWorkletNode(ctx, { maxChannels: 1, wasmBinary: wasm }) };
    } catch (err) {
      console.warn('GTCRN unavailable, using RNNoise', err);
      await ctx.audioWorklet.addModule(`${NOISE_DIR}/rnnoise-worklet.js`);
      const wasm = await lib.loadRnnoise({ url: `${NOISE_DIR}/rnnoise.wasm`, simdUrl: `${NOISE_DIR}/rnnoise_simd.wasm` });
      return { ctx, kind: 'rnnoise', make: () => new lib.RnnoiseWorkletNode(ctx, { maxChannels: 1, wasmBinary: wasm }) };
    }
  })();
  denoise.loading.catch(() => (denoise.loading = null));
  return denoise.loading;
}

function releaseDenoiser() {
  const graph = denoise.graph;
  denoise.graph = null;
  denoise.track = null;
  if (!graph) return;
  graph.source.disconnect();
  graph.node.disconnect();
  graph.node.destroy?.();
}

/**
 * The microphone track to send: in "strong" mode the same mic with background noise removed on
 * this device (nothing leaves it), otherwise the mic as is. Muting still works through the raw
 * track: a disabled track feeds the model silence. Falls back to the raw mic on any failure.
 */
async function processedMic(raw) {
  releaseDenoiser();
  if (!raw || noiseMode() !== 'strong') return raw;
  try {
    const d = await loadDenoiser();
    await d.ctx.resume();
    const source = d.ctx.createMediaStreamSource(new MediaStream([raw]));
    const node = d.make();
    const dest = d.ctx.createMediaStreamDestination();
    dest.channelCount = 1;
    source.connect(node).connect(dest);
    denoise.graph = { source, node };
    denoise.track = dest.stream.getAudioTracks()[0];
    denoise.model = d.kind;
    return denoise.track;
  } catch (err) {
    console.warn('noise cancellation', err);
    toast('Strong noise cancellation is not available in this browser; using standard.');
    return raw;
  }
}

/** What the call currently sends as the microphone. */
function outgoingMic() {
  return denoise.track ?? state.localStream?.getAudioTracks()[0] ?? null;
}

const NOISE_HINTS = {
  off: 'Your microphone as it is. Echo is still cancelled.',
  standard: "Your browser's own noise reduction. Good for steady hum like fans.",
  strong: 'AI removes keyboard clicks, fans, traffic and other background noise. It runs on this device; no audio leaves it.',
};

function renderNoiseControls() {
  const mode = noiseMode();
  for (const button of document.querySelectorAll('[data-noise]')) {
    button.setAttribute('aria-pressed', String(button.dataset.noise === mode));
  }
  for (const hint of document.querySelectorAll('.noise-hint')) hint.textContent = NOISE_HINTS[mode];
  for (const row of document.querySelectorAll('.voice-isolation')) row.hidden = !canIsolateVoice;
  for (const toggle of document.querySelectorAll('.voice-isolation-toggle')) toggle.checked = voiceIsolationOn();
}

/** Reopens the microphone with the new processing, keeping the device. */
async function applyNoiseSettings() {
  renderNoiseControls();
  const mic = state.localStream?.getAudioTracks()[0];
  if (!mic) return;
  await chooseDevice('audioinput', mic.getSettings().deviceId ?? readStore(DEVICE_KEYS.audioinput), true);
}

// ---------- mic level ----------

const meter = { ctx: null, source: null, raf: 0, track: null, shown: -1 };

function startMeter(stream) {
  const track = stream?.getAudioTracks()[0];
  if (!track || meter.track === track) return;
  stopMeter();
  const AudioCtx = window.AudioContext ?? window.webkitAudioContext;
  if (!AudioCtx) return;
  try {
    meter.ctx ??= new AudioCtx();
    const source = meter.ctx.createMediaStreamSource(new MediaStream([track]));
    const analyser = meter.ctx.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    meter.source = source;
    meter.track = track;
    const buf = new Float32Array(analyser.fftSize);
    const targets = document.querySelectorAll('.mic-control, .meter');
    let level = 0;
    const tick = () => {
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += v * v;
      const target = track.enabled ? Math.min(1, Math.sqrt(sum / buf.length) * 7) : 0;
      level = target > level ? target : level * 0.82 + target * 0.18;
      const shown = Math.round(level * 50) / 50;
      if (shown !== meter.shown) {
        meter.shown = shown;
        for (const el of targets) el.style.setProperty('--level', String(shown));
      }
      meter.raf = requestAnimationFrame(tick);
    };
    tick();
  } catch (err) {
    console.warn('level meter', err);
  }
}

function stopMeter() {
  cancelAnimationFrame(meter.raf);
  meter.source?.disconnect();
  meter.source = null;
  meter.track = null;
  meter.shown = -1;
  for (const el of document.querySelectorAll('.mic-control, .meter')) el.style.setProperty('--level', '0');
}

/** A soft two-note chime, made with Web Audio so there is no sound file to load. */
function playChime() {
  const AudioCtx = window.AudioContext ?? window.webkitAudioContext;
  if (!AudioCtx) return;
  try {
    meter.ctx ??= new AudioCtx();
    const ctx = meter.ctx;
    void ctx.resume();
    const start = ctx.currentTime + 0.02;
    [880, 1318.5].forEach((freq, i) => {
      const at = start + i * 0.14;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(0.12, at + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.45);
      osc.connect(gain).connect(ctx.destination);
      osc.start(at);
      osc.stop(at + 0.5);
    });
  } catch {
    /* sound is a nicety; the toast still shows */
  }
}

// Browsers start audio contexts suspended until the page gets a gesture.
for (const type of ['pointerdown', 'keydown']) {
  document.addEventListener(type, () => void meter.ctx?.resume(), { passive: true });
}

// ---------- tiles ----------

/** Remote tiles go before your own tile, which lives in the grid markup. */
function buildTiles() {
  for (const t of state.tiles) t.tile.remove();
  state.tiles = [];
  const self = $('#self-wrap');
  for (let i = 0; i < VIDEO_SLOTS; i++) {
    const tile = document.createElement('div');
    tile.className = 'tile remote';
    tile.hidden = true;
    const video = document.createElement('video');
    video.autoplay = true;
    video.muted = true;
    video.playsInline = true;
    const avatar = document.createElement('div');
    avatar.className = 'avatar';
    avatar.setAttribute('aria-hidden', 'true');
    avatar.append(document.createElement('span'));
    const hand = document.createElement('span');
    hand.className = 'hand-badge';
    hand.hidden = true;
    hand.append(icon('hand'));
    const reaction = document.createElement('span');
    reaction.className = 'reaction';
    reaction.hidden = true;
    const label = document.createElement('span');
    label.className = 'label';
    const muted = icon('mic-off', 'xs');
    muted.classList.add('mic-off-mark');
    const name = document.createElement('span');
    name.className = 'name';
    label.append(muted, name);
    const note = document.createElement('span');
    note.className = 'tile-note';
    note.hidden = true;
    note.textContent = 'Paused · weak connection';
    const pin = document.createElement('button');
    pin.type = 'button';
    pin.className = 'tile-pin';
    pin.append(icon('pin', 'sm'));
    pin.onclick = () => {
      const id = state.videoSlots[i];
      if (id) togglePin(id);
    };
    tile.append(video, avatar, hand, reaction, label, note, pin);
    grid.insertBefore(tile, self);
    state.tiles.push({ tile, video, avatar, hand, reaction, muted, name, pin, note });
  }
}

function togglePin(id) {
  const pinned = state.pins.includes(id);
  state.pins = pinned ? state.pins.filter((p) => p !== id) : [...state.pins, id].slice(-VIDEO_SLOTS);
  sendPrefs();
  renderPeople();
  renderTiles();
}

function featuredId(visible) {
  const pinned = state.pins.find((id) => visible.includes(id));
  if (pinned) return pinned;
  if (state.lastSpeaker && visible.includes(state.lastSpeaker)) return state.lastSpeaker;
  return visible[0] ?? null;
}

function renderTiles() {
  const visible = state.videoSlots.filter(Boolean);
  // A shared screen takes the stage; camera tiles move to the strip.
  const featured = state.layout === 'speaker' && !state.presenter ? featuredId(visible) : null;
  state.videoSlots.forEach((id, i) => {
    const t = state.tiles[i];
    if (!t) return;
    t.tile.hidden = !id;
    if (!id) return;
    const name = displayName(id);
    const presence = presenceOf(id);
    t.name.textContent = name;
    t.muted.style.display = presence.micOn ? 'none' : '';
    t.tile.classList.toggle('speaking', state.speakers.has(id));
    t.tile.classList.toggle('featured', id === featured);
    // A paused slot keeps its last frame in the video element; show the person instead.
    const paused = state.pausedSlots[i] === true;
    const live = !paused && showingVideo(id, t.video);
    t.note.hidden = !paused || !presence.cameraOn;
    t.tile.classList.toggle('camera-off', !live);
    paintAvatar(t.avatar, id, !live);
    t.hand.hidden = !presence.handRaised;
    const reaction = state.reactions.get(id);
    t.reaction.hidden = !reaction;
    t.reaction.textContent = reaction ?? '';
    const status = [
      live ? `Video of ${name}` : `${name}, camera off`,
      presence.micOn ? '' : 'muted',
      presence.handRaised ? 'hand raised' : '',
    ]
      .filter(Boolean)
      .join(', ');
    t.tile.setAttribute('aria-label', status);
    const pinned = state.pins.includes(id);
    t.pin.setAttribute('aria-pressed', String(pinned));
    t.pin.setAttribute('aria-label', `${pinned ? 'Unpin' : 'Pin'} ${name}`);
    t.pin.title = pinned ? 'Unpin' : 'Pin to keep on screen';
    if (live) t.video.play().catch(() => {});
  });
  // Alone in speaker view, your own tile takes the stage.
  $('#self-wrap').classList.toggle('featured', state.layout === 'speaker' && !featured && !state.presenter);
  $('#screen-wrap').classList.toggle('featured', Boolean(state.presenter));
  $('#empty').hidden = !state.participantId || visible.length > 0;
  layoutGrid();
  renderSelf();
}

/** Pick the column count that gives the largest 16:9 tiles for the space available. */
function layoutGrid() {
  const count = state.tiles.filter((t) => !t.tile.hidden).length + 1 + (state.presenter ? 1 : 0);
  grid.classList.toggle('solo', count <= 1);
  if (state.layout === 'speaker' || state.presenter) {
    grid.style.removeProperty('--tile-ar');
    grid.style.removeProperty('--cols');
    grid.style.removeProperty('--tile-w');
    return;
  }
  const gap = 8;
  const w = grid.clientWidth;
  const h = grid.clientHeight;
  // Phones held upright get portrait tiles; cameras are cover-cropped to fit.
  const ratio = w / Math.max(1, h) < 0.75 && count > 1 ? 3 / 4 : 16 / 9;
  let best = { cols: 1, width: 0 };
  for (let cols = 1; cols <= count; cols++) {
    const rows = Math.ceil(count / cols);
    const width = Math.min((w - gap * (cols - 1)) / cols, ((h - gap * (rows - 1)) / rows) * ratio);
    if (width > best.width) best = { cols, width };
  }
  grid.style.setProperty('--tile-ar', ratio === 16 / 9 ? '16 / 9' : '3 / 4');
  grid.style.setProperty('--cols', String(best.cols));
  grid.style.setProperty('--tile-w', `${Math.max(0, Math.floor(best.width))}px`);
}
new ResizeObserver(() => layoutGrid()).observe(grid);

function renderSelf() {
  const id = state.participantId;
  const wrap = $('#self-wrap');
  if (!id || !wrap) return;
  const video = $('#self');
  const presence = presenceOf(id);
  const live = showingVideo(id, video);
  wrap.classList.toggle('camera-off', !live);
  wrap.classList.toggle('speaking', state.speakers.has(id) && presence.micOn);
  paintAvatar($('#self-avatar'), id, !live);
  $('#self-hand').hidden = !presence.handRaised;
  $('#self-muted').hidden = presence.micOn;
  const reaction = state.reactions.get(id);
  const bubble = $('#self-reaction');
  bubble.hidden = !reaction;
  bubble.textContent = reaction ?? '';
  video.setAttribute('aria-label', live ? 'Your camera' : 'Your camera is off');
}

function setLayout(layout) {
  state.layout = layout;
  writeStore(LAYOUT_KEY, layout);
  $('#call').classList.toggle('layout-speaker', layout === 'speaker');
  $('#layout-grid').setAttribute('aria-pressed', String(layout === 'grid'));
  $('#layout-speaker').setAttribute('aria-pressed', String(layout === 'speaker'));
  renderTiles();
}

// ---------- people ----------

function mark(iconName, label) {
  const el = document.createElement('span');
  el.className = iconName;
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', label);
  el.title = label;
  el.append(icon(iconName, 'sm'));
  return el;
}

function presenceMarks(id) {
  const marks = document.createElement('span');
  marks.className = 'marks';
  const presence = presenceOf(id);
  if (presence.handRaised) marks.append(mark('hand', 'Hand raised'));
  if (state.presenter === id) marks.append(mark('screen-share', 'Presenting'));
  if (!presence.micOn) marks.append(mark('mic-off', 'Muted'));
  if (!presence.cameraOn) marks.append(mark('video-off', 'Camera off'));
  return marks;
}

function renderPeople() {
  people.textContent = '';
  const ids = [...state.names.keys()]
    .filter((id) => id !== state.participantId)
    .sort(
      (a, b) =>
        Number(presenceOf(b).handRaised) - Number(presenceOf(a).handRaised) ||
        displayName(a).localeCompare(displayName(b)),
    );
  const total = String(ids.length + 1);
  $('#count').textContent = total;
  $('#count-badge').textContent = total;
  const me = document.createElement('li');
  const myName = document.createElement('span');
  myName.className = 'name';
  const you = document.createElement('span');
  you.className = 'you';
  you.textContent = '(you)';
  myName.append(displayName(state.participantId), ' ', you);
  me.append(personAvatar(state.participantId), myName, presenceMarks(state.participantId));
  people.append(me);
  for (const id of ids) {
    const li = document.createElement('li');
    li.classList.toggle('speaking', state.speakers.has(id));
    const nameEl = document.createElement('span');
    nameEl.className = 'name';
    nameEl.textContent = displayName(id);
    const pin = document.createElement('button');
    pin.type = 'button';
    pin.className = 'icon-btn sm pin';
    li.append(personAvatar(id), nameEl, presenceMarks(id), pin);
    const pinned = state.pins.includes(id);
    pin.append(icon(pinned ? 'pin-off' : 'pin', 'sm'));
    setToggle(pin, pinned, `${pinned ? 'Unpin' : 'Pin'} ${displayName(id)}`);
    pin.onclick = () => togglePin(id);
    people.append(li);
  }
  const pages = Math.max(1, Math.ceil(ids.length / VIDEO_SLOTS));
  if (state.page >= pages) {
    state.page = pages - 1;
    sendPrefs();
  }
  $('#pager').hidden = pages <= 1;
  $('#page-label').textContent = `${state.page + 1} / ${pages}`;
  $('#prev-page').disabled = state.page === 0;
  $('#next-page').disabled = state.page >= pages - 1;
}

function showReaction(id, emoji) {
  state.reactions.set(id, emoji);
  renderTiles();
  clearTimeout(showReaction.timers.get(id));
  const timer = setTimeout(() => {
    if (state.reactions.get(id) === emoji) state.reactions.delete(id);
    renderTiles();
  }, 3200);
  showReaction.timers.set(id, timer);
}
showReaction.timers = new Map();

// ---------- side panel and chat ----------

function setSideOpen(open, panel = state.panel, focus = false) {
  state.sideOpen = open;
  state.panel = panel;
  $('#call').classList.toggle('side-open', open);
  for (const [name, tab] of [
    ['people', $('#tab-people')],
    ['chat', $('#tab-chat')],
  ]) {
    const on = name === panel;
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
    $(`#panel-${name}`).hidden = !on;
  }
  const peopleOpen = open && panel === 'people';
  const chatOpen = open && panel === 'chat';
  setToggle($('#toggle-people'), peopleOpen, peopleOpen ? 'Hide people' : 'Show people', 'P');
  setToggle($('#toggle-chat'), chatOpen, chatOpen ? 'Hide chat' : 'Show chat', 'C');
  if (chatOpen) {
    state.unread = 0;
    renderUnread();
    const list = $('#messages');
    list.scrollTop = list.scrollHeight;
    if (focus) $('#chat-input').focus();
  }
  requestAnimationFrame(layoutGrid);
}

function togglePanel(panel) {
  if (state.sideOpen && state.panel === panel) setSideOpen(false);
  else setSideOpen(true, panel, panel === 'chat');
}

function renderUnread() {
  const badge = $('#unread-badge');
  badge.hidden = state.unread === 0;
  badge.textContent = state.unread > 9 ? '9+' : String(state.unread);
  const label = state.unread ? `Show chat, ${state.unread} unread` : 'Show chat';
  if (!(state.sideOpen && state.panel === 'chat')) setToggle($('#toggle-chat'), false, label, 'C');
}

const URL_PATTERN = /(https?:\/\/[^\s<>"]+)/g;

function appendLinkified(el, text) {
  for (const part of text.split(URL_PATTERN)) {
    if (!part) continue;
    if (/^https?:\/\//.test(part)) {
      const a = document.createElement('a');
      a.href = part;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = part;
      el.append(a);
    } else {
      el.append(part);
    }
  }
}

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

function addMessage(msg) {
  const list = $('#messages');
  const mine = msg.id === state.participantId;
  const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 48;
  const prev = state.lastMessage;
  const cont = Boolean(prev && prev.id === msg.id && msg.at - prev.at < 60_000);
  const li = document.createElement('li');
  li.className = 'msg';
  li.classList.toggle('cont', cont);
  li.classList.toggle('mine', mine);
  if (!cont) {
    const head = document.createElement('div');
    head.className = 'msg-head';
    const name = document.createElement('span');
    name.className = 'msg-name';
    name.textContent = mine ? 'You' : msg.name;
    const time = document.createElement('time');
    time.className = 'msg-time';
    time.dateTime = new Date(msg.at).toISOString();
    time.textContent = timeFormat.format(msg.at);
    head.append(name, time);
    li.append(head);
  }
  const body = document.createElement('p');
  body.className = 'msg-text';
  appendLinkified(body, msg.text);
  li.append(body);
  list.append(li);
  state.lastMessage = msg;
  $('#chat-empty').hidden = true;
  if (nearBottom || mine) list.scrollTop = list.scrollHeight;
  if (!mine && !(state.sideOpen && state.panel === 'chat')) {
    state.unread++;
    renderUnread();
    const preview = msg.text.length > 80 ? `${msg.text.slice(0, 80)}…` : msg.text;
    toast(`${msg.name}: ${preview}`);
  }
}

function sendChat() {
  const input = $('#chat-input');
  const text = input.value.trim();
  if (!text || !state.participantId) return;
  send({ type: 'chat', text });
  input.value = '';
  fitChatInput();
}

function fitChatInput() {
  const input = $('#chat-input');
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight + 2, 140)}px`;
}

// ---------- signaling ----------

function send(msg) {
  if (state.ws?.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(msg));
}

function sendPrefs() {
  send({ type: 'prefs', pins: state.pins, page: state.page, hidden: document.hidden });
}

/** Fewer people get a sharper picture. A full grid steps back down so ten tiles still fit. */
const VIDEO_TIERS = [
  { maxOthers: 1, width: 1280, height: 720, bitrate: 1_200_000 },
  { maxOthers: 3, width: 960, height: 540, bitrate: 700_000 },
  { maxOthers: 8, width: 640, height: 360, bitrate: 350_000 },
  { maxOthers: Infinity, width: 320, height: 180, bitrate: 180_000 },
];

/** Full, half and quarter size in one VP9 stream, 24 fps in two temporal layers. */
const SPATIAL_MODE = 'L3T2_KEY';
const SINGLE_MODE = 'L1T2';
const SPATIAL_RETRY_MS = 60_000;

/**
 * In a VP9 room the camera sends three sizes at once, so the server can give a viewer on a poor
 * connection a smaller picture instead of a frozen one. VP8 cannot do this. Called on join and
 * then every couple of seconds: if the encoder ever stops producing frames with three layers,
 * the camera falls back to one and tries again a minute later.
 * (Never mark the camera with contentHint "detail": VP9 then encodes as screen content, which
 * has no spatial layers, and the encoder stops.)
 */
async function adaptSpatialLayers(framesEncoded = null) {
  const sender = state.videoSender;
  if (!sender || !state.vp9 || state.spatialUnsupported) return;
  // A stall is two samples in a row without a new frame while media is connected; the seconds
  // before the connection is up encode nothing in any mode.
  const connected = state.pc?.connectionState === 'connected';
  if (framesEncoded != null && connected) {
    const quiet = state.lastFramesEncoded != null && framesEncoded === state.lastFramesEncoded;
    state.stallSamples = quiet ? state.stallSamples + 1 : 0;
    state.lastFramesEncoded = framesEncoded;
  }
  const stalled = state.spatial && state.stallSamples >= 2;
  let want = state.spatial;
  if (stalled) {
    want = false;
    state.spatialRetryAt = Date.now() + SPATIAL_RETRY_MS;
  } else if (!state.spatial && Date.now() >= state.spatialRetryAt) {
    want = true;
  }
  if (want === state.spatial) return;
  state.spatial = want;
  state.lastFramesEncoded = null; // judge the new mode on frames it produces
  state.stallSamples = 0;
  try {
    await updateCameraParams(() => {});
  } catch (err) {
    // This browser cannot encode VP9 spatial layers; stay on one layer for the rest of the call.
    state.spatialUnsupported = true;
    state.spatial = false;
    console.warn('spatial layers', err);
    await updateCameraParams(() => {}).catch(() => {});
  }
  state.qualityKey = ''; // three sizes get a larger bitrate budget
  void applyVideoQuality();
}

async function applyVideoQuality() {
  const sender = state.videoSender;
  const track = state.localStream?.getVideoTracks()[0];
  if (!sender || !track) return;
  const others = Math.max(0, state.names.size - (state.participantId ? 1 : 0));
  const tier = VIDEO_TIERS.find((item) => others <= item.maxOthers) ?? VIDEO_TIERS[VIDEO_TIERS.length - 1];
  // Three sizes cost about a quarter more than the top one alone.
  const bitrate = Math.round(tier.bitrate * (state.spatial ? 1.25 : 1));
  const key = `${tier.width}x${bitrate}`;
  if (state.qualityKey === key) return;
  state.qualityKey = key;
  try {
    await track.applyConstraints({
      width: { ideal: tier.width },
      height: { ideal: tier.height },
      frameRate: { ideal: CAMERA_FPS, max: CAMERA_FPS },
    });
  } catch (err) {
    console.warn('camera constraints', err);
  }
  await updateCameraParams((params) => {
    params.encodings[0].maxBitrate = bitrate;
    params.encodings[0].maxFramerate = CAMERA_FPS;
    // With spatial layers, a weak uplink drops the top layers on its own; keep the size steady.
    params.degradationPreference = 'maintain-resolution';
  }).catch((err) => console.warn('video bitrate', err));
}

/**
 * Every change to the camera's send parameters goes through here, one at a time, and always
 * carries the current scalability mode. Two overlapping getParameters/setParameters pairs would
 * otherwise undo each other, or be refused as stale.
 */
function updateCameraParams(change) {
  const run = state.paramsChain.then(async () => {
    const sender = state.videoSender;
    if (!sender) return;
    const params = sender.getParameters();
    if (!params.encodings?.length) params.encodings = [{}];
    change(params);
    params.encodings[0].scalabilityMode = state.spatial ? SPATIAL_MODE : SINGLE_MODE;
    await sender.setParameters(params);
  });
  state.paramsChain = run.catch(() => {});
  return run;
}

function showNotice(text) {
  $('#notice').textContent = text;
}

async function join(event) {
  event.preventDefault();
  const data = new FormData(form);
  const room = String(data.get('room'));
  const name = String(data.get('name')).trim();
  const errorEl = $('#join-error');
  const joinButton = $('#join-button');
  errorEl.textContent = '';
  joinButton.disabled = true;
  $('#join-label').textContent = 'Joining…';
  try {
    const [token, config] = await Promise.all([
      getToken(room, name),
      fetch('/config').then((r) => r.json()),
    ]);
    if (!streamIsLive(state.localStream)) state.localStream = await openMedia();
    await enhanceCamera();
    const camera = state.localStream.getVideoTracks()[0];
    const mic = state.localStream.getAudioTracks()[0];
    $('#preview').srcObject = null;
    $('#self').srcObject = localView();
    watchPicture($('#self'));
    await connect(token, config.iceServers ?? []);
    state.roomId = room;
    $('#room-name').textContent = room;
    rememberRoom(room);
    document.title = `${room} · Mirror`;
    writeStore('mirrorName', name);
    stopPresencePolling();
    syncMediaButtons();
    if (camera && !camera.enabled) send({ type: 'camera', on: false });
    if (mic && !mic.enabled) send({ type: 'mic', on: false });
    startMeter(state.localStream);
    startClock();
    state.statsTimer = setInterval(() => void sampleQuality(), 2000);
    setLayout(state.layout);
    setSideOpen(window.matchMedia('(min-width: 1200px)').matches, 'people');
    renderPeople();
    renderTiles();
    $('#views').hidden = true;
    $('#call').hidden = false;
    $('.skip').setAttribute('href', '#grid');
    layoutGrid();
  } catch (err) {
    console.error(err);
    errorEl.textContent = err.message ?? String(err);
    errorEl.focus();
    teardown();
    void startPreview();
  } finally {
    joinButton.disabled = false;
    $('#join-label').textContent = 'Join now';
  }
}

async function connect(token, iceServers) {
  const pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle', rtcpMuxPolicy: 'require' });
  state.pc = pc;
  const [rawAudio] = state.localStream.getAudioTracks();
  const videoTrack = outgoingCamera();
  const audioTrack = await processedMic(rawAudio);

  const audioTx = pc.addTransceiver(audioTrack, { direction: 'sendonly', streams: [state.localStream] });
  state.audioSender = audioTx.sender;
  let videoTx;
  try {
    // L1T2: two temporal layers, so the server can drop a struggling viewer to 12 fps.
    videoTx = pc.addTransceiver(videoTrack, {
      direction: 'sendonly',
      streams: [state.localStream],
      sendEncodings: [{ maxBitrate: 1_200_000, maxFramerate: CAMERA_FPS, scalabilityMode: 'L1T2' }],
    });
  } catch {
    videoTx = pc.addTransceiver(videoTrack, {
      direction: 'sendonly',
      streams: [state.localStream],
      sendEncodings: [{ maxBitrate: 1_200_000, maxFramerate: CAMERA_FPS }],
    });
  }
  state.videoSender = videoTx.sender;
  preferCodecs(videoTx);
  // The screen-share stream is negotiated up front and stays empty until you present, so
  // starting a share is a replaceTrack, not a renegotiation.
  const screenTx = pc.addTransceiver('video', {
    direction: 'sendonly',
    sendEncodings: [{ maxBitrate: 1_500_000, maxFramerate: 15 }],
  });
  state.screenSender = screenTx.sender;
  preferCodecs(screenTx);
  for (let i = 0; i < AUDIO_SLOTS; i++) {
    state.audioTransceivers.push(pc.addTransceiver('audio', { direction: 'recvonly' }));
  }
  for (let i = 0; i < VIDEO_SLOTS; i++) {
    const t = pc.addTransceiver('video', { direction: 'recvonly' });
    preferCodecs(t);
    state.videoTransceivers.push(t);
  }
  // After the tiles: the server treats the last receive video section as the shared screen.
  preferCodecs(pc.addTransceiver('video', { direction: 'recvonly' }));
  // Last: one audio receiver per video slot. The server puts each tile's voice in the same
  // media stream as its video, so the browser keeps them in sync.
  for (let i = 0; i < VIDEO_SLOTS; i++) pc.addTransceiver('audio', { direction: 'recvonly' });

  const onIce = () => {
    const ice = pc.iceConnectionState;
    if (ice === 'connected' || ice === 'completed') showNotice('');
    else if (ice === 'checking' || ice === 'new') showNotice('Connecting media…');
    else if (ice === 'disconnected') showNotice('Connection is unstable. Trying to recover…');
    else if (ice === 'failed') showNotice('Media did not connect. Leave the meeting and join again.');
    void sampleQuality();
  };
  pc.oniceconnectionstatechange = onIce;
  pc.onconnectionstatechange = onIce;

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);

  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  state.ws = ws;
  await new Promise((resolve, reject) => {
    ws.onerror = () => reject(new Error('Could not reach the signaling server.'));
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'join', token, sdp: pc.localDescription.sdp }));
    };
    ws.onmessage = async (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'joined') {
        try {
          await onJoined(msg);
          resolve();
        } catch (err) {
          reject(err);
        }
      } else if (msg.type === 'error' && !state.participantId) {
        reject(new Error(msg.message));
      } else {
        onMessage(msg);
      }
    };
    ws.onclose = () => {
      if (state.participantId) {
        const room = state.roomId;
        teardown();
        showLeft(room, 'You were disconnected', 'The connection to the server dropped. Check your network, then rejoin.');
      }
    };
  });
}

async function onJoined(msg) {
  state.participantId = msg.participantId;
  state.names.set(msg.participantId, String(new FormData(form).get('name')).trim());
  state.presence.set(msg.participantId, {
    cameraOn: state.localStream.getVideoTracks()[0]?.enabled !== false,
    micOn: state.localStream.getAudioTracks()[0]?.enabled !== false,
    handRaised: false,
  });
  for (const p of msg.participants) {
    state.names.set(p.id, p.name);
    state.presence.set(p.id, {
      cameraOn: p.cameraOn !== false,
      micOn: p.micOn !== false,
      handRaised: p.handRaised === true,
    });
  }
  await state.pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
  state.vp9 = /a=rtpmap:\d+ VP9\/90000/i.test(msg.sdp);
  await adaptSpatialLayers();

  const byMid = new Map(state.pc.getTransceivers().map((t) => [t.mid, t]));
  buildTiles();
  msg.slotMids.video.forEach((mid, i) => {
    const t = byMid.get(mid);
    if (t && state.tiles[i]) {
      state.tiles[i].video.srcObject = new MediaStream([t.receiver.track]);
      watchPicture(state.tiles[i].video);
    }
  });
  const screenRx = msg.slotMids.screen && byMid.get(msg.slotMids.screen);
  $('#screen-video').srcObject = screenRx ? new MediaStream([screenRx.receiver.track]) : null;
  state.canShare = msg.canShareScreen === true && typeof navigator.mediaDevices?.getDisplayMedia === 'function';
  // Shown even where sharing is impossible, so a click can explain why.
  $('#toggle-screen').hidden = false;
  $('#toggle-screen').classList.toggle('unavailable', !state.canShare);
  state.presenter = msg.presenter ?? null;
  renderScreen();
  if (state.presenter) toast(`${displayName(state.presenter)} is presenting`);
  const sink = $('#audio-sink');
  sink.textContent = '';
  const speaker = readStore(DEVICE_KEYS.audiooutput);
  [...msg.slotMids.audio, ...(msg.slotMids.pairedAudio ?? [])].forEach((mid) => {
    const t = byMid.get(mid);
    if (!t) return;
    const audio = document.createElement('audio');
    audio.autoplay = true;
    audio.srcObject = new MediaStream([t.receiver.track]);
    if (speaker && canPickSpeaker) audio.setSinkId(speaker).catch(() => {});
    sink.append(audio);
  });

  state.recording = msg.recording === true;
  state.transcribing = msg.transcribing === true;
  $('#toggle-record').hidden = !msg.recordingAllowed && !state.recording;
  renderRecording();
  if (state.recording) {
    toast(state.transcribing ? 'This meeting is being recorded and will be transcribed by AI' : 'This meeting is being recorded');
  }
  renderPeople();
  renderTiles();
  void applyVideoQuality();
}

function onMessage(msg) {
  switch (msg.type) {
    case 'participantJoined':
      state.names.set(msg.participant.id, msg.participant.name);
      state.presence.set(msg.participant.id, {
        cameraOn: msg.participant.cameraOn !== false,
        micOn: msg.participant.micOn !== false,
        handRaised: msg.participant.handRaised === true,
      });
      toast(`${msg.participant.name} joined`);
      renderPeople();
      void applyVideoQuality();
      break;
    case 'participantLeft':
      if (state.names.has(msg.id)) toast(`${displayName(msg.id)} left`);
      state.names.delete(msg.id);
      state.presence.delete(msg.id);
      state.reactions.delete(msg.id);
      state.speakers.delete(msg.id);
      if (state.lastSpeaker === msg.id) state.lastSpeaker = null;
      state.pins = state.pins.filter((p) => p !== msg.id);
      renderPeople();
      renderTiles();
      void applyVideoQuality();
      break;
    case 'screen': {
      const previous = state.presenter;
      state.presenter = msg.id ?? null;
      if (state.screenTrack && state.presenter !== state.participantId) {
        // Someone else started presenting, which ends your share.
        stopScreenShare(false);
        if (state.presenter) toast(`${displayName(state.presenter)} took over presenting`);
      } else if (state.presenter && state.presenter !== state.participantId && state.presenter !== previous) {
        toast(`${displayName(state.presenter)} is presenting`);
      } else if (!state.presenter && previous && previous !== state.participantId) {
        toast(`${displayName(previous)} stopped presenting`);
      }
      if (!state.presenter && document.fullscreenElement === $('#screen-wrap')) void document.exitFullscreen().catch(() => {});
      renderScreen();
      renderTiles();
      renderPeople();
      break;
    }
    case 'camera':
      setPresence(msg.id, { cameraOn: msg.on === true });
      renderTiles();
      renderPeople();
      break;
    case 'mic':
      setPresence(msg.id, { micOn: msg.on === true });
      renderTiles();
      renderPeople();
      break;
    case 'hand':
      setPresence(msg.id, { handRaised: msg.raised === true });
      if (msg.raised === true && msg.id !== state.participantId) {
        toast(`${displayName(msg.id)} raised a hand`);
        playChime();
      }
      renderTiles();
      renderPeople();
      break;
    case 'react':
      showReaction(msg.id, msg.emoji);
      break;
    case 'chat':
      addMessage(msg);
      break;
    case 'slots':
      state.videoSlots = msg.video;
      state.audioSlots = msg.audio;
      state.pausedSlots = msg.paused ?? Array(VIDEO_SLOTS).fill(false);
      renderTiles();
      break;
    case 'speakers': {
      state.speakers = new Set(msg.ids);
      const other = msg.ids.find((id) => id !== state.participantId);
      if (other) state.lastSpeaker = other;
      renderTiles();
      renderPeople();
      break;
    }
    case 'recording': {
      state.recording = msg.on === true;
      state.recordPending = false;
      state.transcribing = msg.transcribing === true;
      $('#toggle-record').hidden = false;
      renderRecording();
      const who = msg.id === state.participantId ? 'You' : msg.by;
      const ai = state.recording && state.transcribing ? '. It will be transcribed by AI' : '';
      toast(`${who} ${state.recording ? 'started' : 'stopped'} recording${ai}`);
      break;
    }
    case 'error':
      if (msg.code === 'recording_unavailable') {
        state.recordPending = false;
        renderRecording();
        toast(msg.message);
      } else {
        showNotice(msg.message);
      }
      break;
  }
}

// ---------- meeting clock and connection quality ----------

function startClock() {
  state.joinedAt = Date.now();
  const tick = () => {
    const total = Math.floor((Date.now() - state.joinedAt) / 1000);
    const h = Math.floor(total / 3600);
    const m = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
    const s = String(total % 60).padStart(2, '0');
    $('#clock').textContent = h ? `${h}:${m}:${s}` : `${m}:${s}`;
  };
  tick();
  state.clockTimer = setInterval(tick, 1000);
}

const QUALITY_NAMES = ['checking', 'poor', 'fair', 'good', 'excellent'];

async function sampleQuality() {
  const pc = state.pc;
  if (!pc) return;
  let rtt = null;
  let lost = 0;
  let received = 0;
  let framesEncoded = 0;
  const cameraMid = state.videoSender && pc.getTransceivers().find((t) => t.sender === state.videoSender)?.mid;
  try {
    const report = await pc.getStats();
    report.forEach((s) => {
      if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') {
        if (s.currentRoundTripTime != null) rtt = s.currentRoundTripTime;
      }
      if (s.type === 'outbound-rtp' && s.kind === 'video' && s.mid === cameraMid) framesEncoded = s.framesEncoded ?? 0;
      if (s.type === 'inbound-rtp') {
        lost += s.packetsLost ?? 0;
        received += s.packetsReceived ?? 0;
      }
    });
  } catch {
    return;
  }
  const prev = state.lossSample;
  state.lossSample = { lost, received };
  const dLost = prev ? Math.max(0, lost - prev.lost) : 0;
  const dRecv = prev ? Math.max(0, received - prev.received) : 0;
  const loss = dLost + dRecv > 0 ? dLost / (dLost + dRecv) : 0;
  const ice = pc.iceConnectionState;
  let level = 0;
  if (ice === 'failed' || ice === 'disconnected') level = 1;
  else if (rtt != null) {
    if (rtt < 0.15 && loss < 0.02) level = 4;
    else if (rtt < 0.3 && loss < 0.05) level = 3;
    else if (rtt < 0.5 && loss < 0.12) level = 2;
    else level = 1;
  }
  const el = $('#quality');
  el.dataset.level = String(level);
  const detail = rtt != null ? ` · ${Math.round(rtt * 1000)} ms · ${(loss * 100).toFixed(1)}% loss` : '';
  const label = `Connection quality: ${QUALITY_NAMES[level]}${detail}`;
  el.setAttribute('aria-label', label);
  el.title = label;
  const camera = state.localStream?.getVideoTracks()[0];
  if (camera?.enabled) void adaptSpatialLayers(framesEncoded);
  adaptJitterBuffer(level);
}

/**
 * On a poor connection, let the browser hold incoming media a little longer before playing it,
 * so late packets and retransmissions arrive in time instead of the picture stalling and then
 * jumping. Audio and video get the same target, which keeps them in sync. Good connections go
 * back to the browser's own minimal delay.
 */
function adaptJitterBuffer(level) {
  const target = level > 0 && level <= 2 ? 250 : null;
  if (target === state.jitterTarget || !state.pc) return;
  state.jitterTarget = target;
  for (const receiver of state.pc.getReceivers()) {
    if ('jitterBufferTarget' in receiver) {
      try {
        receiver.jitterBufferTarget = target;
      } catch {
        /* older browsers: keep their default */
      }
    }
  }
}

// ---------- local media ----------

function teardown() {
  releaseDenoiser();
  releaseEnhancer();
  state.screenTrack?.stop();
  state.screenMix?.screenAudio.stop();
  state.ws?.close();
  state.pc?.close();
  state.localStream?.getTracks().forEach((t) => t.stop());
  clearInterval(state.clockTimer);
  clearInterval(state.statsTimer);
  stopMeter();
  Object.assign(state, freshCallState(), { localStream: null });
  for (const timer of showReaction.timers.values()) clearTimeout(timer);
  showReaction.timers.clear();
  syncMediaButtons();
  setToggle($('#raise-hand'), false, 'Raise hand', 'H');
  setReactionsOpen(false);
  setSideOpen(false);
  for (const dialog of document.querySelectorAll('#call dialog[open]')) dialog.close();
  $('#messages').textContent = '';
  $('#chat-empty').hidden = false;
  renderUnread();
  $('#quality').dataset.level = '0';
  $('#recording').hidden = true;
  $('#toggle-record').hidden = true;
  $('#toggle-screen').hidden = true;
  $('#call').classList.remove('presenting');
  $('#screen-wrap').hidden = true;
  $('#screen-video').srcObject = null;
  $('#screen-self').srcObject = null;
  $('#self-wrap').classList.remove('camera-off', 'speaking', 'featured');
  $('#empty').hidden = true;
  $('#self-avatar').classList.remove('show');
  $('#self-hand').hidden = true;
  $('#self-reaction').hidden = true;
  $('#notice').textContent = '';
  $('#toast').textContent = '';
  document.title = 'Mirror';
}

function streamIsLive(stream) {
  return Boolean(stream && stream.getTracks().length && stream.getTracks().every((t) => t.readyState === 'live'));
}

function syncMediaButtons() {
  const mic = state.localStream?.getAudioTracks()[0];
  const cam = state.localStream?.getVideoTracks()[0];
  const micOff = !mic?.enabled;
  const camOff = !cam?.enabled;
  for (const button of [$('#toggle-mic'), $('#preview-mic')]) {
    setToggle(button, micOff, micOff ? 'Unmute microphone' : 'Mute microphone', 'M');
  }
  for (const button of [$('#toggle-cam'), $('#preview-cam')]) {
    setToggle(button, camOff, camOff ? 'Turn on camera' : 'Turn off camera', 'V');
  }
  $('#preview-mic').disabled = !mic;
  $('#preview-cam').disabled = !cam;
}

function toggleMic() {
  const track = state.localStream?.getAudioTracks()[0];
  if (!track) return;
  track.enabled = !track.enabled;
  syncMediaButtons();
  if (state.participantId) {
    setPresence(state.participantId, { micOn: track.enabled });
    send({ type: 'mic', on: track.enabled });
    renderSelf();
    renderPeople();
  }
}

function toggleCam() {
  const track = state.localStream?.getVideoTracks()[0];
  if (!track) return;
  track.enabled = !track.enabled;
  if (enhance.pipe) enhance.pipe.track.enabled = track.enabled;
  syncMediaButtons();
  renderPreview();
  if (state.participantId) {
    setPresence(state.participantId, { cameraOn: track.enabled });
    send({ type: 'camera', on: track.enabled });
    renderTiles();
    renderPeople();
  }
}

function renderRecording() {
  $('#recording').hidden = !state.recording;
  $('#recording-label').textContent = state.transcribing ? 'Recording · AI transcript' : 'Recording';
  const button = $('#toggle-record');
  const label = state.recording ? 'Stop recording' : 'Start recording';
  button.setAttribute('aria-pressed', String(state.recording));
  button.setAttribute('aria-label', label);
  button.title = label;
  button.disabled = state.recordPending;
}

function toggleRecording() {
  if (!state.participantId || state.recordPending) return;
  state.recordPending = true;
  renderRecording();
  send({ type: 'record', on: !state.recording });
}

// ---------- screen sharing ----------

function renderScreen() {
  const presenting = Boolean(state.presenter);
  const mine = presenting && state.presenter === state.participantId;
  $('#call').classList.toggle('presenting', presenting);
  const wrap = $('#screen-wrap');
  wrap.hidden = !presenting;
  wrap.classList.toggle('mine', mine);
  // Your own share shows a dimmed preview behind a card; a mirror of it would be distracting.
  $('#screen-video').hidden = mine;
  $('#screen-self').hidden = !mine;
  $('#screen-card').hidden = !mine;
  $('#screen-name').textContent = mine ? 'You are presenting' : presenting ? `${displayName(state.presenter)} is presenting` : '';
  wrap.setAttribute('aria-label', mine ? 'You are presenting your screen' : `Screen shared by ${displayName(state.presenter ?? '')}`);
  const label = state.screenTrack ? 'Stop presenting' : state.canShare ? 'Present screen' : 'Presenting needs a computer';
  setToggle($('#toggle-screen'), Boolean(state.screenTrack), label);
  if (presenting && !mine) $('#screen-video').play().catch(() => {});
}

/** Sends your mic and the shared sound together, as one audio stream. */
async function startScreenAudio(screenAudio) {
  const AudioCtx = window.AudioContext ?? window.webkitAudioContext;
  if (!AudioCtx || !state.audioSender) return false;
  try {
    meter.ctx ??= new AudioCtx();
    const ctx = meter.ctx;
    await ctx.resume();
    const dest = ctx.createMediaStreamDestination();
    const shared = ctx.createMediaStreamSource(new MediaStream([screenAudio]));
    shared.connect(dest);
    state.screenMix = { dest, shared, mic: null, screenAudio };
    relinkMixMic(outgoingMic());
    await state.audioSender.replaceTrack(dest.stream.getAudioTracks()[0]);
    // Voice settings flatten music; give the sound more room while it is shared.
    await setAudioBitrate(96_000);
    return true;
  } catch (err) {
    console.warn('screen audio', err);
    stopScreenAudio();
    return false;
  }
}

/** Points the mix at a (new) mic. A muted mic track feeds silence, so muting still works. */
function relinkMixMic(track) {
  const mix = state.screenMix;
  if (!mix) return;
  mix.mic?.disconnect();
  mix.mic = null;
  if (track) {
    mix.mic = meter.ctx.createMediaStreamSource(new MediaStream([track]));
    mix.mic.connect(mix.dest);
  }
}

function stopScreenAudio() {
  const mix = state.screenMix;
  if (!mix) return;
  state.screenMix = null;
  mix.mic?.disconnect();
  mix.shared.disconnect();
  mix.screenAudio.stop();
  void state.audioSender?.replaceTrack(outgoingMic()).catch(() => {});
  void setAudioBitrate(null);
}

async function setAudioBitrate(bps) {
  const sender = state.audioSender;
  if (!sender?.getParameters) return;
  try {
    const params = sender.getParameters();
    if (!params.encodings?.length) return;
    if (bps) params.encodings[0].maxBitrate = bps;
    else delete params.encodings[0].maxBitrate;
    await sender.setParameters(params);
  } catch {
    /* a browser without per-sender bitrate keeps its default */
  }
}

async function startScreenShare() {
  if (!state.participantId || state.screenTrack) return;
  if (!state.canShare) {
    // Phone browsers do not let websites capture the screen; say so instead of failing quietly.
    toast(
      typeof navigator.mediaDevices?.getDisplayMedia === 'function'
        ? 'Reload the page to present your screen.'
        : 'Presenting needs a computer: phone and tablet browsers don’t let websites share the screen.',
    );
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 15, max: 30 } },
      // Tab or system sound, unprocessed: echo cancelling and noise suppression would mangle music.
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      systemAudio: 'include',
      // Sharing this very tab shows a hall of mirrors; keep it out of the picker.
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
    });
  } catch (err) {
    // Closing the picker is a choice, not an error.
    if (err?.name !== 'NotAllowedError' && err?.name !== 'AbortError') toast('Could not share your screen');
    return;
  }
  const track = stream.getVideoTracks()[0];
  if (!track || !state.participantId) {
    stream.getTracks().forEach((t) => t.stop());
    return;
  }
  // Text and slides stay sharp; motion is what gives way under a tight budget.
  track.contentHint = 'detail';
  track.addEventListener('ended', () => stopScreenShare());
  try {
    await state.screenSender.replaceTrack(track);
  } catch {
    track.stop();
    toast('Could not share your screen');
    return;
  }
  state.screenTrack = track;
  $('#screen-self').srcObject = new MediaStream([track]);
  const [screenAudio] = stream.getAudioTracks();
  const withSound = screenAudio ? await startScreenAudio(screenAudio) : false;
  send({ type: 'screen', on: true });
  renderScreen();
  toast(withSound ? 'Presenting your screen with its sound' : 'Presenting your screen');
}

/** Stops your share. `notify` is false when the server already knows (someone took over). */
function stopScreenShare(notify = true) {
  const track = state.screenTrack;
  if (!track) return;
  state.screenTrack = null;
  track.stop();
  stopScreenAudio();
  $('#screen-self').srcObject = null;
  void state.screenSender?.replaceTrack(null).catch(() => {});
  if (notify) send({ type: 'screen', on: false });
  renderScreen();
}

function toggleScreen() {
  if (state.screenTrack) stopScreenShare();
  else void startScreenShare();
}

function toggleHand() {
  if (!state.participantId) return;
  const raised = !presenceOf(state.participantId).handRaised;
  setToggle($('#raise-hand'), raised, raised ? 'Lower hand' : 'Raise hand', 'H');
  setPresence(state.participantId, { handRaised: raised });
  send({ type: 'hand', raised });
  renderTiles();
  renderPeople();
}

function mediaErrorText(err) {
  if (!navigator.mediaDevices) return 'Camera access needs HTTPS or localhost.';
  switch (err?.name) {
    case 'NotAllowedError':
      return 'Camera and microphone are blocked. Allow them in your browser’s site settings, then try again.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'That camera or microphone is not available on this device.';
    case 'NotReadableError':
      return 'Your camera or microphone is busy in another app. Close it, then try again.';
    default:
      return err?.message ?? String(err);
  }
}

let previewRequest = 0;

async function startPreview() {
  if (state.participantId) return;
  const request = ++previewRequest;
  $('#preview-message').hidden = true;
  if (!streamIsLive(state.localStream)) {
    try {
      if (!navigator.mediaDevices) throw new Error('insecure context');
      const stream = await openMedia();
      if (request !== previewRequest || state.participantId) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      state.localStream = stream;
    } catch (err) {
      if (request !== previewRequest) return;
      $('#preview-text').textContent = mediaErrorText(err);
      $('#preview-message').hidden = false;
      syncMediaButtons();
      renderPreview();
      void refreshDevices();
      return;
    }
  }
  await enhanceCamera();
  if (request !== previewRequest || state.participantId) return;
  for (const video of document.querySelectorAll('video.local-preview')) {
    video.srcObject = localView();
    video.play().catch(() => {});
  }
  const track = state.localStream.getVideoTracks()[0];
  track?.addEventListener('mute', renderPreview);
  track?.addEventListener('unmute', renderPreview);
  syncMediaButtons();
  renderPreview();
  startMeter(state.localStream);
  // Device labels are only readable after permission is granted.
  void refreshDevices();
}

function renderPreview() {
  const video = $('#preview');
  const name = form.querySelector('input[name=name]').value.trim();
  const live = hasPicture(video);
  $('#preview-wrap').classList.toggle('camera-off', !live);
  const avatar = $('#preview-avatar');
  avatar.classList.toggle('show', !live);
  avatar.style.setProperty('--avatar', avatarColor(name || '?'));
  avatar.querySelector('span').textContent = initials(name);
  const label = $('#preview-name');
  label.hidden = !name;
  label.textContent = name;
}

/** Releases the camera and mic outside the pre-join and settings pages. */
function stopPreview() {
  previewRequest++;
  stopMeter();
  releaseEnhancer();
  state.localStream?.getTracks().forEach((t) => t.stop());
  state.localStream = null;
  for (const video of document.querySelectorAll('video.local-preview')) video.srcObject = null;
  syncMediaButtons();
}

function showLeft(room, title, text) {
  stopPreview();
  $('#call').hidden = true;
  $('#views').hidden = false;
  $('#left-title').textContent = title;
  $('#left-text').textContent = text;
  $('#rejoin').onclick = () => navigate(`/${room}`);
  showView('left');
  document.title = 'Mirror';
}

function setReactionsOpen(open) {
  $('#reactions').hidden = !open;
  $('#react-toggle').setAttribute('aria-expanded', String(open));
}

function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    el.textContent = '';
  }, 3200);
}

async function copyInvite(room = state.roomId) {
  const url = new URL(`/${room ?? ''}`, location.origin);
  try {
    await navigator.clipboard.writeText(url.href);
    toast('Invite link copied');
  } catch {
    window.prompt('Copy this invite link', url.href);
  }
}

function leave() {
  const room = state.roomId;
  const minutes = Math.max(1, Math.round((Date.now() - state.joinedAt) / 60_000));
  send({ type: 'leave' });
  teardown();
  showLeft(room, 'You left the meeting', `You were in ${room} for ${minutes} minute${minutes === 1 ? '' : 's'}.`);
}

// ---------- recent rooms ----------

const RECENT_KEY = 'mirrorRecentRooms';

function rememberRoom(room) {
  let list = [];
  try {
    list = JSON.parse(readStore(RECENT_KEY) || '[]');
  } catch {
    list = [];
  }
  if (!Array.isArray(list)) list = [];
  list = [{ room, at: Date.now() }, ...list.filter((r) => r?.room !== room)].slice(0, 5);
  writeStore(RECENT_KEY, JSON.stringify(list));
}

// ---------- pages ----------

const ROOM_PATH = /^\/([A-Za-z0-9_-]{1,48})$/;
const VIEWS = ['home', 'prejoin', 'settings', 'left', 'signin', 'setup', 'invite', 'recordings', 'recording', 'meetings', 'meeting'];
/** Paths that are pages, not meeting codes. */
const RESERVED = new Set(['settings', 'admin', 'signin', 'setup', 'invite', 'recordings', 'meetings']);

/** Who is signed in; pages.js reads it as window.mirrorAuth. */
let auth = { user: null, setupNeeded: false, setupNeedsKey: false };

async function loadAuth() {
  try {
    const res = await fetch('/auth/me');
    if (res.ok) auth = await res.json();
  } catch {
    /* offline: treat as signed out */
  }
  window.mirrorAuth = auth;
}
let currentView = null;

function showView(view) {
  for (const name of VIEWS) $(`#view-${name}`).hidden = name !== view;
  if (currentView !== view) window.scrollTo(0, 0);
  currentView = view;
  $('.skip').setAttribute('href', `#view-${view}`);
  window.dispatchEvent(new CustomEvent('mirror:view', { detail: view }));
}

function navigate(path) {
  if (path !== `${location.pathname}${location.search}${location.hash}`) history.pushState(null, '', path);
  route();
}

let presenceTimer = 0;

function stopPresencePolling() {
  clearInterval(presenceTimer);
  presenceTimer = 0;
}

async function refreshPresence(room) {
  const el = $('#prejoin-presence');
  try {
    const res = await fetch(`/rooms/${encodeURIComponent(room)}`);
    if (!res.ok) throw new Error(String(res.status));
    const p = await res.json();
    if ($('#join-room').value !== room) return;
    const others = p.count - p.names.length;
    const names = others > 0 ? `${p.names.join(', ')} and ${others} more` : p.names.join(' and ').replace(/ and (?=.* and )/g, ', ');
    const waiting = !p.open && !auth.user;
    el.textContent = waiting
      ? 'Waiting for someone from the team to start this meeting'
      : p.count === 0
        ? 'No one else is here yet'
        : `${names} ${p.count === 1 ? 'is' : 'are'} in this meeting`;
    el.dataset.state = p.recording ? 'recording' : p.count ? 'live' : 'empty';
  } catch {
    el.textContent = '';
    delete el.dataset.state;
  }
}

function showPrejoin(room) {
  $('#join-room').value = room;
  $('#prejoin-code').textContent = room;
  $('#join-error').textContent = '';
  const nameInput = form.querySelector('input[name=name]');
  if (auth.user) nameInput.value = auth.user.name;
  else if (!nameInput.value) nameInput.value = readStore('mirrorName');
  $('#join-as').hidden = !auth.user;
  $('#join-as').textContent = auth.user ? `Joining as ${auth.user.email}.` : '';
  document.title = `${room} · Mirror`;
  showView('prejoin');
  renderPreview();
  void startPreview();
  void refreshPresence(room);
  stopPresencePolling();
  presenceTimer = setInterval(() => void refreshPresence(room), 5000);
  if (!nameInput.value) nameInput.focus();
}

function showAuthPage(view, title) {
  document.title = `${title} · Mirror`;
  stopPreview();
  showView(view);
  $(`#view-${view} input:not([type=hidden]):not([readonly])`)?.focus();
}

function route() {
  if (state.participantId) return;
  const path = location.pathname;
  const room = ROOM_PATH.exec(path)?.[1];
  stopPresencePolling();
  $('#views').hidden = false;
  $('#call').hidden = true;
  if (auth.setupNeeded) {
    if (path !== '/setup') history.replaceState(null, '', '/setup');
    showAuthPage('setup', 'Set up');
    return;
  }
  const invite = /^\/invite\/([A-Za-z0-9_-]+)$/.exec(path)?.[1];
  if (invite) {
    showAuthPage('invite', 'Create your account');
    window.dispatchEvent(new CustomEvent('mirror:invite', { detail: invite }));
    return;
  }
  // Meetings are open to guests; every other page needs an account.
  if (room && !RESERVED.has(room)) {
    showPrejoin(room);
    return;
  }
  if (!auth.user) {
    const next = path === '/signin' ? new URLSearchParams(location.search).get('next') : path;
    const query = next && next !== '/' && next.startsWith('/') ? `?next=${encodeURIComponent(next + location.hash)}` : '';
    if (`${path}${location.search}` !== `/signin${query}`) history.replaceState(null, '', `/signin${query}`);
    showAuthPage('signin', 'Sign in');
    return;
  }
  if (path === '/signin' || path === '/setup') {
    const next = new URLSearchParams(location.search).get('next');
    history.replaceState(null, '', next && next.startsWith('/') && !next.startsWith('//') ? next : '/');
    route();
    return;
  }
  if (path === '/meetings') {
    document.title = 'Meetings · Mirror';
    stopPreview();
    showView('meetings');
    return;
  }
  const meetingId = /^\/meetings\/([0-9a-f-]{36})$/.exec(path)?.[1];
  if (meetingId) {
    document.title = 'Meeting · Mirror';
    stopPreview();
    showView('meeting');
    window.dispatchEvent(new CustomEvent('mirror:meeting', { detail: meetingId }));
    return;
  }
  if (path === '/recordings') {
    document.title = 'Recordings · Mirror';
    stopPreview();
    showView('recordings');
    return;
  }
  const recording = /^\/recordings\/([A-Za-z0-9_-]+)$/.exec(path)?.[1];
  if (recording) {
    document.title = 'Recording · Mirror';
    stopPreview();
    showView('recording');
    window.dispatchEvent(new CustomEvent('mirror:recording', { detail: recording }));
    return;
  }
  if (path === '/settings') {
    document.title = 'Settings · Mirror';
    showView('settings');
    void startPreview();
    if (location.hash) document.querySelector(location.hash)?.scrollIntoView();
    return;
  }
  if (path !== '/') history.replaceState(null, '', '/');
  document.title = 'Mirror';
  stopPreview();
  showView('home');
}

// ---------- wiring ----------// ---------- wiring ----------

form.addEventListener('submit', (event) => {
  previewRequest++;
  void join(event);
});
$('#leave').onclick = leave;
$('#toggle-mic').onclick = toggleMic;
$('#preview-mic').onclick = toggleMic;
$('#toggle-cam').onclick = toggleCam;
$('#preview-cam').onclick = toggleCam;
$('#preview-retry').onclick = () => void startPreview();
$('#preview').addEventListener('resize', renderPreview);
$('#preview').addEventListener('loadeddata', renderPreview);
form.querySelector('input[name=name]').addEventListener('input', renderPreview);
$('#raise-hand').onclick = toggleHand;
for (const button of document.querySelectorAll('[data-noise]')) {
  button.addEventListener('click', () => {
    writeStore(NOISE_KEY, button.dataset.noise);
    void applyNoiseSettings();
  });
}
for (const toggle of document.querySelectorAll('.voice-isolation-toggle')) {
  toggle.addEventListener('change', () => {
    writeStore(ISOLATION_KEY, toggle.checked ? 'on' : 'off');
    void applyNoiseSettings();
  });
}
renderNoiseControls();
for (const toggle of document.querySelectorAll('.video-enhance-toggle')) {
  toggle.addEventListener('change', async () => {
    writeStore(ENHANCE_KEY, toggle.checked ? 'on' : 'off');
    renderEnhanceControls();
    await enhanceCamera();
    await showCamera();
  });
}
renderEnhanceControls();
$('#toggle-screen').onclick = toggleScreen;
$('#screen-stop').onclick = () => stopScreenShare();
// Full screen for the shared screen. iPhones only allow it on a video element, without our controls.
$('#screen-full').onclick = async () => {
  const wrap = $('#screen-wrap');
  const video = $('#screen-video');
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else if (wrap.requestFullscreen) {
      await wrap.requestFullscreen({ navigationUI: 'hide' });
      // Phones turn sideways for a landscape screen, where the browser allows it.
      await screen.orientation?.lock?.('landscape').catch(() => {});
    } else video.webkitEnterFullscreen?.();
  } catch {
    video.webkitEnterFullscreen?.();
  }
};
document.addEventListener('fullscreenchange', () => {
  const on = document.fullscreenElement === $('#screen-wrap');
  $('#screen-full').setAttribute('aria-pressed', String(on));
  $('#screen-full').setAttribute('aria-label', on ? 'Exit full screen' : 'Full screen');
  $('#screen-full').title = on ? 'Exit full screen' : 'Full screen';
  if (!on) screen.orientation?.unlock?.();
});
$('#toggle-record').onclick = toggleRecording;
$('#react-toggle').onclick = () => setReactionsOpen($('#reactions').hidden);
$('#reactions').addEventListener('click', (e) => {
  const button = e.target.closest('button[data-emoji]');
  if (!button || !state.participantId) return;
  send({ type: 'react', emoji: button.dataset.emoji });
  setReactionsOpen(false);
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('.reaction-wrap')) setReactionsOpen(false);
});
$('#toggle-people').onclick = () => togglePanel('people');
$('#toggle-chat').onclick = () => togglePanel('chat');
$('#close-side').onclick = () => setSideOpen(false);
$('#tab-people').onclick = () => setSideOpen(true, 'people');
$('#tab-chat').onclick = () => setSideOpen(true, 'chat', true);
$('#layout-grid').onclick = () => setLayout('grid');
$('#layout-speaker').onclick = () => setLayout('speaker');
$('#empty-copy').onclick = () => void copyInvite();
$('#copy-link').onclick = () => void copyInvite();
$('#open-devices').onclick = () => {
  void refreshDevices();
  $('#devices-dialog').showModal();
};
$('#open-shortcuts').onclick = () => $('#shortcuts-dialog').showModal();
for (const dialog of document.querySelectorAll('.modal')) {
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
}
for (const select of document.querySelectorAll('.device-select')) {
  select.addEventListener('change', () => void chooseDevice(select.dataset.kind, select.value));
}
navigator.mediaDevices?.addEventListener?.('devicechange', () => void refreshDevices());
$('#chat-form').addEventListener('submit', (event) => {
  event.preventDefault();
  sendChat();
});
$('#chat-input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    sendChat();
  }
});
$('#chat-input').addEventListener('input', fitChatInput);
$('#prev-page').onclick = () => {
  state.page = Math.max(0, state.page - 1);
  sendPrefs();
  renderPeople();
};
$('#next-page').onclick = () => {
  state.page += 1;
  sendPrefs();
  renderPeople();
};
document.addEventListener('visibilitychange', () => {
  if (state.participantId) sendPrefs();
});

const SHORTCUTS = {
  m: toggleMic,
  v: toggleCam,
  h: toggleHand,
  l: () => setLayout(state.layout === 'speaker' ? 'grid' : 'speaker'),
  p: () => togglePanel('people'),
  c: () => togglePanel('chat'),
  '?': () => $('#shortcuts-dialog').showModal(),
};

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#reactions').hidden) {
    setReactionsOpen(false);
    $('#react-toggle').focus();
    return;
  }
  if (!state.participantId || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
  if (e.target.closest?.('input, textarea, select, [contenteditable]')) return;
  if (document.querySelector('#call dialog[open]')) return;
  const action = SHORTCUTS[e.key.toLowerCase()] ?? SHORTCUTS[e.key];
  if (!action) return;
  e.preventDefault();
  action();
});

// Old invite links used ?room=; today a meeting lives at /<code>.
const legacyRoom = new URLSearchParams(location.search).get('room');
if (legacyRoom && /^[A-Za-z0-9_-]{1,48}$/.test(legacyRoom)) history.replaceState(null, '', `/${legacyRoom}`);
const savedName = readStore('mirrorName');
if (savedName) form.querySelector('input[name=name]').value = savedName;

document.addEventListener('click', (event) => {
  const link = event.target.closest?.('a[data-link]');
  if (!link || event.defaultPrevented || event.button !== 0) return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const url = new URL(link.href);
  if (url.origin !== location.origin) return;
  event.preventDefault();
  navigate(`${url.pathname}${url.search}${url.hash}`);
});
window.addEventListener('popstate', () => route());
window.addEventListener('mirror:navigate', (event) => navigate(event.detail));
$('#prejoin-copy').onclick = () => void copyInvite($('#join-room').value);

// pages.js announces sign-in, sign-up, sign-out, and profile changes.
window.addEventListener('mirror:auth', (event) => {
  auth = { ...auth, ...event.detail.auth };
  window.mirrorAuth = auth;
  if (event.detail.next !== undefined) navigate(event.detail.next);
});

syncMediaButtons();
await loadAuth();
route();

// Read-only hooks for scripts/e2e.ts.
window.mirrorDebug = {
  get participantId() {
    return state.participantId;
  },
  get slots() {
    return { video: [...state.videoSlots], audio: [...state.audioSlots] };
  },
  get connectionState() {
    return state.pc?.connectionState ?? 'none';
  },
  get camera() {
    return { spatial: state.spatial, vp9: state.vp9, unsupported: state.spatialUnsupported, retryAt: state.spatialRetryAt, encoding: state.videoSender?.getParameters().encodings[0] };
  },
  /** Total audio energy received on every audio receiver so far. */
  async audioEnergy() {
    if (!state.pc) return 0;
    let total = 0;
    (await state.pc.getStats()).forEach((s) => {
      if (s.type === 'inbound-rtp' && s.kind === 'audio') total += s.totalAudioEnergy ?? 0;
    });
    return total;
  },
  get noise() {
    const sent = state.audioSender?.track ?? null;
    return { mode: noiseMode(), model: denoise.track ? denoise.model : null, sendingProcessed: Boolean(sent && sent === denoise.track), isolation: voiceIsolationOn() };
  },
  /** The camera track the call is sending is live (enhanced or not). */
  get sendingCamera() {
    return state.videoSender?.track?.readyState === 'live';
  },
  get enhancer() {
    const sent = state.videoSender?.track ?? null;
    return {
      on: enhanceOn(),
      slow: enhance.slow,
      sendingEnhanced: Boolean(sent && sent === enhance.pipe?.track),
      ...(enhance.pipe?.stats() ?? {}),
    };
  },
  get remoteSdp() {
    return state.pc?.remoteDescription?.sdp ?? '';
  },
  /** Sender reports received per incoming stream (A/V sync needs them on both kinds). */
  async senderReports() {
    if (!state.pc) return [];
    const report = await state.pc.getStats();
    const out = [];
    report.forEach((s) => {
      if (s.type === 'remote-outbound-rtp') out.push({ kind: s.kind, ssrc: s.ssrc, reports: s.reportsSent ?? 0 });
    });
    return out;
  },
  get iceState() {
    return state.pc?.iceConnectionState ?? 'none';
  },
  async transports() {
    if (!state.pc) return [];
    const report = await state.pc.getStats();
    const out = [];
    report.forEach((s) => {
      if (s.type === 'candidate-pair' || s.type === 'transport' || s.type === 'local-candidate' || s.type === 'remote-candidate') {
        out.push(s);
      }
    });
    return out;
  },
  async inbound() {
    if (!state.pc) return [];
    const report = await state.pc.getStats();
    const out = [];
    report.forEach((s) => {
      if (s.type === 'inbound-rtp') {
        out.push({
          kind: s.kind,
          mid: s.mid,
          packets: s.packetsReceived ?? 0,
          lost: s.packetsLost ?? 0,
          bytes: s.bytesReceived ?? 0,
          framesDecoded: s.framesDecoded ?? 0,
          fps: s.framesPerSecond ?? 0,
          width: s.frameWidth ?? 0,
          height: s.frameHeight ?? 0,
          freezes: s.freezeCount ?? 0,
          frozenMs: Math.round((s.totalFreezesDuration ?? 0) * 1000),
          pauses: s.pauseCount ?? 0,
          pausedMs: Math.round((s.totalPausesDuration ?? 0) * 1000),
        });
      }
    });
    return out;
  },
  async outboundVideo() {
    if (!state.pc) return [];
    const report = await state.pc.getStats();
    const out = [];
    report.forEach((s) => {
      if (s.type === 'outbound-rtp' && s.kind === 'video') {
        out.push({ mode: s.scalabilityMode, width: s.frameWidth, sent: s.framesSent, encoded: s.framesEncoded, limit: s.qualityLimitationReason, impl: s.encoderImplementation, bytes: s.bytesSent });
      }
    });
    return { out, params: state.videoSender?.getParameters().encodings };
  },
  async outbound() {
    if (!state.pc) return [];
    const report = await state.pc.getStats();
    const out = [];
    report.forEach((s) => {
      if (s.type === 'outbound-rtp') {
        out.push({ kind: s.kind, packets: s.packetsSent ?? 0, codec: s.codecId, scalability: s.scalabilityMode });
      }
    });
    return out;
  },
};
