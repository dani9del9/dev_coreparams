// En Chrome (service worker) cargamos common.js; en Firefox ya viene en el manifest.
if (typeof buildUrl === 'undefined' && typeof importScripts === 'function') {
  importScripts('common.js');
}

// Freno anti-bucle: si otra extensión (p. ej. una copia antigua de esta) vuelve a
// cambiar la URL, no nos peleamos con ella eternamente.
const hits = {};
function tooManyRedirects(tabId) {
  const now = Date.now();
  hits[tabId] = (hits[tabId] || []).filter(t => now - t < 5000);
  hits[tabId].push(now);
  return hits[tabId].length > 3;
}

chrome.webNavigation.onBeforeNavigate.addListener(async (details) => {
  if (details.frameId !== 0) return; // solo la página principal, no iframes
  checkInjectionSoon();
  const cfg = await getConfig();
  if (!cfg.enabled) return;
  const newUrl = buildUrl(details.url, cfg);
  if (newUrl && !tooManyRedirects(details.tabId)) chrome.tabs.update(details.tabId, { url: newUrl });
});

// ---------- Icono ----------
// 'base' = color · 'dot' = color + punto lila (actúa en la pestaña) · 'off' = blanco y negro (inactiva)
const ICON_SIZES = [16, 32];
const iconCache = {};

async function drawIcon(variant) {
  if (iconCache[variant]) return iconCache[variant];
  const out = {};
  for (const size of ICON_SIZES) {
    const blob = await (await fetch(chrome.runtime.getURL(`icons/icon${size}.png`))).blob();
    const bmp = await createImageBitmap(blob);
    const c = new OffscreenCanvas(size, size);
    const ctx = c.getContext('2d');
    ctx.drawImage(bmp, 0, 0, size, size);
    if (variant === 'off') {
      // Blanco y negro (a mano, para no depender de ctx.filter)
      const img = ctx.getImageData(0, 0, size, size), d = img.data;
      for (let i = 0; i < d.length; i += 4) {
        const l = Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
        d[i] = d[i + 1] = d[i + 2] = l;
      }
      out[size] = img;
      continue;
    }
    if (variant === 'dot') {
      // Arriba a la derecha, en el hueco que deja el hexágono
      const r = size * 0.19;
      const cx = size - r - size * 0.03, cy = r + size * 0.03;
      ctx.beginPath(); ctx.arc(cx, cy, r + size * 0.05, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff'; ctx.fill();               // borde blanco para que destaque
      ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fillStyle = '#b793da'; ctx.fill();               // lila
    }
    out[size] = ctx.getImageData(0, 0, size, size);
  }
  return (iconCache[variant] = out);
}

function variantFor(url, cfg) {
  if (!cfg.enabled) return 'off';
  return actsOn(url, cfg) ? 'dot' : 'base';
}

// ¿Actúa la extensión en esta URL? (activa, http/https y fuera de la blacklist)
function actsOn(url, cfg) {
  if (!cfg.enabled || !url) return false;
  try {
    const u = new URL(url);
    return (u.protocol === 'http:' || u.protocol === 'https:') && !inList(u.hostname, cfg.blacklist);
  } catch { return false; }
}

async function updateTabIcon(tab, cfg) {
  if (!tab || tab.id < 0) return;
  try {
    await chrome.action.setIcon({ tabId: tab.id, imageData: await drawIcon(variantFor(tab.url, cfg)) });
    await chrome.action.setBadgeText({ tabId: tab.id, text: '' });
  } catch { /* la pestaña puede haberse cerrado */ }
}

async function updateAllIcons() {
  const cfg = await getConfig();
  try {
    await chrome.action.setBadgeText({ text: '' });
    await chrome.action.setIcon({ imageData: await drawIcon(cfg.enabled ? 'base' : 'off') });
    for (const t of await chrome.tabs.query({})) updateTabIcon(t, cfg);
  } catch {}
}

chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (info.url || info.status) updateTabIcon(tab, await getConfig());
});
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try { updateTabIcon(await chrome.tabs.get(tabId), await getConfig()); } catch {}
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && (changes.enabled || changes.blacklist)) updateAllIcons();
});
chrome.runtime.onStartup.addListener(updateAllIcons);
chrome.runtime.onInstalled.addListener(updateAllIcons);
updateAllIcons();


// ---------- Debug injection ----------
// Se re-registra cuando cambia algo que le afecta.
let syncTimer;
function syncInjectionSoon() {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => syncInjection().catch(() => {}), 100);
}
const INJECT_KEYS = ['enabled', 'blacklist', 'injectOn', 'injectWhen', 'injectCode', 'injectFile'];
chrome.storage.onChanged.addListener(changes => {
  if (Object.keys(changes).some(k => INJECT_KEYS.includes(k))) syncInjectionSoon();
});

// Por si el permiso o «Permitir scripts de usuario» se activó después: al navegar
// se comprueba (como mucho cada 3 s) que el script esté registrado.
let lastCheck = 0;
async function checkInjectionSoon() {
  const now = Date.now();
  if (now - lastCheck < 3000) return;
  lastCheck = now;
  try {
    const cfg = await getConfig();
    if (!cfg.enabled || !cfg.injectOn) return;
    if (!(await userScriptsStatus()).ok) return;
    const have = (await chrome.userScripts.getScripts()).some(s => s.id === INJECT_ID);
    if (!have) syncInjectionSoon();
  } catch {}
}

chrome.runtime.onStartup.addListener(syncInjectionSoon);
chrome.runtime.onInstalled.addListener(syncInjectionSoon);
try { chrome.permissions.onAdded.addListener(syncInjectionSoon); } catch {}
syncInjectionSoon();
