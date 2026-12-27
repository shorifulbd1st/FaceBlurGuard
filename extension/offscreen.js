// Face Blur Guard - offscreen document.
// Loads the AI model ONCE for all tabs, finds faces, and returns a copy of the
// image with only the qualifying faces blurred. Nothing here talks to any
// server except to download the image itself from the site that hosts it.

import { Human } from './lib/human.esm.js';
import { FACE_INPUT, loadFairFace } from './fairface.js';

// ---------------------------------------------------------------- settings --
// maleScore goes from -1 (surely female) to 1 (surely male). A face is left
// alone only if its score is at least this high. Tuned with labelled photos.
const MALE_SKIP_SCORE_NORMAL = 0.5;
const MALE_SKIP_SCORE_STRICT = 0.95;
// Females under 10 are not blurred: chance (0..1) that the face is under 10.
const CHILD_SKIP_SCORE = 0.5;

const DETECT_MAX_SIZE = 640; // image is shrunk to this before detection
const OUTPUT_MAX_SIZE = 1600; // blurred copy is never larger than this
const MIN_FACE_PX = 12; // smaller faces are ignored (original image pixels)
const MAX_FACES = 20;
const FACE_BATCH = 4; // age and gender are estimated for this many faces at once
// Below this score "faces" are mostly trees, clouds or the back of a head.
const MIN_DETECT_SCORE = 0.5;

// Second look for small faces (group photos): the AI sees the image at only
// 256x256, so larger images are also checked in overlapping square tiles.
const TILE_MIN_IMAGE = 500; // only for images at least this large (longest side)
const TILE_FRACTION = 0.55; // tile side as a fraction of the longest side
const TILE_SKIP_FACE = 0.22; // not needed if a face this large was already found
const SAME_FACE_OVERLAP = 0.3;

// Size of the square cut out for the age and gender model, relative to the face.
const FACE_CROP = 1.35;
// Human returns a face box that is already enlarged by this factor.
const DETECTOR_BOX_SCALE = 1.4;
// Ellipse size relative to the tight face (eyebrows-to-chin) size.
const ELLIPSE_WIDTH = 1.35;
const ELLIPSE_HEIGHT = 1.5;
// Blur radius as a fraction of the face width.
const BLUR_FACTOR = { low: 0.16, medium: 0.24, high: 0.36 };
const MIN_BLUR_PX = 4;

const JPEG_QUALITY = 0.9;
const CACHE_MAX_ENTRIES = 100;
const CACHE_MAX_CHARS = 60e6; // also cap the total size of cached images
const FETCH_TIMEOUT_MS = 12000;
const DETECT_TIMEOUT_MS = 20000;
const MAX_IMAGE_BYTES = 40e6;

// ---------------------------------------------------------------- AI model --
const humanConfig = {
  modelBasePath: chrome.runtime.getURL('models/'),
  wasmPath: chrome.runtime.getURL('lib/'), // never used, but must not be a CDN
  cacheModels: false, // the models are already local files
  cacheSensitivity: 0, // MANDATORY: every call is a different image
  warmup: 'none',
  debug: false,
  filter: { enabled: false },
  gesture: { enabled: false },
  body: { enabled: false },
  hand: { enabled: false },
  object: { enabled: false },
  segmentation: { enabled: false },
  face: {
    enabled: true,
    detector: {
      modelPath: 'blazeface.json',
      rotation: false,
      maxDetected: MAX_FACES,
      minConfidence: MIN_DETECT_SCORE,
      scale: DETECTOR_BOX_SCALE,
      skipFrames: 0,
      skipTime: 0,
    },
    mesh: { enabled: false },
    attention: { enabled: false },
    iris: { enabled: false },
    emotion: { enabled: false },
    antispoof: { enabled: false },
    liveness: { enabled: false },
    description: { enabled: false }, // we use the more accurate FairFace model
  },
};

let humanPromise = null;
let runFairFace = null;

function getHuman() {
  humanPromise ??= createHuman().catch((err) => {
    humanPromise = null; // allow another attempt with the next image
    throw err;
  });
  return humanPromise;
}

