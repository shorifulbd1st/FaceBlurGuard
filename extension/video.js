// Face Blur Guard - videos (runs before content.js, which switches it on/off).
// While a video plays, small copies of its picture are sent to the AI. The
// answer says where to put blurred ellipses on top of the video.

// eslint-disable-next-line no-unused-vars -- used by content.js
const faceBlurVideo = (() => {
  const FRAME_MAX_PX = 640;
  const MIN_VIDEO_PX = 100; // smaller videos are decoration
  // The AI is by far the most work, so it is asked only as often as needed. In
  // between, a cheap look at a tiny copy of the picture notices new scenes.
  const PEEK_MS = 80;
  const FACES_INTERVAL_MS = 160; // ellipses are shown and must follow the faces
  const QUIET_INTERVAL_MS = 400; // nothing is blurred at the moment
  const STILL_INTERVAL_MS = 2000; // the picture does not move
  const REST_FACTOR = 3; // slow computer: the AI works at most a third of the time...
  const MAX_REST_MS = 800; // ...but never rests longer than this
  const NEW_SCENE = 20; // average brightness change (0..255)
  const STILL = 3; // largest brightness change of a picture that does not move
  const PEEK_WIDTH = 32;
  const PEEK_HEIGHT = 18;
  const RETRY_MS = 500;
  // Longest time a video stays fully blurred at the start:
  const FULL_BLUR_FIRST_MS = 8000; // the AI may still have to start
  const FULL_BLUR_NEXT_MS = 1500; // the AI has answered on this page before
  const ANSWER_TIMEOUT_MS = 20000; // an answer can get lost, e.g. when the extension is reloaded
  const FULL = 'data-fb-full';
  const BLUR_FACTOR = 0.18; // of the ellipse width

  let active = false;
  let ai = 'starting'; // 'working' after an answer, 'silent' if none came in time
  const players = new Map(); // <video> -> { stream, busy, layer, boxes, again, peeked }

  const canvas = document.createElement('canvas');
  const peekCanvas = document.createElement('canvas');
  peekCanvas.width = PEEK_WIDTH;
  peekCanvas.height = PEEK_HEIGHT;
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function isVisible(video) {
    const { width, height, top, left, bottom, right } = video.getBoundingClientRect();
    return !document.hidden && width >= MIN_VIDEO_PX && height >= MIN_VIDEO_PX && bottom > 0 && right > 0 && top < innerHeight && left < innerWidth;
  }

  // Throws a SecurityError if the video comes from another site that does not
  // allow reading it.
  function grabFrame(video) {
    const scale = Math.min(1, FRAME_MAX_PX / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.8);
  }

  function peek(video) {
    const ctx = peekCanvas.getContext('2d');
    ctx.drawImage(video, 0, 0, PEEK_WIDTH, PEEK_HEIGHT);
    return ctx.getImageData(0, 0, PEEK_WIDTH, PEEK_HEIGHT).data;
  }

  // Waits until the picture should be checked again.
  async function rest(video, player, begin) {
    const took = performance.now() - begin;
    const normal = player.boxes?.length ? FACES_INTERVAL_MS : QUIET_INTERVAL_MS;
    const interval = Math.max(normal, Math.min(took * REST_FACTOR, MAX_REST_MS));
    while (active && !player.again && !video.paused && video.isConnected) {
      const left = interval - (performance.now() - begin);
      await pause(left > 0 ? Math.min(left, PEEK_MS) : PEEK_MS);
      if (!isVisible(video) || video.readyState < 2) return;
      const now = peek(video);
      let sum = 0;
      let largest = 0;
      for (let i = 0; i < now.length; i++) {
        const change = Math.abs(now[i] - player.peeked[i]);
        sum += change;
        if (change > largest) largest = change;
      }
      // The alpha values never change, so only 3 of 4 numbers count.
      if (sum / (now.length * 0.75) > NEW_SCENE) return;
      const elapsed = performance.now() - begin;
      if (elapsed >= STILL_INTERVAL_MS || (elapsed >= interval && largest > STILL)) return;
    }
  }

  // Where the picture really is inside the <video> element (black bars!).
  function pictureArea(video) {
    const box = video.getBoundingClientRect();
    const fit = getComputedStyle(video).objectFit;
    let { width, height } = box;
    if (fit !== 'fill') {
      const pick = fit === 'cover' ? Math.max : Math.min;
      const scale = pick(box.width / video.videoWidth, box.height / video.videoHeight);
      width = video.videoWidth * scale;
      height = video.videoHeight * scale;
    }
    return { box, width, height, left: box.left + (box.width - width) / 2, top: box.top + (box.height - height) / 2 };
  }

  function draw(video, player, boxes) {
    // Directly after the video: below the player's buttons, and also visible
    // when the player goes full screen.
    if (!player.layer) {
      player.layer = document.createElement('div');
      player.layer.style.cssText = 'all:initial;position:absolute;left:0;top:0;pointer-events:none;overflow:hidden;';
    }
    const { layer } = player;
    if (video.nextSibling !== layer) video.after(layer);

    player.boxes = boxes;
    const area = pictureArea(video);
    if (!area.width || !area.height) return; // being resized; see sizeObserver
    const { style } = layer;
    style.width = `${area.box.width}px`;
    style.height = `${area.box.height}px`;
    // Move the layer exactly over the video, whatever its parent looks like.
    const at = layer.getBoundingClientRect();
    style.left = `${parseFloat(style.left) + area.box.left - at.left}px`;
    style.top = `${parseFloat(style.top) + area.box.top - at.top}px`;

    while (layer.children.length > boxes.length) layer.lastChild.remove();
    boxes.forEach(([cx, cy, w, h], i) => {
      let spot = layer.children[i];
      if (!spot) {
        spot = document.createElement('div');
        spot.style.cssText = 'all:initial;position:absolute;border-radius:50%;';
        layer.append(spot);
      }
      const width = w * area.width;
      const height = h * area.height;
      const blur = `blur(${Math.max(6, Math.round(width * BLUR_FACTOR))}px)`;
      Object.assign(spot.style, {
        width: `${width}px`,
        height: `${height}px`,
        left: `${area.left - area.box.left + cx * area.width - width / 2}px`,
        top: `${area.top - area.box.top + cy * area.height - height / 2}px`,
        backdropFilter: blur,
      });
    });
  }

  // Player resized (theatre mode, full screen): move the ellipses right away.
  const sizeObserver = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      const player = players.get(target);
      if (player?.boxes) draw(target, player, player.boxes);
    }
  });

  // Checks the current picture once. Returns false if that was not possible.
  async function check(video, player) {
    const { stream } = player;
    player.peeked = peek(video);
    const frame = grabFrame(video);
    let timer;
    const answer = await Promise.race([
      chrome.runtime.sendMessage({ target: 'background', frame, stream }),
      new Promise((resolve) => {
        timer = setTimeout(resolve, ANSWER_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    if (!active || players.get(video) !== player || player.stream !== stream) return true; // outdated
    if (!answer || answer.error) return false;
    ai = 'working';
    video.removeAttribute(FULL);
    draw(video, player, answer.boxes);
    return true;
  }

  async function run(video) {
    const player = players.get(video);
    if (!player || player.busy) return;
    player.busy = true;
    while (active && players.get(video) === player && video.isConnected && (player.again || !video.paused)) {
      if (video.readyState < 2 || !isVisible(video)) {
        await pause(RETRY_MS);
        continue;
      }
      player.again = false;
      const begin = performance.now();
      try {
        if (await check(video, player)) {
          await rest(video, player, begin);
        } else {
          player.again = true;
          await pause(RETRY_MS);
        }
      } catch (err) {
        if (err.name !== 'SecurityError' && chrome.runtime?.id) {
          player.again = true; // a passing problem: try again
          await pause(RETRY_MS);
          continue;
        }
        // Not readable, or the extension was reloaded: cannot check this video.
        video.removeAttribute(FULL);
        break;
      }
    }
    player.busy = false;
  }

  function begin(video, isNew) {
    if (!active) return;
    let player = players.get(video);
    if (!player || isNew) {
      player?.layer?.remove();
      player = { stream: crypto.randomUUID() };
      players.set(video, player);
      sizeObserver.observe(video);
      // Blur the whole video until the first answer is there, but never for long,
      // whatever goes wrong. While the AI is silent this would only be a nuisance,
      // for example with every next YouTube Short.
      if (ai !== 'silent' && isVisible(video)) {
        const mine = player;
        video.setAttribute(FULL, '');
        setTimeout(() => {
          if ((players.get(video) ?? mine) !== mine || !video.hasAttribute(FULL)) return;
          video.removeAttribute(FULL);
          ai = 'silent';
        }, ai === 'working' ? FULL_BLUR_NEXT_MS : FULL_BLUR_FIRST_MS);
      }
    }
    player.again = true; // also check once if the video is paused
    run(video);
    for (const old of players.keys()) {
      if (old.isConnected) continue;
      players.delete(old);
      sizeObserver.unobserve(old);
    }
  }

  // Media events do not bubble, but can be caught on the way down (capture).
  const listen = (type, isNew) =>
    document.addEventListener(type, ({ target }) => target.localName === 'video' && begin(target, isNew), true);
  listen('loadeddata', true); // a new video, also when the element is reused
  listen('playing', false);
  listen('pause', false);
  listen('seeked', false);

  return {
    update(on) {
      active = on;
      for (const [video, player] of players) {
        player.layer?.remove();
        video.removeAttribute(FULL);
      }
      players.clear();
      sizeObserver.disconnect();
      if (on) for (const video of document.querySelectorAll('video')) if (video.readyState >= 2) begin(video, true);
    },
  };
})();
