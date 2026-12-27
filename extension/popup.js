// Face Blur Guard - popup. Reads and writes the settings in chrome.storage.sync.
// Open pages notice the change by themselves (see content.js).

const DEFAULTS = { enabled: true, whitelist: [] };

const $ = (id) => document.getElementById(id);
let settings = { ...DEFAULTS };
let currentSite = null; // hostname of the open tab, null for chrome:// pages etc.

function render() {
  $('enabled').checked = settings.enabled;

  const button = $('toggleSite');
  button.disabled = !currentSite;
  if (!currentSite) button.textContent = 'এই page-এ extension কাজ করে না';
  else if (settings.whitelist.includes(currentSite)) button.textContent = 'এই site-এ আবার চালু করো';
  else button.textContent = 'এই site-এ বন্ধ রাখো';
  button.title = currentSite ?? '';

  $('sitesTitle').hidden = settings.whitelist.length === 0;
  $('sites').replaceChildren(
    ...settings.whitelist.map((site) => {
      const item = document.createElement('li');
      const name = document.createElement('span');
      name.textContent = site;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = 'মুছে ফেলো';
      remove.setAttribute('aria-label', `${site} মুছে ফেলো`);
      remove.addEventListener('click', () => save({ whitelist: settings.whitelist.filter((other) => other !== site) }));
      item.append(name, remove);
      return item;
    }),
  );
}

async function save(change) {
  try {
    await chrome.storage.sync.set(change);
    settings = { ...settings, ...change };
    $('error').hidden = true;
  } catch (err) {
    $('error').textContent = `Save করা যায়নি: ${err.message}`;
    $('error').hidden = false;
  }
  render();
}

async function init() {
  settings = await chrome.storage.sync.get(DEFAULTS);
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  try {
    const url = new URL(tab.url);
    if (/^https?:$/.test(url.protocol)) currentSite = url.hostname;
  } catch {
    // no usable address in this tab
  }
  render();
}

$('enabled').addEventListener('change', (event) => save({ enabled: event.target.checked }));
$('toggleSite').addEventListener('click', () => {
  const { whitelist } = settings;
  save({
    whitelist: whitelist.includes(currentSite)
      ? whitelist.filter((site) => site !== currentSite)
      : [...whitelist, currentSite].sort(),
  });
});

init();
