// Código compartido entre el background y la página de configuración.

// Valores posibles de core_base
const BASE_VALUES = ['pre', 'pro', '..', 'ftp'];
// Valores posibles de core_lib_min
const LIBMIN_VALUES = ['lib', 'min'];

const DEFAULTS = {
  enabled: true,             // la extensión está activa
  base: 'pre',               // valor de core_base
  baseOn: true,              // añadir core_base
  libmin: 'lib',             // valor de core_lib_min
  libminOn: true,            // añadir core_lib_min
  debug: false,              // core_debug
  hl: false,                 // core_hl
  blacklist: '',             // dominios donde NO aplicar (uno por línea)
  injectOn: false,           // debug injection activada
  injectWhen: 'start'        // 'start' = antes de cargar, 'end' = después de cargar
};
// El contenido del .js va en storage.local (sync tiene un límite de 8 KB por clave).
const INJECT_DEFAULTS = { injectCode: '', injectFile: '', injectDate: 0 };

async function getConfig() {
  const stored = await chrome.storage.sync.get(DEFAULTS);
  const cfg = { ...DEFAULTS, ...stored };
  // Migración: antes "(no añadir)" se guardaba como valor vacío.
  if (!cfg.base) { cfg.base = DEFAULTS.base; cfg.baseOn = false; }
  if (!cfg.libmin) { cfg.libmin = DEFAULTS.libmin; cfg.libminOn = false; }
  return cfg;
}

function parseList(text) {
  return String(text || '')
    .split(/[\s,;]+/)
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
}

// true si host coincide con algún dominio de la lista (incluye subdominios)
function inList(host, text) {
  host = host.toLowerCase();
  return parseList(text).some(d => host === d || host.endsWith('.' + d));
}

// Dominio "limpio" para la blacklist: solo el host, sin www., ruta ni parámetros.
function cleanDomain(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.hostname.toLowerCase().replace(/^www\./, '');
  } catch { return ''; }
}

// Quita de la URL los parámetros core_* (deja el resto intacto).
function stripParams(urlStr) {
  let u;
  try { u = new URL(urlStr); } catch { return null; }
  const parts = u.search.slice(1).split('&').filter(Boolean);
  const kept = parts.filter(p => !PARAM_KEYS.includes(safeDecode(p.split('=')[0])));
  if (kept.length === parts.length) return null;
  u.search = kept.length ? '?' + kept.join('&') : '';
  return u.toString();
}

function safeDecode(s) {
  try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch { return s; }
}

const PARAM_KEYS = ['core_base', 'core_lib_min', 'core_debug', 'core_hl'];

// Devuelve la URL ajustada, o null si no hay que tocarla.
// Solo se añaden los parámetros activos (toggles a true, combo con valor);
// los desactivados se eliminan de la URL si estaban.
function buildUrl(urlStr, cfg) {
  let u;
  try { u = new URL(urlStr); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (inList(u.hostname, cfg.blacklist)) return null; // dominio en la blacklist

  const want = {};
  if (cfg.baseOn && cfg.base) want.core_base = cfg.base;
  if (cfg.libminOn && cfg.libmin) want.core_lib_min = cfg.libmin;
  if (cfg.debug) want.core_debug = 'true';
  if (cfg.hl) want.core_hl = 'true';

  // ¿La URL ya está exactamente como debe? Entonces no hacemos nada.
  const current = new URLSearchParams(u.search);
  const allOk = PARAM_KEYS.every(k =>
    k in want ? current.getAll(k).length === 1 && current.get(k) === want[k]
              : !current.has(k));
  if (allOk) return null;

  // Reconstruimos la query respetando el resto de parámetros tal cual vienen.
  const kept = u.search.slice(1).split('&').filter(part => {
    if (!part) return false;
    const name = safeDecode(part.split('=')[0]);
    return !PARAM_KEYS.includes(name);
  });
  const added = Object.keys(want).map(k => `${k}=${encodeURIComponent(want[k])}`);
  const all = kept.concat(added);
  u.search = all.length ? '?' + all.join('&') : '';
  return u.toString();
}

// ---------- Debug injection (API userScripts, como en dmena_request) ----------
const INJECT_ID = 'cp_debug_injection';
const isFirefox = typeof navigator !== 'undefined' && navigator.userAgent.includes('Firefox');

// ¿Se puede usar la API? En Chrome hay que activar «Permitir scripts de usuario» en los
// detalles de la extensión; en Firefox es un permiso opcional que hay que conceder.
async function userScriptsStatus() {
  if (isFirefox) {
    let granted = false;
    try { granted = await chrome.permissions.contains({ permissions: ['userScripts'], origins: ['<all_urls>'] }); } catch {}
    if (!granted) return { ok: false, reason: 'firefox-permission' };
  } else if (!(chrome.runtime.getManifest().permissions || []).includes('userScripts')) {
    return { ok: false, reason: 'chrome-reload' }; // Chrome tiene cargado un manifest antiguo
  }
  try {
    if (!chrome.userScripts) throw 0;
    await chrome.userScripts.getScripts();
    return { ok: true };
  } catch {
    return { ok: false, reason: isFirefox ? 'firefox-permission' : 'chrome-toggle' };
  }
}

// Envuelve el código: momento de ejecución y errores avisados en consola.
function wrapInjectCode(code, when, fileName) {
  const name = JSON.stringify(fileName || 'debug injection');
  const body = `try {\n${code}\n} catch (e) { console.error('[Core Params] Error en ' + ${name} + ':', e); }`;
  const run = when === 'end'
    ? `const __cp_run = () => { ${body} };\nif (document.readyState === 'complete') __cp_run(); else window.addEventListener('load', __cp_run, { once: true });`
    : body;
  return `(function () {\n${run}\n})();`;
}

// Mismas páginas que los parámetros: http/https, salvo los dominios de la blacklist.
function injectExcludes(blacklist) {
  return parseList(blacklist)
    .filter(d => /^[a-z0-9.-]+$/.test(d))
    .flatMap(d => [`*://${d}/*`, `*://*.${d}/*`]);
}

// Registra (o quita) el script según la configuración. Devuelve { ok, active, reason }.
async function syncInjection() {
  const cfg = await getConfig();
  const local = await chrome.storage.local.get(INJECT_DEFAULTS);
  const active = cfg.enabled && cfg.injectOn && !!String(local.injectCode).trim();
  const status = await userScriptsStatus();
  if (!status.ok) return { ok: !active, active, reason: status.reason };
  const us = chrome.userScripts;
  const existing = (await us.getScripts()).map(s => s.id).filter(id => id === INJECT_ID);
  if (existing.length) await us.unregister({ ids: existing });
  if (!active) return { ok: true, active: false };
  await us.register([{
    id: INJECT_ID,
    matches: ['http://*/*', 'https://*/*'],
    excludeMatches: injectExcludes(cfg.blacklist),
    js: [{ code: wrapInjectCode(local.injectCode, cfg.injectWhen, local.injectFile) }],
    runAt: cfg.injectWhen === 'end' ? 'document_idle' : 'document_start',
    world: 'MAIN',
    allFrames: false
  }]);
  return { ok: true, active: true };
}
