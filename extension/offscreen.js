// Face Blur Guard - offscreen document.
// Loads the AI model ONCE for all tabs, finds faces, and returns a copy of the
// image with only the qualifying faces blurred. Nothing here talks to any
// server except to download the image itself from the site that hosts it.

import { Human } from './lib/human.esm.js';
import { FACE_INPUT, loadFairFace } from './fairface.js';

// ---------------------------------------------------------------- settings --
// maleScore goes from -1 (surely female) to 1 (surely male). A face is left
// alone only if its score is at least this high. Normal mode blurs only faces
// that look more female than male.
const MALE_SKIP_SCORE = 0;
// Females under 10 are not blurred: chance (0..1) that the face is under 10.
const CHILD_SKIP_SCORE = 0.5;

const DETECT_SIZE = 256; // the face detection model wants 256x256 pixels
const OUTPUT_MAX_SIZE = 1600; // blurred copy is never larger than this
const MIN_FACE_PX = 12; // smaller faces are ignored (original image pixels)
const FACE_BATCH = 4; // age and gender are estimated for this many faces at once
// Below this score "faces" are mostly trees, clouds or the back of a head.
const MIN_DETECT_SCORE = 0.5;

// Second look for small faces (group photos): the AI sees the image at only
// 256x256 pixels, so larger images are also checked in overlapping square tiles.
const TILE_MIN_IMAGE = 500; // only for images at least this large (longest side)
const TILE_FRACTION = 0.55; // tile side as a fraction of the longest side
const TILE_SKIP_FACE = 0.22; // not needed if a face this large was already found
const SAME_FACE_OVERLAP = 0.3;