async function createHuman() {
  for (const backend of ['humangl', 'webgl', 'cpu']) {
    try {
      const human = new Human({ ...humanConfig, backend });
      human.env.initial = true; // makes the library reload models for this backend
      await withTimeout(human.load(), 60000, 'model load');
      if (human.tf.getBackend() !== backend) throw new Error(`backend ${backend} is not available`);
      const loaded = human.models.loaded();
      if (!loaded.includes('blazeface')) throw new Error(`models missing, loaded: ${loaded}`);
      runFairFace = await withTimeout(loadFairFace(human.tf, humanConfig.modelBasePath), 60000, 'model load');
      // Test run. Also prepares the GPU, which makes the first real image faster.
      const [blank] = newCanvas(DETECT_MAX_SIZE, DETECT_MAX_SIZE);
      await withTimeout(human.detect(blank), 60000, 'test run');
      const face = { cx: 320, cy: 320, size: 200 };
      await withTimeout(describeFaces(human, blank, [face]), 60000, 'test run');
      await withTimeout(describeFaces(human, blank, [face, face]), 60000, 'test run');
      console.info('[FaceBlurGuard] AI ready, backend:', backend);
      return human;
    } catch (err) {
      console.warn('[FaceBlurGuard] backend failed:', backend, err);
    }
  }
  throw new Error('no working AI backend');
}

// human.detect() never settles if something throws inside it, so every call
// needs a time limit. Otherwise one bad image would block the queue forever.
function withTimeout(promise, ms, what) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// --------------------------------------------------------------- detection --
function newCanvas(width, height) {
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(width)), Math.max(1, Math.round(height)));
  return [canvas, canvas.getContext('2d')];
}

// Finds faces in one square region of the bitmap. Results are in bitmap pixels.
// The region is drawn on a SQUARE canvas because the model wants a square input
// and squeezing the image would distort the faces.
async function detectRegion(human, bitmap, region) {
  const side = DETECT_MAX_SIZE; // always the same, so the GPU programs are reused
  const scale = side / region.size;
  const [canvas, ctx] = newCanvas(side, side);
  ctx.fillStyle = '#808080';
  ctx.fillRect(0, 0, side, side);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, -region.x * scale, -region.y * scale, bitmap.width * scale, bitmap.height * scale);

  const result = await withTimeout(human.detect(canvas), DETECT_TIMEOUT_MS, 'detection');
  if (result.error) throw new Error(result.error);
  return result.face.map((face) => {
    // boxRaw is 0..1 of the canvas and, unlike box, not cut at the borders.
    const [x, y, w, h] = face.boxRaw;
    return {
      cx: region.x + (x + w / 2) * region.size,
      cy: region.y + (y + h / 2) * region.size,
      size: (Math.max(w, h) * region.size) / DETECTOR_BOX_SCALE,
      score: face.score,
    };
  });
}

// Adds maleScore and childScore to all faces. Each face is cut out of the
// original image, so small faces keep all their detail.
async function describeFaces(human, bitmap, faces) {
  const described = [];
  for (let i = 0; i < faces.length; i += FACE_BATCH) {
    described.push(...(await describeBatch(human, bitmap, faces.slice(i, i + FACE_BATCH))));
  }
  return described;
}

async function describeBatch(human, bitmap, faces) {
  // The GPU needs time to prepare for each new batch size, so use only two.
  const batch = faces.length === 1 ? 1 : FACE_BATCH;
  const { tf } = human;
  const side = FACE_INPUT;
  const [canvas, ctx] = newCanvas(side, side * batch); // faces below each other
  ctx.imageSmoothingQuality = 'high';
  faces.forEach((face, i) => {
    const crop = face.size * FACE_CROP;
    const scale = side / crop;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, i * side, side, side);
    ctx.clip();
    ctx.translate(0, i * side);
    ctx.scale(scale, scale);
    ctx.drawImage(bitmap, crop / 2 - face.cx, crop / 2 - face.cy);
    ctx.restore();
  });

  const output = tf.tidy(() => {
    const pixels = tf.cast(tf.browser.fromPixels(canvas), 'float32');
    return runFairFace(tf.reshape(pixels, [batch, side, side, 3]));
  });
  try {
    const values = await output.data();
    return faces.map((face, i) => {
      const [male, female, ...ages] = values.subarray(i * 11, (i + 1) * 11);
      const chances = ages.map(Math.exp); // groups: 0-2, 3-9, 10-19, 20-29, ...
      const total = chances.reduce((a, b) => a + b);
      return { ...face, maleScore: Math.tanh((male - female) / 2), childScore: (chances[0] + chances[1]) / total };
    });
  } finally {
    output.dispose();
  }
}

// Start positions of tiles that together cover "length" completely.
function tileStarts(length, tile) {
  if (length <= tile) return [(length - tile) / 2];
  const count = Math.ceil(length / tile);
  return Array.from({ length: count }, (_, i) => (i * (length - tile)) / (count - 1));
}

