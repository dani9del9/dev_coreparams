const $ = id => document.getElementById(id);
let cfg;

function renderCombo(id, values, value) {
  const sel = $(id);
  sel.innerHTML = '';
  values.forEach(v => sel.add(new Option(v, v)));
  if (value && !values.includes(value)) sel.add(new Option(value, value));
  sel.value = value;
}

function renderBaseOptions() {
  renderCombo('base', BASE_VALUES, cfg.base);
  renderCombo('libmin', LIBMIN_VALUES, cfg.libmin);
  $('baseOn').checked = cfg.baseOn;
  $('libminOn').checked = cfg.libminOn;
  $('base').classList.toggle('off', !cfg.baseOn);
  $('libmin').classList.toggle('off', !cfg.libminOn);
}

function render() {
  $('enabled').checked = cfg.enabled;
  $('debug').checked = cfg.debug;
  $('hl').checked = cfg.hl;
  renderChips();
  renderBaseOptions();
  renderInject();
  document.body.classList.toggle('disabled', !cfg.enabled);
}

function flash(msg) {
  $('status').textContent = msg;
  $('status').title = msg;
  clearTimeout(flash.t);
  flash.t = setTimeout(() => ($('status').textContent = ''), 2000);
}

// ---- Deshacer (Ctrl+Z / Cmd+Z), hasta 10 pasos ----
// La pila se guarda en storage.local para que sobreviva al cerrar el popup.
const UNDO_MAX = 10;
let undoStack = [];
const snapshot = () => JSON.stringify(Object.fromEntries(Object.keys(DEFAULTS).map(k => [k, cfg[k]])));

async function pushUndo() {
  undoStack.push(snapshot());
  if (undoStack.length > UNDO_MAX) undoStack.shift();
  await chrome.storage.local.set({ undoStack });
}

async function undo() {
  if (!undoStack.length) { flash('Nada que deshacer'); return; }
  const prev = JSON.parse(undoStack.pop());
  await chrome.storage.local.set({ undoStack });
  Object.assign(cfg, prev);
  await chrome.storage.sync.set(cfg);
  render();
  flash('Deshecho (' + undoStack.length + ' más disponibles)');
}

document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z') {
    // Si estás escribiendo en el campo de dominio, deja el deshacer normal del texto.
    if (e.target.id === 'chipInput' && e.target.value) return;
    e.preventDefault();
    undo();
  }
});

async function save(patch, keepText, msg) {  // keepText: no re-pintar
  const changed = Object.keys(patch).some(k => cfg[k] !== patch[k]);
  if (!changed) return;
  await pushUndo();
  Object.assign(cfg, patch);
  await chrome.storage.sync.set(cfg);
  if (!keepText) render();
  flash(msg || 'Guardado · Ctrl+Z para deshacer');
}

$('enabled').addEventListener('change', e => save({ enabled: e.target.checked }));
$('debug').addEventListener('change', e => save({ debug: e.target.checked }));
$('hl').addEventListener('change', e => save({ hl: e.target.checked }));
$('base').addEventListener('change', e => save({ base: e.target.value }));
$('libmin').addEventListener('change', e => save({ libmin: e.target.value }));
$('baseOn').addEventListener('change', e => save({ baseOn: e.target.checked }));
$('libminOn').addEventListener('change', e => save({ libminOn: e.target.checked }));
// ---- Blacklist en modo chips ----
const blList = () => String(cfg.blacklist || '').split(/[\s,;]+/).map(s => s.trim()).filter(Boolean);

// Normaliza lo que se escribe: admite URLs completas, quita www., ruta y parámetros.
function normDomain(text) {
  let t = String(text).trim().toLowerCase();
  if (!t) return '';
  if (!/^[a-z]+:\/\//.test(t)) t = 'http://' + t;
  try { return new URL(t).hostname.replace(/^www\./, '').replace(/\.$/, ''); } catch { return ''; }
}

function renderChips() {
  const box = $('chips'), input = $('chipInput');
  box.querySelectorAll('.chip').forEach(c => c.remove());
  blList().forEach(d => {
    const chip = document.createElement('span');
    chip.className = 'chip';
    const label = document.createElement('span');
    label.textContent = d; label.title = d;
    const x = document.createElement('button');
    x.textContent = '×'; x.title = 'Quitar ' + d;
    x.addEventListener('click', e => { e.stopPropagation(); removeDomain(d); });
    chip.append(label, x);
    box.insertBefore(chip, input);
  });
}

async function addDomains(text) {
  const list = blList();
  const added = [];
  String(text).split(/[\s,;]+/).map(normDomain).filter(Boolean).forEach(d => {
    if (!list.includes(d)) { list.push(d); added.push(d); }
  });
  if (added.length) await save({ blacklist: list.join('\n') });
  return added;
}

async function removeDomain(d) {
  await save({ blacklist: blList().filter(x => x !== d).join('\n') }, false, d + ' quitado · Ctrl+Z para deshacer');
  $('chipInput').focus();
}

$('chips').addEventListener('click', () => $('chipInput').focus());
$('chipInput').addEventListener('keydown', async e => {
  const input = e.target;
  if (e.key === ' ' || e.key === 'Enter' || e.key === ',' || e.key === 'Tab' && input.value.trim()) {
    e.preventDefault();
    const v = input.value; input.value = '';
    await addDomains(v);
  } else if (e.key === 'Backspace' && !input.value) {
    const list = blList();
    if (list.length) removeDomain(list[list.length - 1]);
  }
});
$('chipInput').addEventListener('blur', e => {
  const v = e.target.value; e.target.value = '';
  if (v.trim()) addDomains(v);
});
$('chipInput').addEventListener('paste', e => {
  const text = e.clipboardData.getData('text');
  if (/[\s,;]/.test(text.trim())) { e.preventDefault(); addDomains(text); }
});
// Si se cierra el popup con texto a medio escribir, guardarlo igualmente.
window.addEventListener('pagehide', () => { const v = $('chipInput').value; if (v.trim()) addDomains(v); });

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab && tab.url && /^https?:/.test(tab.url) ? tab : null;
}

