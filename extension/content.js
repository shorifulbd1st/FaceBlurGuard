// Face Blur Guard - content script (runs in every page and frame).
// content.css hides every <img> until this script marks it as checked.
// Life of an image: hidden -> loaded -> sent to the AI -> shown (perhaps blurred).

(() => {
  // -------------------------------------------------------------- settings --
  const DEFAULTS = { enabled: true, whitelist: [] };
  const MIN_IMAGE_PX = 60; // smaller images are icons and logos
  const MIN_SHOWN_PX = 50; // so are images shown this low or narrow on the page
  const MAX_PARALLEL = 4; // requests at once per frame, so waiting images don't time out
  const SAFETY_TIMEOUT_MS = 15000;
  const AI_START_MS = 45000; // extra patience while the AI is still starting
  const NEAR_VIEWPORT = '800px'; // images this close to the screen go first
  const MAX_SWAPS = 8; // page keeps undoing our change: stop fighting, blur it all
  const SWAP_WINDOW_MS = 2000;
  const EXTRACT_MAX_PX = 1600;

  const DONE = 'data-fb-done';
  const FULL = 'data-fb-full';
  const OFF = 'data-fb-off';

  let settings = DEFAULTS;
  let active = false; // false until the settings are loaded, or when switched off
  let dead = false; // extension was reloaded or removed; this script is orphaned

  let epoch = 0; // goes up when the settings change; older results are outdated

  // <img> -> { job, epoch, url, status, original, blurredUrl, near, ... }
  // status: 'waiting' (for load) | 'queued' | 'busy' | 'swapping' | 'done'
  // job changes every time the image starts over; answers for an old job are stale.
  const states = new WeakMap();
  let jobCounter = 0;

  const queue = new Set(); // images waiting to be sent to the AI
  let running = 0;
  const pageStart = Date.now();
  let aiAnswered = false; // did this page get any answer yet?

  const isImage = (node) => node.localName === 'img';

  // ------------------------------------------------- changing the page safely --
  // Runs a change without our own MutationObserver reacting to it. Records of
  // changes made by the page before that are handled first, so none get lost.
  function quietly(change) {
    const pending = observer.takeRecords();
    change();
    observer.takeRecords();
    if (pending.length) queueMicrotask(() => onMutations(pending));
  }

  function hide(img) {
    if (!img.hasAttribute(DONE) && !img.hasAttribute(FULL)) return;
    quietly(() => {
      img.removeAttribute(DONE);
      img.removeAttribute(FULL);
      img.style.removeProperty('--fb-blur');
    });
  }

  function show(img, state) {
    state.status = 'done';
    quietly(() => {
      img.removeAttribute(FULL);
      img.setAttribute(DONE, '');
    });
  }

  function blurWhole(img, state) {
    state.status = 'done';
    const size = Math.max(img.clientWidth, img.clientHeight);
    quietly(() => {
      img.style.setProperty('--fb-blur', `${Math.max(20, Math.round(size * 0.08))}px`);
      img.setAttribute(FULL, '');
      img.setAttribute(DONE, '');
    });
  }

  // ------------------------------------------------------- replacing an image --
  function pictureSources(img) {
    const parent = img.parentElement;
    return parent?.localName === 'picture' ? [...parent.querySelectorAll('source')] : [];
  }

  function replaceImage(img, state, dataUrl) {
    // Count only quick repeats for the same image, not a normal slideshow.
    const now = Date.now();
    const repeat = state.url === state.lastSwapUrl && now - state.lastSwapTime < SWAP_WINDOW_MS;
    state.swaps = repeat ? state.swaps + 1 : 1;
    state.lastSwapUrl = state.url;
    state.lastSwapTime = now;
    if (state.swaps > MAX_SWAPS) {
      blurWhole(img, state);
      return;
    }
    state.status = 'swapping';
    state.blurredUrl = dataUrl;
    state.widthBefore = img.clientWidth;
    state.naturalWidth = img.naturalWidth;
    state.original = {
      src: img.getAttribute('src'),
      srcset: img.getAttribute('srcset'),
      width: img.getAttribute('width'),
      sources: pictureSources(img).map((source) => [source, source.getAttribute('srcset')]),
    };
    // The image stays hidden until the blurred copy has loaded (see onLoad);
    // until then the browser would still be showing the original.
    quietly(() => {
      for (const [source] of state.original.sources) source.removeAttribute('srcset');
      img.removeAttribute('srcset');
      img.src = dataUrl;
    });
  }

  function finishSwap(img, state) {
    // The copy can have other pixel dimensions. If that changed the layout,
    // ask for the old width; the height follows from the proportions.
    if (state.widthBefore && Math.abs(img.clientWidth - state.widthBefore) > 1) {
      quietly(() => img.setAttribute('width', state.naturalWidth));
    }
    show(img, state);
  }

  function restoreOriginal(img, state) {
    const { original } = state;
    state.original = null;
    state.blurredUrl = null;
    // Only if our copy is still there; the page may have set something new.
    if (!original || !img.src.startsWith('data:')) return;
    const put = (element, name, value) => (value === null ? element.removeAttribute(name) : element.setAttribute(name, value));
    quietly(() => {
      for (const [source, srcset] of original.sources) put(source, 'srcset', srcset);
      put(img, 'width', original.width);
      put(img, 'srcset', original.srcset);
      put(img, 'src', original.src);
    });
  }

  // ------------------------------------------------------- talking to the AI --
  function extensionAlive() {
    try {
      return Boolean(chrome.runtime?.id);
    } catch {
      return false;
    }
  }

  // After the extension is reloaded, old pages can no longer reach it.
  // Show everything instead of leaving images hidden forever.
  function shutDown() {
    dead = true;
    active = false;
    queue.clear();
    observer.disconnect();
    document.documentElement?.setAttribute(OFF, '');
    faceBlurVideo.update(false);
  }

  async function ask(url) {
    const request = { target: 'background', url };
    try {
      const answer = (await chrome.runtime.sendMessage(request)) ?? { error: 'no answer' };
      aiAnswered = true;
      return answer;
    } catch (err) {
      if (!extensionAlive()) shutDown();
      return { error: String(err) };
    }
  }

  function readAsDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  // Some images only exist inside the page (blob: URLs) or cannot be downloaded
  // a second time. Then take the pixels from the <img> itself, if allowed.
  async function extractPixels(img, url) {
    try {
      const scale = Math.min(1, EXTRACT_MAX_PX / Math.max(img.naturalWidth, img.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/webp', 0.92); // throws for images of other sites
    } catch {
      const response = await fetch(url); // works if the other site permits it
      const blob = await response.blob();
      if (!response.ok || !blob.type.startsWith('image/')) throw new Error('not readable');
      return readAsDataUrl(blob);
    }
  }

  async function check(img, url) {
    let result = /^(https?|data):/i.test(url) ? await ask(url) : { error: 'page-only URL' };
    if (result.error && !dead) {
      const pixels = await extractPixels(img, url).catch(() => null);
      if (pixels) result = await ask(pixels);
    }
    return result;
  }

  async function run(img, state) {
    const { job, url } = state;
    state.status = 'busy';
    const isCurrent = () => active && states.get(img) === state && state.job === job;

    let slotTaken = true;
    const freeSlot = () => {
      if (!slotTaken) return;
      slotTaken = false;
      running--;
      pump();
    };
    // Safety net: never leave an image hidden forever. The answer is still
    // used if it arrives later.
    let timer;
    const giveUp = () => {
      if (!aiAnswered && isCurrent() && Date.now() - pageStart < AI_START_MS) {
        timer = setTimeout(giveUp, 1000);
        return;
      }
      if (isCurrent()) show(img, state);
      freeSlot();
    };
    timer = setTimeout(giveUp, SAFETY_TIMEOUT_MS);

    const result = await check(img, url).catch((err) => ({ error: String(err) }));
    clearTimeout(timer);
    freeSlot();

    if (!isCurrent()) return; // stale: the image was changed in the meantime
    if (img.currentSrc !== url) {
      start(img);
      return;
    }
    if (result.error || !result.blur) {
      show(img, state);
    } else if (result.dataUrl) {
      hide(img); // only matters if the safety net already showed it
      replaceImage(img, state, result.dataUrl);
    } else {
      blurWhole(img, state);
    }
  }

  // Sends the next images, those near the visible part of the page first.
  function pump() {
    while (active && running < MAX_PARALLEL && queue.size) {
      let next = null;
      for (const img of queue) {
        next ??= img;
        if (states.get(img)?.near) {
          next = img;
          break;
        }
      }
      queue.delete(next);
      const state = states.get(next);
      if (state?.status !== 'queued') continue;
      running++;
      run(next, state);
    }
  }

  // --------------------------------------------------------- following images --
  const nearObserver = new IntersectionObserver(
    (entries) => {
      for (const { target, isIntersecting } of entries) {
        const state = states.get(target);
        if (state) state.near = isIntersecting;
      }
    },
    { rootMargin: NEAR_VIEWPORT },
  );

  // (Re)starts the check of an image.
  function start(img) {
    let state = states.get(img);
    if (!state) {
      state = { near: false, swaps: 0 };
      states.set(img, state);
      nearObserver.observe(img);
    }
    state.job = ++jobCounter;
    state.epoch = epoch;
    state.status = 'waiting';
    state.url = '';
    state.original = null;
    state.blurredUrl = null;
    queue.delete(img);
    if (!active) return;
    hide(img);
    // The browser picks the new image a moment after "src" changes.
    const { job } = state;
    setTimeout(() => {
      if (active && state.job === job && state.status === 'waiting' && img.complete) onReady(img, state);
    }, 0);
  }

  // The image has finished loading (or turned out to be empty or broken).
  function onReady(img, state) {
    const url = img.currentSrc;
    const { naturalWidth: width, naturalHeight: height } = img;
    // Nothing to see, or too small to contain a recognizable face. A size of 0
    // on the page means "not laid out", so such an image is still checked.
    const shownSmall = [img.clientWidth, img.clientHeight].some((side) => side > 0 && side < MIN_SHOWN_PX);
    if (!url || width < MIN_IMAGE_PX || height < MIN_IMAGE_PX || shownSmall) {
      state.url = url;
      show(img, state);
      return;
    }
    state.url = url;
    state.status = 'queued';
    queue.add(img);
    // Wait one frame's worth of time so the viewport observer can report first.
    setTimeout(pump, 20);
  }

  function onLoad(event) {
    const img = event.target;
    if (!active || !isImage(img)) return;
    const state = states.get(img);
    if (!state) {
      start(img);
    } else if (state.blurredUrl && img.currentSrc === state.blurredUrl) {
      if (state.status === 'swapping') finishSwap(img, state);
    } else if (state.status === 'waiting') {
      onReady(img, state);
    } else if (img.currentSrc !== state.url) {
      start(img); // e.g. the browser picked another srcset size
    }
  }

  function onError(event) {
    const img = event.target;
    if (!active || !isImage(img)) return;
    const state = states.get(img);
    if (!state) return;
    if (state.status === 'swapping') {
      // The page forbids our copy (security policy): put the original back
      // and blur all of it with CSS instead.
      restoreOriginal(img, state);
      blurWhole(img, state);
    } else if (state.status === 'waiting') {
      show(img, state); // broken image
    }
  }

  // An image was put into the page. It may be new, or one that was taken out
  // before (carousels). While it was out, we could not see its load event.
  function onAdded(img) {
    const state = states.get(img);
    if (!state || state.status === 'waiting') {
      start(img);
    } else if (state.epoch !== epoch) {
      hide(img);
      restoreOriginal(img, state);
      start(img);
    } else if (state.status === 'swapping' && img.complete && img.currentSrc === state.blurredUrl) {
      finishSwap(img, state);
    }
  }

  function addImagesIn(node) {
    if (isImage(node)) onAdded(node);
    else if (node.firstElementChild) node.querySelectorAll('img').forEach(onAdded);
  }

  function onMutations(records) {
    if (!active) return;
    const changed = new Set();
    for (const { type, target, addedNodes, attributeName } of records) {
      if (type === 'childList') {
        addedNodes.forEach(addImagesIn);
      } else if (isImage(target)) {
        if (attributeName !== DONE) {
          changed.add(target);
        } else if (!target.hasAttribute(DONE) && states.get(target)?.status === 'done') {
          // The page removed our mark: put it back, or the image stays hidden.
          quietly(() => target.setAttribute(DONE, ''));
        }
      } else if (target.localName === 'source' && target.parentElement?.localName === 'picture') {
        target.parentElement.querySelectorAll('img').forEach((img) => changed.add(img));
      }
    }
    changed.forEach(start);
  }

  const observer = new MutationObserver(onMutations);

  // ------------------------------------------------------------- on and off --
  // Address of the page in the address bar, also when we are inside an iframe.
  function siteHost() {
    const ancestors = location.ancestorOrigins;
    try {
      return new URL(ancestors?.length ? ancestors[ancestors.length - 1] : location.origin).hostname;
    } catch {
      return location.hostname;
    }
  }

  function applySettings(next) {
    settings = next;
    const on = settings.enabled && !settings.whitelist.includes(siteHost());
    const images = [...document.querySelectorAll('img')];
    active = false;
    epoch++;
    queue.clear();
    for (const img of images) {
      const state = states.get(img);
      if (!state) continue;
      if (on) hide(img); // before the original comes back
      state.job = ++jobCounter;
      restoreOriginal(img, state);
    }
    document.documentElement?.toggleAttribute(OFF, !on);
    active = on;
    if (on) images.forEach(start);
    faceBlurVideo.update(on); // see video.js
  }

  function loadSettings() {
    return chrome.storage.sync.get(DEFAULTS);
  }

  observer.observe(document, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['src', 'srcset', DONE],
  });
  // load/error do not bubble, but can be caught on the way down (capture).
  document.addEventListener('load', onLoad, true);
  document.addEventListener('error', onError, true);

  loadSettings().then(applySettings, () => applySettings(DEFAULTS));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && !dead) loadSettings().then(applySettings, () => {});
  });
})();
