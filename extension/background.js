// Face Blur Guard - service worker.
// Passes requests from web pages (content.js) to the offscreen document, which
// runs the AI, and passes the answers back. Every message has a "target" field
// so that each part of the extension only reacts to messages meant for it.

const OFFSCREEN_PAGE = 'offscreen.html';
const RETRY_DELAY_MS = 300;

let creating = null; // promise while the offscreen document is being created

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PAGE)],
  });
  if (contexts.length) return;
  // Many images ask at the same moment; only the first one creates the document.
  creating ??= chrome.offscreen
    .createDocument({
      url: OFFSCREEN_PAGE,
      reasons: ['BLOBS'],
      justification: 'Detect and blur faces in images locally, using canvas and WebGL.',
    })
    .finally(() => {
      creating = null;
    });
  await creating;
}

async function askOffscreen(message) {
  await ensureOffscreen();
  const response = await chrome.runtime.sendMessage(message);
  if (!response) throw new Error('no answer from offscreen document');
  return response;
}

async function check(request, sender) {
  const message = { target: 'offscreen', strict: Boolean(request.strict) };
  if (request.frame) {
    Object.assign(message, { frame: request.frame, stream: request.stream }); // from video.js
  } else {
    Object.assign(message, {
      url: String(request.url),
      strength: request.strength,
      pageOrigin: sender.origin ?? '', // told by Chrome, so a page cannot fake it
    });
  }
  try {
    return await askOffscreen(message);
  } catch {
    // The offscreen document may still be starting: wait a moment, try once more.
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    return askOffscreen(message);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.target !== 'background') return false;
  check(message, sender).then(sendResponse, (err) => sendResponse({ error: String(err?.message ?? err) }));
  return true; // the answer comes later
});

// Start the AI early, so the first page does not have to wait for it.
chrome.runtime.onInstalled.addListener(() => ensureOffscreen().catch(() => {}));
chrome.runtime.onStartup.addListener(() => ensureOffscreen().catch(() => {}));