// Size of the square cut out for the age and gender model, relative to the face.
const FACE_CROP = 1.35;
// Ellipse size relative to the tight face (eyebrows-to-chin) size.
const ELLIPSE_WIDTH = 1.35;
const ELLIPSE_HEIGHT = 1.5;
// Blur radius as a fraction of the face width.
const BLUR_FACTOR = 0.24;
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
  // Fastest first. WebGPU is about twice as fast, but not available everywhere.
  for (const backend of ['webgpu', 'humangl', 'webgl', 'cpu']) {
    try {
      const human = new Human({ ...humanConfig, backend });
      human.env.initial = true; // makes the library reload models for this backend
      await withTimeout(human.load(), 60000, 'model load');
      if (human.tf.getBackend() !== backend) throw new Error(`backend ${backend} is not available`);
      const loaded = human.models.loaded();
      if (!loaded.includes('blazeface')) throw new Error(`models missing, loaded: ${loaded}`);
      runFairFace = await withTimeout(loadFairFace(human.tf, humanConfig.modelBasePath), 60000, 'model load');
      // Test run. Also prepares the GPU, which makes the first real image faster.
      const [blank] = newCanvas(DETECT_SIZE, DETECT_SIZE);
      const face = { cx: 128, cy: 128, size: 100 };
      const whole = { x: 0, y: 0, size: DETECT_SIZE };
      await withTimeout(detectRegions(human, blank, [whole]), 60000, 'test run');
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

// GPU calls can hang without an error, so every call needs a time limit.
// Otherwise one bad image would block the queue forever.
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

// The detection model looks for faces around fixed points ("anchors"): a 16x16
// grid with 2 anchors per point, then an 8x8 grid with 6 anchors per point.
const ANCHORS = [[16, 2], [8, 6]].flatMap(([grid, count]) =>
  Array.from({ length: grid * grid * count }, (_, i) => {
    const cell = Math.floor(i / count);
    return [((cell % grid) + 0.5) / grid, (Math.floor(cell / grid) + 0.5) / grid];
  }),
);

// Finds faces in square regions of the bitmap. Results are in bitmap pixels.
// Regions are square because squeezing the image would distort the faces; parts
// outside the bitmap are grey. This replaces human.detect(), which can only do
// one region at a time and places boxes wrongly on images that are not square.
async function detectRegions(human, bitmap, regions) {
  const { tf } = human;
  const model = human.models.models.blazeface;
  const side = DETECT_SIZE;
  const [canvas, ctx] = newCanvas(side, side * regions.length); // below each other
  ctx.fillStyle = '#808080';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingQuality = 'high';
  regions.forEach((region, i) => {
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, i * side, side, side);
    ctx.clip();
    ctx.translate(0, i * side);
    ctx.scale(side / region.size, side / region.size);
    ctx.drawImage(bitmap, -region.x, -region.y);
    ctx.restore();
  });

  const output = tf.tidy(() => {
    const pixels = tf.sub(tf.div(tf.cast(tf.browser.fromPixels(canvas), 'float32'), 127.5), 1);
    // One read from the GPU for all regions together: that is the slow part.
    return tf.concat(
      regions.map((_, i) => {
        const parts = model.execute(tf.expandDims(tf.slice(pixels, [i * side, 0, 0], [side, side, 3]), 0));
        const [scores8, scores16, boxes8, boxes16] = parts.sort((a, b) => a.size - b.size);
        const grid16 = tf.concat([scores16, boxes16], 2);
        const grid8 = tf.concat([scores8, boxes8], 2);
        return tf.concat([grid16, grid8], 1); // [1, 896, 17]
      }),
      0,
    );
  });
  let values;
  try {
    values = await withTimeout(output.data(), DETECT_TIMEOUT_MS, 'detection');
  } finally {
    output.dispose();
  }

  const width = values.length / regions.length / ANCHORS.length; // numbers per anchor
  const found = [];
  regions.forEach((region, r) => {
    ANCHORS.forEach(([x, y], a) => {
      const at = (r * ANCHORS.length + a) * width; // score, x, y, width, height, ...
      const score = 1 / (1 + Math.exp(-values[at]));
      if (!(score >= MIN_DETECT_SCORE)) return;
      found.push({
        cx: region.x + (x + values[at + 1] / side) * region.size,
        cy: region.y + (y + values[at + 2] / side) * region.size,
        size: (Math.max(values[at + 3], values[at + 4]) / side) * region.size,
        score,
      });
    });
  });
  return found;
}

// The same face is found several times: keep the most certain result of each.
function uniqueFaces(found) {
  const faces = [];
  for (const face of found.sort((a, b) => b.score - a.score)) {
    if (face.size >= MIN_FACE_PX && !faces.some((other) => overlap(face, other) > SAME_FACE_OVERLAP)) faces.push(face);
  }
  return faces;
}

// The whole picture as one square, and closer looks at overlapping parts of it.
function wholeRegion({ width, height }) {
  const size = Math.max(width, height);
  return { x: (width - size) / 2, y: (height - size) / 2, size };
}
function tileRegions({ width, height }) {
  const size = Math.max(width, height) * TILE_FRACTION;
  return tileStarts(height, size).flatMap((y) => tileStarts(width, size).map((x) => ({ x, y, size })));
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
  const size = Math.max(bitmap.width, bitmap.height);
  // Every AI step takes its own turn in the queue, so that a playing video never
  // has to wait for a whole image.
  const found = await enqueue('image', () => detectRegions(human, bitmap, [wholeRegion(bitmap)]));
  if (size >= TILE_MIN_IMAGE && !found.some((face) => face.size > size * TILE_SKIP_FACE)) {
    found.push(...(await enqueue('image', () => detectRegions(human, bitmap, tileRegions(bitmap)))));
  }
  const faces = uniqueFaces(found);

  const described = [];
  while (described.length < faces.length) {
    // Smaller steps while a video is playing, again to keep its waiting short.
    const videoPlaying = performance.now() - lastFrameTime < 1000;
    const some = faces.slice(described.length, described.length + (videoPlaying ? 1 : FACE_BATCH));
    described.push(...(await enqueue('image', () => withTimeout(describeFaces(human, bitmap, some), DETECT_TIMEOUT_MS, 'age and gender'))));
  }
  return described;
}

function shouldBlur({ maleScore, childScore }) {
  if (childScore >= CHILD_SKIP_SCORE) return false;
  // Written so that an unknown score (NaN) means "blur".
  return !(maleScore >= MALE_SKIP_SCORE);
}

// ---------------------------------------------------------------- blurring --
function blurFace(ctx, source, face) {
  const rx = (face.size * ELLIPSE_WIDTH) / 2;
  const ry = (face.size * ELLIPSE_HEIGHT) / 2;
  const blur = Math.max(MIN_BLUR_PX, face.size * BLUR_FACTOR);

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

function renderBlurred(bitmap, faces, mimeType) {
  const scale = Math.min(1, OUTPUT_MAX_SIZE / Math.max(bitmap.width, bitmap.height));
  const [source, sourceCtx] = newCanvas(bitmap.width * scale, bitmap.height * scale);
  sourceCtx.imageSmoothingQuality = 'high';
  sourceCtx.drawImage(bitmap, 0, 0, source.width, source.height);
  // Not an OffscreenCanvas: its convertToBlob() waits about a second in a hidden
  // page like this one. toDataURL() is done at once.
  const output = document.createElement('canvas');
  output.width = source.width;
  output.height = source.height;
  const ctx = output.getContext('2d');
  ctx.drawImage(source, 0, 0);
  for (const face of faces) {
    blurFace(ctx, source, { ...face, cx: face.cx * scale, cy: face.cy * scale, size: face.size * scale });
  }
  // JPEG has no transparency (it would turn black), so use WebP when needed.
  const transparent = mimeType !== 'image/jpeg' && hasTransparency(sourceCtx, source.width, source.height);
  return output.toDataURL(transparent ? 'image/webp' : 'image/jpeg', JPEG_QUALITY);
}

// ------------------------------------------------------------- downloading --
// "origin" is where the image really came from, after any redirects.
async function download(url, credentials) {
  const response = await fetch(url, { credentials, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (Number(response.headers.get('content-length')) > MAX_IMAGE_BYTES) throw new Error('image too large');
  const blob = await response.blob();
  if (blob.size > MAX_IMAGE_BYTES) throw new Error('image too large');
  if (/^(text\/|application\/json)/.test(blob.type)) throw new Error(`not an image: ${blob.type}`);
  return { blob, origin: new URL(response.url || url).origin };
}

// Addresses inside the user's own network, such as a router or a camera.
function isLocalNetwork(origin) {
  const host = new URL(origin).hostname.replace(/\.$/, '');
  if (host.startsWith('[')) return !/^\[[23]/.test(host); // public IPv6 starts with 2 or 3
  if (/^[\d.]+$/.test(host)) {
    const [a, b] = host.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168);
  }
  return !host.includes('.') || /\.(localhost|local|lan|home|internal|intranet|corp|arpa)$/.test(host);
}

// The blurred copy is put into the web page, where the page's own scripts can
// read its pixels. So an image from ANOTHER site is fetched without cookies: a
// page must not be able to read somebody's private photo through us. When only
// a request with cookies works, or the image comes from the user's own network,
// "isPrivate" is set and no pixels are returned. A page can also redirect its
// own address to another site, so the address after redirects is what counts.
async function loadImage(url, pageOrigin) {
  if (/^data:/i.test(url)) return { blob: (await download(url, 'omit')).blob, isPrivate: false };
  if (new URL(url).origin === pageOrigin) {
    const { blob, origin } = await download(url, 'include');
    if (origin === pageOrigin) return { blob, isPrivate: false };
  }
  try {
    const { blob, origin } = await download(url, 'omit');
    return { blob, isPrivate: origin !== pageOrigin && isLocalNetwork(origin) };
  } catch {
    return { blob: (await download(url, 'include')).blob, isPrivate: true };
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

// Images are handled one after another, so only one large bitmap is in memory.
let imageQueue = Promise.resolve();
function oneImageAtATime(job) {
  const result = imageQueue.then(job);
  imageQueue = result.catch(() => {});
  return result;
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

async function analyze({ url, pageOrigin }) {
  const { blob, isPrivate } = await loadImage(url, pageOrigin);
  if (blob.type.startsWith('image/svg')) return { blur: false }; // drawings, not photos
  return oneImageAtATime(async () => {
    const bitmap = await createImageBitmap(blob);
    try {
      const faces = (await detectFaces(bitmap)).filter(shouldBlur);
      if (!faces.length) return { blur: false };
      if (isPrivate) return { blur: true, full: true };
      return { blur: true, dataUrl: renderBlurred(bitmap, faces, blob.type) };
    } finally {
      bitmap.close();
    }
  });
}

async function handleRequest(request) {
  if (!/^(https?:|data:image\/)/i.test(request.url)) throw new Error('unsupported URL');
  // pageOrigin is part of the key: it decides whether pixels may be returned.
  const key = [request.pageOrigin, await shortKey(request.url)].join('|');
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
const TRACK_KEEP_CHECKS = 3; // keep blurring until a face was lost this many times in a row
const RECHECK_NEW_MS = 250; // a new face is estimated a few times quickly...
const RECHECK_KNOWN_MS = 1500; // ...then less often...
const RECHECK_SETTLED_MS = 5000; // ...and a well-known face only now and then
const SCENE_CUT_DIFFERENCE = 28; // average brightness change (0..255) of a new scene
const VIDEO_LARGE_FACE = 0.1; // fraction of the picture width
const MAX_STREAMS = 20;
const VIDEO_ELLIPSE = 1.2; // a little larger, because the face moves on meanwhile

let lastFrameTime = -Infinity;
const streams = new Map(); // stream id -> { tracks, thumbnail }

// Squares as high as the video, next to each other: two for a normal wide video.
function videoParts({ width, height }) {
  const size = Math.min(width, height);
  if (size === Math.max(width, height)) return [];
  return tileStarts(height, size).flatMap((y) => tileStarts(width, size).map((x) => ({ x, y, size })));
}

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

function recheckAfter({ checks }) {
  if (checks < 3) return RECHECK_NEW_MS;
  return checks < 6 ? RECHECK_KNOWN_MS : RECHECK_SETTLED_MS;
}

async function analyzeFrame({ frame, stream: id }) {
  if (!/^data:image\/jpeg[;,]/.test(frame)) throw new Error('not a video frame');
  const { blob } = await download(frame, 'omit');
  lastFrameTime = performance.now();
  return enqueue('video', async () => {
    const stream = streams.get(id) ?? { tracks: [], thumbnail: null };
    streams.delete(id);
    streams.set(id, stream); // most recently used last
    if (streams.size > MAX_STREAMS) streams.delete(streams.keys().next().value);

    const human = await getHuman();
    const bitmap = await createImageBitmap(blob);
    try {
      const { width, height } = bitmap;
      if (isNewScene(stream, bitmap)) stream.tracks = [];
      // Without a large face, also look closer at the parts of the picture, to
      // find small faces such as in a wide shot of a studio.
      const largeFace = stream.tracks.some((track) => track.size > width * VIDEO_LARGE_FACE);
      const regions = largeFace ? [wholeRegion(bitmap)] : [wholeRegion(bitmap), ...videoParts(bitmap)];
      const found = uniqueFaces(await detectRegions(human, bitmap, regions));

      const now = performance.now();
      for (const track of stream.tracks) track.missed++;
      for (const face of found) {
        const track = stream.tracks.find((t) => t.seen !== now && overlap(t, face) > SAME_FACE_OVERLAP);
        if (track) Object.assign(track, face, { seen: now, missed: 0 });
        else if (!stream.tracks.some((t) => overlap(t, face) > SAME_FACE_OVERLAP)) stream.tracks.push({ ...face, seen: now, missed: 0, checks: 0, checked: 0 });
      }
      stream.tracks = stream.tracks.filter((track) => track.missed < TRACK_KEEP_CHECKS);

      const due = stream.tracks
        .filter((t) => t.seen === now && (!t.checks || now - t.checked > recheckAfter(t)))
        .sort((a, b) => a.checked - b.checked);
      // New faces first, the largest ones before the others, and only a few per
      // frame to stay fast in a crowd. A face without a score yet is blurred.
      // Known faces are checked again one per frame.
      const fresh = due.filter((track) => !track.checks).sort((a, b) => b.size - a.size);
      const todo = fresh.length ? fresh.slice(0, FACE_BATCH) : due.slice(0, 1);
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
        boxes: stream.tracks.filter(shouldBlur).map((t) => [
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
// The AI model takes a lot of memory. When nothing was asked for a while, this
// page closes itself; background.js opens it again for the next image.
const IDLE_CLOSE_MS = 5 * 60 * 1000;
let openRequests = 0;
let idleTimer;

function restartIdleTimer() {
  clearTimeout(idleTimer);
  if (!openRequests) idleTimer = setTimeout(() => window.close(), IDLE_CLOSE_MS);
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.target !== 'offscreen') return false; // meant for someone else
  // Only background.js may ask: it adds the true pageOrigin. A message straight
  // from a tab could claim to be from any site, to get at its private images.
  if (sender.id !== chrome.runtime.id || sender.tab) return false;
  const answer = message.frame ? analyzeFrame(message) : handleRequest(message);
  openRequests++;
  restartIdleTimer();
  answer.finally(() => {
    openRequests--;
    restartIdleTimer();
  }).then(sendResponse, (err) => {
    console.warn('[FaceBlurGuard] failed:', String(err?.message ?? err), (message.url ?? 'video frame').slice(0, 200));
    sendResponse({ error: String(err?.message ?? err) });
  });
  return true; // the answer comes later
});

getHuman().catch(() => {}); // start loading right away
restartIdleTimer();
