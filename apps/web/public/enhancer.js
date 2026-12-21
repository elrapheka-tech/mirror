// SPDX-License-Identifier: Apache-2.0
// Camera enhancement on this device's GPU, before the picture is encoded: grain and colour
// noise removed, dim rooms lifted, and detail sharpened. Cleaning up before the encoder also
// means it spends its bits on the face instead of on noise, so the picture others receive is
// clearer at the same bitrate.
//
// Three WebGL2 passes per frame:
// 1. denoise: an edge-preserving blur (strong on colour, light on brightness), blended with the
//    previous cleaned frame wherever the scene is still, so grain averages out over time without
//    smearing anything that moves;
// 2. exposure: a few times a second, the frame's average brightness sets a gentle lift for
//    underexposed scenes, applied with a curve that never clips highlights;
// 3. sharpen: contrast-adaptive sharpening, which adds more where detail is soft and less where
//    edges are already strong, so it does not ring or bring the noise back.
//
// Chrome and Edge run it on the camera's frames directly (MediaStreamTrackProcessor). Other
// browsers draw the camera into a canvas and capture that.

const VERTEX = `#version 300 es
out vec2 uv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  uv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const COMMON = `#version 300 es
precision highp float;
in vec2 uv;
out vec4 color;
const vec3 LUMA = vec3(0.299, 0.587, 0.114);
vec3 toYcc(vec3 c) { float y = dot(c, LUMA); return vec3(y, (c.b - y) * 0.565, (c.r - y) * 0.713); }
vec3 toRgb(vec3 v) { return vec3(v.x + 1.403 * v.z, v.x - 0.344 * v.y - 0.714 * v.z, v.x + 1.770 * v.y); }
`;

const DENOISE = `${COMMON}
uniform sampler2D cur;
uniform sampler2D prev;
uniform vec2 texel;
uniform float strength; // 0..1, how much grain to remove
uniform float history;  // weight of the previous frame where nothing moves; 0 after a reset
uniform float motion;   // a brightness change this large counts as movement

// Average brightness of a 4x4 block, in four bilinear taps. Grain averages out over a block
// while real movement does not, which is how the two are told apart.
float block(sampler2D t, vec2 at) {
  vec2 h = texel;
  return dot(texture(t, at + vec2(-h.x, -h.y)).rgb + texture(t, at + vec2(h.x, -h.y)).rgb +
             texture(t, at + vec2(-h.x, h.y)).rgb + texture(t, at + vec2(h.x, h.y)).rgb, LUMA) * 0.25;
}

void main() {
  vec3 c = toYcc(texture(cur, uv).rgb);
  // Cross-bilateral: neighbours count only as far as their brightness matches, so edges stay.
  float range = 0.025 + 0.05 * strength;
  vec3 sum = vec3(0.0);
  float weights = 0.0;
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      vec3 s = toYcc(texture(cur, uv + vec2(i, j) * texel * 1.5).rgb);
      float d = s.x - c.x;
      float w = exp(-d * d / (2.0 * range * range)) * (i == 0 && j == 0 ? 1.0 : 0.7);
      sum += s * w;
      weights += w;
    }
  }
  vec3 smooth_ = sum / weights;
  // Colour noise is blotchy and carries no detail; brightness keeps most of its own texture.
  vec3 spatial = vec3(mix(c.x, smooth_.x, 0.6 * strength), smooth_.yz);

  vec3 p = toYcc(texture(prev, uv).rgb);
  float moved = abs(block(cur, uv) - block(prev, uv));
  float still = 1.0 - smoothstep(motion * 0.5, motion, moved);
  color = vec4(clamp(toRgb(mix(spatial, p, history * still)), 0.0, 1.0), 1.0);
}`;

const FINISH = `${COMMON}
uniform sampler2D src;
uniform vec2 texel;
uniform float sharpness; // 0..1
uniform float amount;    // 0 leaves the picture untouched
uniform float gain;      // exposure lift, 1 = none

vec3 at(int x, int y) { return texture(src, uv + vec2(x, y) * texel).rgb; }