// How much two face boxes overlap: 0 = not at all, 1 = the smaller is fully covered.
function overlap(a, b) {
  const side = (ca, cb) => Math.min(ca + a.size / 2, cb + b.size / 2) - Math.max(ca - a.size / 2, cb - b.size / 2);
  return (Math.max(0, side(a.cx, b.cx)) * Math.max(0, side(a.cy, b.cy))) / Math.min(a.size, b.size) ** 2;
}

async function detectFaces(bitmap) {
  const human = await getHuman();
  const { width, height } = bitmap;
  const size = Math.max(width, height);
  const found = await detectRegion(human, bitmap, { x: (width - size) / 2, y: (height - size) / 2, size });

  if (size >= TILE_MIN_IMAGE && !found.some((face) => face.size > size * TILE_SKIP_FACE)) {
    const tile = size * TILE_FRACTION;
    for (const y of tileStarts(height, tile)) {
      for (const x of tileStarts(width, tile)) {
        found.push(...(await detectRegion(human, bitmap, { x, y, size: tile })));
      }
    }
  }

  // The same face can be found several times: keep the most certain result.
  // MAX_FACES per tile already limits the total.
  const faces = [];
  for (const face of found.sort((a, b) => b.score - a.score)) {
    if (face.size >= MIN_FACE_PX && !faces.some((other) => overlap(face, other) > SAME_FACE_OVERLAP)) faces.push(face);
  }
  return withTimeout(describeFaces(human, bitmap, faces), DETECT_TIMEOUT_MS, 'age and gender');
}

function shouldBlur({ maleScore, childScore }, strict) {
  if (childScore >= CHILD_SKIP_SCORE) return false;
  // Written so that an unknown score (NaN) means "blur".
  return !(maleScore >= (strict ? MALE_SKIP_SCORE_STRICT : MALE_SKIP_SCORE_NORMAL));
}

// ---------------------------------------------------------------- blurring --
function blurFace(ctx, source, face, strength) {
  const rx = (face.size * ELLIPSE_WIDTH) / 2;
  const ry = (face.size * ELLIPSE_HEIGHT) / 2;
  const blur = Math.max(MIN_BLUR_PX, face.size * (BLUR_FACTOR[strength] ?? BLUR_FACTOR.medium));

  // Area to redraw: the ellipse plus a margin, so the blur has real pixels to mix.
  const margin = blur * 2;
  const x0 = Math.max(0, Math.floor(face.cx - rx - margin));
  const y0 = Math.max(0, Math.floor(face.cy - ry - margin));
  const x1 = Math.min(source.width, Math.ceil(face.cx + rx + margin));
  const y1 = Math.min(source.height, Math.ceil(face.cy + ry + margin));
  const w = x1 - x0;
  const h = y1 - y0;
  if (w < 1 || h < 1) return;

  // A tiny copy of the area. Scaled back up it is a solid, detail-free base.
  // Without it, blur near the image border is half transparent and the real
  // face would shine through.
  const cell = Math.max(2, blur);
  const [tiny, tinyCtx] = newCanvas(Math.ceil(w / cell), Math.ceil(h / cell));
  tinyCtx.imageSmoothingQuality = 'high';
  tinyCtx.drawImage(source, x0, y0, w, h, 0, 0, tiny.width, tiny.height);

  ctx.save();
  ctx.beginPath();
  ctx.ellipse(face.cx, face.cy, rx, ry, 0, 0, Math.PI * 2);
  ctx.clip();
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(tiny, x0, y0, w, h);
  ctx.filter = `blur(${blur}px)`;
  ctx.drawImage(source, x0, y0, w, h, x0, y0, w, h);
  ctx.restore();
}

function hasTransparency(ctx, width, height) {
  const { data } = ctx.getImageData(0, 0, width, height);
  for (let i = 3; i < data.length; i += 4) if (data[i] < 255) return true;
  return false;
}

