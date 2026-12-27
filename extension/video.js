// Face Blur Guard - videos (runs before content.js, which switches it on/off).
// While a video plays, small copies of its picture are sent to the AI. The
// answer says where to put blurred ellipses on top of the video.

// eslint-disable-next-line no-unused-vars -- used by content.js
const faceBlurVideo = (() => {
  const FRAME_MAX_PX = 640;
  const MIN_VIDEO_PX = 100; // smaller videos are decoration
  const MIN_INTERVAL_MS = 60; // at most about 16 checks per second
  const RETRY_MS = 500;
  const FIRST_ANSWER_MS = 30000; // longest time a video stays fully blurred at the start
  const FULL = 'data-fb-full';
  const BLUR_FACTOR = { low: 0.12, medium: 0.18, high: 0.27 }; // of the ellipse width

  let active = false;
  let settings = {};
  const players = new Map(); // <video> -> { stream, busy, layer, again, ready, started }

  const canvas = document.createElement('canvas');
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function isVisible(video) {
    const { width, height, top, left, bottom, right } = video.getBoundingClientRect();
    return !document.hidden && width >= MIN_VIDEO_PX && height >= MIN_VIDEO_PX && bottom > 0 && right > 0 && top < innerHeight && left < innerWidth;
  }

  // Throws a SecurityError if the video comes from another site that does not
  // allow reading it.
  async function grabFrame(video) {
    const scale = Math.min(1, FRAME_MAX_PX / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.8);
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
      const blur = `blur(${Math.max(6, Math.round(width * (BLUR_FACTOR[settings.strength] ?? BLUR_FACTOR.medium)))}px)`;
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
    const frame = await grabFrame(video);
    const answer = await chrome.runtime.sendMessage({ target: 'background', frame, stream, strict: settings.strict });
    if (!active || players.get(video) !== player || player.stream !== stream) return true; // outdated
    if (!answer || answer.error) return false;
    player.ready = true;
    video.removeAttribute(FULL);
    draw(video, player, answer.boxes);
    return true;
  }

  async function run(video) {
    const player = players.get(video);
    if (!player || player.busy) return;
    player.busy = true;
    while (active && players.get(video) === player && video.isConnected && (player.again || !video.paused)) {
      if (!player.ready && Date.now() - player.started > FIRST_ANSWER_MS && !settings.strict) video.removeAttribute(FULL);
      if (video.readyState < 2 || !isVisible(video)) {
        await pause(RETRY_MS);
        continue;
      }
      player.again = false;
      const begin = performance.now();
      try {
        if (!(await check(video, player))) {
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
        if (settings.strict && err.name === 'SecurityError') video.setAttribute(FULL, '');
        else video.removeAttribute(FULL);
        break;
      }
      await pause(Math.max(0, MIN_INTERVAL_MS - (performance.now() - begin)));
    }
    player.busy = false;
  }

  function begin(video, isNew) {
    if (!active) return;
    let player = players.get(video);
    if (!player || isNew) {
      player?.layer?.remove();
      player = { stream: crypto.randomUUID(), started: Date.now(), ready: false };
      players.set(video, player);
      sizeObserver.observe(video);
      // Blur the whole video until the first answer is there.
      if (isVisible(video)) video.setAttribute(FULL, '');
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
    update(on, newSettings) {
      settings = newSettings;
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