$('addBlack').addEventListener('click', async () => {
  const tab = await activeTab();
  const domain = tab && cleanDomain(tab.url);
  if (!domain) { flash('Ábrelo desde el icono estando en una web'); return; }

  if (inList(domain, cfg.blacklist)) {
    flash(domain + ' ya está en la blacklist');
  } else {
    await addDomains(domain);
    flash(domain + ' añadido a la blacklist');
  }
  // Deja la pestaña actual sin los parámetros core_*
  const clean = stripParams(tab.url);
  if (clean) chrome.tabs.update(tab.id, { url: clean });
});

$('reload').addEventListener('click', async () => {
  const tab = await activeTab();
  if (!tab) { flash('Ábrelo desde el icono estando en una web'); return; }
  // Al recargar, el background vuelve a poner los parámetros con la config actual.
  chrome.tabs.reload(tab.id);
  window.close();
});

// ---- Debug injection ----
const IN_POPUP = new URLSearchParams(location.search).has('popup');
let inj = { ...INJECT_DEFAULTS };

function fmtSize(n) { return n < 1024 ? n + ' B' : (n / 1024).toFixed(1) + ' KB'; }
function fmtDate(t) {
  if (!t) return '';
  const d = new Date(t);
  return d.toLocaleDateString('es-ES', { day: '2-digit', month: '2-digit' }) + ' ' +
         d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
}

function renderInject() {
  $('injectOn').checked = cfg.injectOn;
  $('injectWhen').value = cfg.injectWhen;
  const f = $('injFile');
  if (inj.injectCode) {
    f.textContent = inj.injectFile || 'script.js';
    f.title = `${inj.injectFile} · ${fmtSize(new Blob([inj.injectCode]).size)} · cargado ${fmtDate(inj.injectDate)}`;
    f.className = 'loaded';
  } else {
    f.textContent = 'Ningún archivo cargado'; f.title = ''; f.className = 'muted';
  }
  $('injClear').hidden = !inj.injectCode;
  refreshInjectWarning();
}

async function refreshInjectWarning() {
  const w = $('injWarn');
  if (!cfg.injectOn) { w.hidden = true; return; }
  if (!inj.injectCode) {
    w.hidden = false; w.textContent = 'Carga un archivo .js para que se inyecte.'; return;
  }
  const st = await userScriptsStatus();
  if (st.ok) { w.hidden = true; syncInjection().catch(() => {}); return; }
  w.hidden = false; w.textContent = '';
  const msg = document.createElement('div');
  const btn = document.createElement('button');
  btn.className = 'secondary';
  if (st.reason === 'chrome-toggle') {
    msg.textContent = 'Chrome no deja inyectar todavía: activa «Permitir scripts de usuario» en los detalles de la extensión.';
    btn.textContent = 'Abrir detalles de la extensión';
    btn.onclick = () => chrome.tabs.create({ url: 'chrome://extensions/?id=' + chrome.runtime.id });
  } else if (st.reason === 'chrome-reload') {
    msg.textContent = 'Chrome tiene cargada una versión antigua de la extensión.';
    btn.textContent = 'Recargar la extensión';
    btn.onclick = () => chrome.runtime.reload();
  } else {
    msg.textContent = 'Firefox necesita permiso para ejecutar scripts de usuario en las páginas.';
    btn.textContent = 'Conceder permiso';
    btn.onclick = async () => {
      if (IN_POPUP) { chrome.runtime.openOptionsPage(); window.close(); return; }
      try { await chrome.permissions.request({ permissions: ['userScripts'], origins: ['<all_urls>'] }); } catch {}
      refreshInjectWarning();
    };
  }
  w.append(msg, btn);
}

$('injectOn').addEventListener('change', e => save({ injectOn: e.target.checked }));
$('injectWhen').addEventListener('change', e => save({ injectWhen: e.target.value }));

$('injLoad').addEventListener('click', () => {
  // En Firefox el popup se cierra al abrir el selector de archivos: se hace desde la pestaña de opciones.
  if (isFirefox && IN_POPUP) { chrome.runtime.openOptionsPage(); window.close(); return; }
  $('injInput').click();
});

$('injInput').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  if (file.size > 2 * 1024 * 1024) { flash('El archivo es demasiado grande (máx. 2 MB)'); return; }
  inj = { injectCode: await file.text(), injectFile: file.name, injectDate: Date.now() };
  await chrome.storage.local.set(inj);
  if (!cfg.injectOn) await save({ injectOn: true }, true);
  renderInject();
  flash(file.name + ' cargado');
});

$('injClear').addEventListener('click', async () => {
  inj = { ...INJECT_DEFAULTS };
  await chrome.storage.local.set(inj);
  renderInject();
  flash('Archivo quitado');
});

Promise.all([getConfig(), chrome.storage.local.get({ undoStack: [], ...INJECT_DEFAULTS })]).then(([c, l]) => {
  cfg = c;
  undoStack = Array.isArray(l.undoStack) ? l.undoStack.slice(-UNDO_MAX) : [];
  inj = { injectCode: l.injectCode, injectFile: l.injectFile, injectDate: l.injectDate };
  render();
});
$('ver').textContent = 'v' + chrome.runtime.getManifest().version;