void main() {
  vec3 a = at(-1, -1), b = at(0, -1), c = at(1, -1);
  vec3 d = at(-1, 0), e = at(0, 0), f = at(1, 0);
  vec3 g = at(-1, 1), h = at(0, 1), i = at(1, 1);
  // Contrast-adaptive sharpening (after AMD FidelityFX CAS).
  vec3 lo = min(min(min(d, e), min(f, b)), h);
  vec3 hi = max(max(max(d, e), max(f, b)), h);
  lo += min(lo, min(min(a, c), min(g, i)));
  hi += max(hi, max(max(a, c), max(g, i)));
  vec3 amp = sqrt(clamp(min(lo, 2.0 - hi) / max(hi, vec3(1e-4)), 0.0, 1.0));
  vec3 w = amp * (-amount / mix(8.0, 5.0, sharpness));
  vec3 rgb = clamp((b * w + d * w + f * w + h * w + e) / (1.0 + 4.0 * w), 0.0, 1.0);
  // Lift shadows and midtones; white stays white, so nothing clips.
  float y = dot(rgb, LUMA);
  float lifted = gain * y / (1.0 + (gain - 1.0) * y);
  if (y > 1e-4) rgb = clamp(rgb * (lifted / y), 0.0, 1.0);
  color = vec4(rgb, 1.0);
}`;

const SETTINGS = {
  sharpness: 0.35,
  /** Average brightness that dim scenes are lifted towards, and the most they are lifted. */
  targetBrightness: 0.42,
  maxGain: 1.8,
  /** Frames between brightness measurements. */
  measureEvery: 8,
  /** Average work per frame above this, for three seconds, means the device is too slow. */
  slowMs: 28,
  /** Frames not judged while shaders compile and the GPU warms up. */
  warmupFrames: 24,
};

let support = null;

/** Whether this browser can run the enhancer at all. */
export function canEnhanceVideo() {
  if (support === null) {
    try {
      const gl = document.createElement('canvas').getContext('webgl2');
      support = Boolean(gl);
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
    } catch {
      support = false;
    }
  }
  return support;
}

function compile(gl, fragment) {
  const program = gl.createProgram();
  for (const [type, source] of [
    [gl.VERTEX_SHADER, VERTEX],
    [gl.FRAGMENT_SHADER, fragment],
  ]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
      throw new Error(gl.getShaderInfoLog(shader) ?? 'shader');
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS))
    throw new Error(gl.getProgramInfoLog(program) ?? 'link');
  const uniforms = {};
  const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
  for (let n = 0; n < count; n++) {
    const { name } = gl.getActiveUniform(program, n);
    uniforms[name] = gl.getUniformLocation(program, name);
  }
  return { program, uniforms };
}

function texture(gl) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return t;
}

/** The GL side: owns the canvas, draws one frame at a time from any image source. */
function createRenderer(canvas) {
  const gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: false,
    powerPreference: 'low-power',
    desynchronized: true,
  });
  if (!gl) throw new Error('WebGL2 is not available');
  const denoise = compile(gl, DENOISE);
  const finish = compile(gl, FINISH);
  gl.bindVertexArray(gl.createVertexArray());
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);

  const source = texture(gl);
  const history = [texture(gl), texture(gl)];
  const targets = history.map((t) => {
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    return fb;
  });
  // Brightness is measured on a thumbnail on the CPU: reading anything back from the GPU would
  // make it wait.
  const thumb = new OffscreenCanvas(32, 18).getContext('2d', { willReadFrequently: true });
  let width = 0;
  let height = 0;
  let latest = 0; // which history texture holds the last cleaned frame
  let fresh = true; // no usable history yet
  let frames = 0;
  let gain = 1;
  let brightness = null;

  function resize(w, h) {
    width = canvas.width = w;
    height = canvas.height = h;
    for (const t of history) {
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
    fresh = true;
  }

  /** Moves the exposure lift towards what this frame's average brightness calls for. */
  function measure(image) {
    thumb.drawImage(image, 0, 0, 32, 18);
    const px = thumb.getImageData(0, 0, 32, 18).data;
    let sum = 0;
    for (let i = 0; i < px.length; i += 4)
      sum += 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
    brightness = sum / (px.length / 4) / 255;
    // The gain that maps this brightness onto the target through the lift curve; never darker.
    const m = Math.min(Math.max(brightness, 0.02), 0.98);
    const t = SETTINGS.targetBrightness;
    const want = Math.min(Math.max((t * (1 - m)) / (m * (1 - t)), 1), SETTINGS.maxGain);
    gain += (want - gain) * 0.15;
  }

  function pass({ program, uniforms }, values) {
    gl.useProgram(program);
    let unit = 0;
    for (const [name, value] of Object.entries(values)) {
      const loc = uniforms[name];
      if (loc == null) continue;
      if (value instanceof WebGLTexture) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, value);
        gl.uniform1i(loc, unit++);
      } else if (Array.isArray(value)) gl.uniform2f(loc, value[0], value[1]);
      else gl.uniform1f(loc, value);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** Draws one camera frame to the canvas; with enhance off, a plain copy. */
  function draw(image, w, h, enhance) {
    if (w !== width || h !== height) resize(w, h);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, source);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    gl.viewport(0, 0, w, h);
    const texel = [1 / w, 1 / h];
    if (!enhance) {
      fresh = true;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      pass(finish, { src: source, texel, sharpness: 0, amount: 0, gain: 1 });
      return;
    }
    if (frames++ % SETTINGS.measureEvery === 0) measure(image);
    // Lifting a dim picture lifts its noise too, so clean harder the more it is lifted.
    const lift = (gain - 1) / (SETTINGS.maxGain - 1);
    const next = 1 - latest;
    gl.bindFramebuffer(gl.FRAMEBUFFER, targets[next]);
    pass(denoise, {
      cur: source,
      prev: history[latest],
      texel,
      strength: 0.55 + 0.45 * lift,
      history: fresh ? 0 : 0.65 + 0.15 * lift,
      motion: 0.05,
    });
    latest = next;
    fresh = false;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    // Sharpening a lifted picture would sharpen the grain that is left; ease off as it lifts.
    pass(finish, {
      src: history[latest],
      texel,
      sharpness: SETTINGS.sharpness,
      amount: 1 - 0.5 * lift,
      gain,
    });
  }

  return {
    draw,
    get gain() {
      return gain;
    },
    get brightness() {
      return brightness;
    },
    lose() {
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    },
  };
}

/** Running average of the work per frame; calls back once if it stays over budget. */
function costWatch(onSlow) {
  let average = 0;
  let overSince = 0;
  let fired = false;
  let seen = 0;
  return {
    add(ms) {
      if (++seen <= SETTINGS.warmupFrames) return;
      average = average ? average * 0.9 + ms * 0.1 : ms;
      const now = performance.now();
      if (average <= SETTINGS.slowMs) overSince = 0;
      else if (!overSince) overSince = now;
      else if (!fired && now - overSince > 3000) {
        fired = true;
        onSlow?.();
      }
    },
    get ms() {
      return average;
    },
  };
}

/**
 * Starts enhancing a camera track. Returns { track, source, path, stop, stats }: `track` is the
 * enhanced picture, which follows the camera's size changes and ends when the camera does.
 * Turning the camera track off pauses the work. `onSlow` is called if this device cannot keep up.
 */
export async function enhanceVideo(raw, { onSlow } = {}) {
  if (!canEnhanceVideo()) throw new Error('WebGL2 is not available');
  const direct =
    typeof MediaStreamTrackProcessor === 'function' &&
    typeof MediaStreamTrackGenerator === 'function';
  return direct ? enhanceFrames(raw, onSlow) : enhanceCanvas(raw, onSlow);
}

function stats(path, renderer, cost, counts) {
  return () => ({
    path,
    frames: counts.frames,
    msPerFrame: Math.round(cost.ms * 10) / 10,
    gain: Math.round(renderer.gain * 100) / 100,
    brightness: renderer.brightness == null ? null : Math.round(renderer.brightness * 100) / 100,
  });
}

/** Chrome and Edge: read each camera frame, draw it, hand the result on as a new frame. */
function enhanceFrames(raw, onSlow) {
  const canvas = new OffscreenCanvas(2, 2);
  const renderer = createRenderer(canvas);
  const processor = new MediaStreamTrackProcessor({ track: raw, maxBufferSize: 2 });
  const generator = new MediaStreamTrackGenerator({ kind: 'video' });
  generator.enabled = raw.enabled;
  const reader = processor.readable.getReader();
  const writer = generator.writable.getWriter();
  const counts = { frames: 0 };
  let stopped = false;
  let slow = false;
  const cost = costWatch(() => {
    slow = true;
    onSlow?.();
  });

  void (async () => {
    try {
      for (;;) {
        const { value: frame, done } = await reader.read();
        if (done || stopped) {
          frame?.close();
          break;
        }
        let out = frame;
        // A camera that is off delivers black frames; pass those on without work.
        if (raw.enabled) {
          const start = performance.now();
          renderer.draw(frame, frame.displayWidth, frame.displayHeight, !slow);
          out = new VideoFrame(canvas, {
            timestamp: frame.timestamp,
            duration: frame.duration ?? undefined,
          });
          frame.close();
          cost.add(performance.now() - start);
          counts.frames++;
        }
        await writer.write(out);
      }
    } catch (err) {
      if (!stopped) console.warn('video enhancement stopped', err);
    } finally {
      reader.cancel().catch(() => {});
      writer.close().catch(() => {});
      renderer.lose();
    }
  })();

  return {
    track: generator,
    source: raw,
    path: 'frames',
    stop() {
      stopped = true;
      generator.stop();
      reader.cancel().catch(() => {});
    },
    stats: stats('frames', renderer, cost, counts),
  };
}

/** Other browsers: play the camera in a hidden video, draw each new frame, capture the canvas. */
async function enhanceCanvas(raw, onSlow) {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.srcObject = new MediaStream([raw]);
  await video.play();
  const canvas = document.createElement('canvas');
  const renderer = createRenderer(canvas);
  const track = canvas.captureStream().getVideoTracks()[0];
  track.enabled = raw.enabled;
  const counts = { frames: 0 };
  let stopped = false;
  let slow = false;
  let timer = 0;
  const cost = costWatch(() => {
    slow = true;
    onSlow?.();
  });
  const byFrame = typeof video.requestVideoFrameCallback === 'function';

  const tick = () => {
    if (stopped) return;
    if (raw.enabled && video.videoWidth) {
      const start = performance.now();
      renderer.draw(video, video.videoWidth, video.videoHeight, !slow);
      cost.add(performance.now() - start);
      counts.frames++;
    }
    if (byFrame) video.requestVideoFrameCallback(tick);
  };
  if (byFrame) video.requestVideoFrameCallback(tick);
  else timer = setInterval(tick, 1000 / 30);

  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    track.stop();
    video.srcObject = null;
    renderer.lose();
  }
  raw.addEventListener('ended', stop);

  return {
    track,
    source: raw,
    path: 'canvas',
    stop,
    stats: stats('canvas', renderer, cost, counts),
  };
}