async function renderBlurred(bitmap, faces, strength, mimeType) {
  const scale = Math.min(1, OUTPUT_MAX_SIZE / Math.max(bitmap.width, bitmap.height));
  const [source, sourceCtx] = newCanvas(bitmap.width * scale, bitmap.height * scale);
  sourceCtx.imageSmoothingQuality = 'high';
  sourceCtx.drawImage(bitmap, 0, 0, source.width, source.height);
  const [output, ctx] = newCanvas(source.width, source.height);
  ctx.drawImage(source, 0, 0);
  for (const face of faces) {
    blurFace(ctx, source, { ...face, cx: face.cx * scale, cy: face.cy * scale, size: face.size * scale }, strength);
  }
  // JPEG has no transparency (it would turn black), so use WebP when needed.
  const transparent = mimeType !== 'image/jpeg' && hasTransparency(sourceCtx, source.width, source.height);
  const blob = await output.convertToBlob({ type: transparent ? 'image/webp' : 'image/jpeg', quality: JPEG_QUALITY });
  return blobToDataUrl(blob);
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

// ------------------------------------------------------------- downloading --
async function download(url, credentials) {
  const response = await fetch(url, { credentials, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const blob = await response.blob();
  if (blob.size > MAX_IMAGE_BYTES) throw new Error('image too large');
  if (/^(text\/|application\/json)/.test(blob.type)) throw new Error(`not an image: ${blob.type}`);
  return blob;
}

// The blurred copy is put into the web page, where the page's own scripts can
// read its pixels. So an image from ANOTHER site is fetched without cookies: a
// page must not be able to read somebody's private photo through us. When only
// a request with cookies works, "isPrivate" is set and no pixels are returned.
async function loadImage(url, pageOrigin) {
  if (url.startsWith('data:')) return { blob: await download(url, 'omit'), isPrivate: false };
  if (new URL(url).origin === pageOrigin) return { blob: await download(url, 'include'), isPrivate: false };
  try {
    return { blob: await download(url, 'omit'), isPrivate: false };
  } catch {
    return { blob: await download(url, 'include'), isPrivate: true };
  }
}

// ------------------------------------------------------------ queue + cache --
const waiting = { video: [], image: [] };
let working = false;
let failuresInARow = 0;

// Runs AI jobs strictly one after another. If both kinds are waiting, they take
// turns: a playing video must not hold up the images, or the other way round.
function enqueue(kind, job) {
  return new Promise((resolve, reject) => {
    waiting[kind].push({ job, resolve, reject });
    work();
  });
}

async function work() {
  if (working) return;
  working = true;
  let videoTurn = true;
  for (;;) {
    const [first, second] = videoTurn ? [waiting.video, waiting.image] : [waiting.image, waiting.video];
    const next = first.shift() ?? second.shift();
    if (!next) break;
    videoTurn = !videoTurn;
    try {
      next.resolve(await next.job());
      failuresInARow = 0;
    } catch (err) {
      // Several failures: probably a lost GPU context. Start with a fresh model.
      if (++failuresInARow >= 2) {
        failuresInARow = 0;
        humanPromise = null;
      }
      next.reject(err);
    }
  }
  working = false;
}

const cache = new Map(); // key -> { result, chars }; Map order = least recently used first
let cacheChars = 0;
const inFlight = new Map(); // key -> promise, so the same image is never done twice at once

function cacheGet(key) {
  const entry = cache.get(key);
  if (!entry) return undefined;
  cache.delete(key);
  cache.set(key, entry);
  return entry.result;
}

function cacheSet(key, result) {
  const chars = result.dataUrl?.length ?? 0;
  cache.set(key, { result, chars });
  cacheChars += chars;
  for (const [oldKey, old] of cache) {
    if (cache.size <= CACHE_MAX_ENTRIES && cacheChars <= CACHE_MAX_CHARS) break;
    cache.delete(oldKey);
    cacheChars -= old.chars;
  }
}

async function shortKey(url) {
  if (!url.startsWith('data:')) return url;
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url));
  return `data#${Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

async function analyze({ url, strict, strength, pageOrigin }) {
  const { blob, isPrivate } = await loadImage(url, pageOrigin);
  if (blob.type.startsWith('image/svg')) return { blur: false }; // drawings, not photos
  // Decoding waits in the queue too, so only one large bitmap is in memory.
  return enqueue('image', async () => {
    const bitmap = await createImageBitmap(blob);
    try {
      const faces = (await detectFaces(bitmap)).filter((face) => shouldBlur(face, strict));
      if (!faces.length) return { blur: false };
      if (isPrivate) return { blur: true, full: true };
      return { blur: true, dataUrl: await renderBlurred(bitmap, faces, strength, blob.type) };
    } finally {
      bitmap.close();
    }
  });
}

async function handleRequest(request) {
  if (!/^(https?:|data:image\/)/i.test(request.url)) throw new Error('unsupported URL');
  // pageOrigin is part of the key: it decides whether pixels may be returned.
  const key = [request.strict ? 'strict' : 'normal', request.strength, request.pageOrigin, await shortKey(request.url)].join('|');
  const cached = cacheGet(key);
  if (cached) return cached;
  let promise = inFlight.get(key);
  if (!promise) {
    promise = analyze(request).finally(() => inFlight.delete(key));
    inFlight.set(key, promise);
    promise.then((result) => cacheSet(key, result), () => {});
  }
  return promise;
}

// ------------------------------------------------------------------- video --
// Finding faces is fast, but age and gender take longer. So each face in a
// video is followed from frame to frame ("track"), and estimated only when it
// is new and now and then after that.
const TRACK_KEEP_MS = 500; // keep blurring this long when a face is lost
const RECHECK_NEW_MS = 250; // a new face is estimated a few times quickly...
const RECHECK_KNOWN_MS = 1500; // ...and a known face only now and then
const SCENE_CUT_DIFFERENCE = 28; // average brightness change (0..255) of a new scene
const MAX_STREAMS = 20;
const VIDEO_ELLIPSE = 1.2; // a little larger, because the face moves on meanwhile

const streams = new Map(); // stream id -> { tracks, thumbnail }

function isNewScene(stream, bitmap) {
  const [, ctx] = newCanvas(16, 9);
  ctx.drawImage(bitmap, 0, 0, 16, 9);
  const now = ctx.getImageData(0, 0, 16, 9).data;
  const before = stream.thumbnail;
  stream.thumbnail = now;
  if (!before) return true;
  let sum = 0;
  for (let i = 0; i < now.length; i += 4) sum += Math.abs(now[i] - before[i]) + Math.abs(now[i + 1] - before[i + 1]) + Math.abs(now[i + 2] - before[i + 2]);
  return sum / (16 * 9 * 3) > SCENE_CUT_DIFFERENCE;
}

async function analyzeFrame({ frame, stream: id, strict }) {
  const blob = await download(frame, 'omit');
  return enqueue('video', async () => {
    const stream = streams.get(id) ?? { tracks: [], thumbnail: null };
    streams.delete(id);
    streams.set(id, stream); // most recently used last
    if (streams.size > MAX_STREAMS) streams.delete(streams.keys().next().value);

    const human = await getHuman();
    const bitmap = await createImageBitmap(blob);
    try {
      const { width, height } = bitmap;
      const size = Math.max(width, height);
      if (isNewScene(stream, bitmap)) stream.tracks = [];
      const found = (await detectRegion(human, bitmap, { x: (width - size) / 2, y: (height - size) / 2, size }))
        .filter((face) => face.size >= MIN_FACE_PX);

      const now = performance.now();
      for (const face of found) {
        const track = stream.tracks.find((t) => t.seen !== now && overlap(t, face) > SAME_FACE_OVERLAP);
        if (track) Object.assign(track, face, { seen: now });
        else if (!stream.tracks.some((t) => overlap(t, face) > SAME_FACE_OVERLAP)) stream.tracks.push({ ...face, seen: now, checks: 0, checked: 0 });
      }
      stream.tracks = stream.tracks.filter((track) => now - track.seen < TRACK_KEEP_MS);

      const due = stream.tracks
        .filter((t) => t.seen === now && (!t.checks || now - t.checked > (t.checks < 3 ? RECHECK_NEW_MS : RECHECK_KNOWN_MS)))
        .sort((a, b) => a.checked - b.checked);
      // All new faces at once; known faces one per frame, to keep things fast.
      const fresh = due.filter((track) => !track.checks);
      const todo = fresh.length ? fresh : due.slice(0, 1);
      (await withTimeout(describeFaces(human, bitmap, todo), DETECT_TIMEOUT_MS, 'age and gender')).forEach((result, i) => {
        const track = todo[i];
        const mix = (old, value) => (track.checks ? old * 0.6 + value * 0.4 : value);
        track.maleScore = mix(track.maleScore, result.maleScore);
        track.childScore = mix(track.childScore, result.childScore);
        track.checks++;
        track.checked = now;
      });

      // Ellipses as fractions of the video size: centre x, centre y, width, height.
      return {
        boxes: stream.tracks.filter((track) => shouldBlur(track, strict)).map((t) => [
          t.cx / width,
          t.cy / height,
          (t.size * ELLIPSE_WIDTH * VIDEO_ELLIPSE) / width,
          (t.size * ELLIPSE_HEIGHT * VIDEO_ELLIPSE) / height,
        ]),
      };
    } finally {
      bitmap.close();
    }
  });
}

// --------------------------------------------------------------- messaging --
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.target !== 'offscreen') return false; // meant for someone else
  const answer = message.frame ? analyzeFrame(message) : handleRequest(message);
  answer.then(sendResponse, (err) => {
    console.warn('[FaceBlurGuard] failed:', String(err?.message ?? err), (message.url ?? 'video frame').slice(0, 200));
    sendResponse({ error: String(err?.message ?? err) });
  });
  return true; // the answer comes later
});

getHuman().catch(() => {}); // start loading right away
