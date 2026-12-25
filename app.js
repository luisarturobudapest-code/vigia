/* Vigía — teléfonos viejos como cámaras de vigilancia.
   Un teléfono es el "panel" (hasta 2 a la vez) y los demás son "cámaras" (hasta 10).
   El video va directo entre teléfonos por WebRTC; PeerJS solo hace la presentación inicial. */
'use strict';
{
const MAX_CAMS = 10, MAX_PANELS = 2, RETENTION_DAYS = 10, CLIP_SECONDS = 10, PROTO = 7;
const VERSION = 'vigia-v8'; // igual que CACHE en sw.js: si difieren, hay versión nueva publicada
const EVENT_LABEL = { motion: 'Movimiento', noise: 'Ruido fuerte', lost: 'Cámara sin señal', stopped: 'Cámara detenida', hidden: 'Vigía salió de la pantalla', sensor: 'La cámara dejó de dar imagen', battery: 'Batería baja' };
const reasonText = r => ({ manual: 'manual', noise: 'ruido' }[r] || 'movimiento');
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

/* ---------- almacenamiento simple ---------- */
const store = {
  get(k, d) { try { const v = localStorage.getItem('vigia.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('vigia.' + k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem('vigia.' + k); } catch {} }
};

/* ---------- IndexedDB: grabaciones y movimientos ---------- */
let dbp;
function db() {
  return dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open('vigia', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('clips', { keyPath: 'id' }).createIndex('ts', 'ts');
      d.createObjectStore('events', { keyPath: 'id' }).createIndex('ts', 'ts');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function dbPut(st, obj) { const d = await db(); return new Promise((res, rej) => { const t = d.transaction(st, 'readwrite'); t.objectStore(st).put(obj); t.oncomplete = res; t.onerror = () => rej(t.error); }); }
async function dbAll(st) { const d = await db(); return new Promise((res, rej) => { const r = d.transaction(st).objectStore(st).getAll(); r.onsuccess = () => res(r.result.sort((a, b) => b.ts - a.ts)); r.onerror = () => rej(r.error); }); }
async function dbDel(st, id) { const d = await db(); return new Promise(res => { const t = d.transaction(st, 'readwrite'); t.objectStore(st).delete(id); t.oncomplete = res; }); }
async function dbClear(st) { const d = await db(); return new Promise(res => { const t = d.transaction(st, 'readwrite'); t.objectStore(st).clear(); t.oncomplete = res; }); }
async function purgeOld() {
  const limit = Date.now() - RETENTION_DAYS * 864e5;
  for (const st of ['clips', 'events']) {
    try { for (const x of await dbAll(st)) if (x.ts < limit) await dbDel(st, x.id); } catch {}
  }
}
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

/* ---------- utilidades de interfaz ---------- */
function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + kind; el.textContent = msg;
  $('toasts').append(el);
  setTimeout(() => el.remove(), 5000);
}
function ask(text) {
  return new Promise(res => {
    const d = $('dlg'); $('dlg-text').textContent = text;
    d.onclose = () => res(d.returnValue === 'yes');
    d.showModal();
  });
}
function fmtTime(ts) {
  const d = new Date(ts), now = new Date();
  const hm = d.toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return 'Hoy ' + hm;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'Ayer ' + hm;
  return d.toLocaleDateString('es', { day: 'numeric', month: 'short' }) + ' ' + hm;
}
const fmtSize = b => b > 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' KB';
function show(view) { for (const v of document.querySelectorAll('.view')) v.classList.toggle('hidden', v.id !== 'v-' + view); }
function playClip(clip) {
  const url = URL.createObjectURL(clip.blob);
  const v = $('player-video'); v.src = url;
  const ext = (clip.mime || '').includes('mp4') ? 'mp4' : 'webm';
  $('player-dl').href = url;
  $('player-dl').download = `vigia-${(clip.camName || 'camara').replace(/\W+/g, '_')}-${new Date(clip.ts).toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${ext}`;
  const d = $('player');
  d.onclose = () => { v.pause(); v.removeAttribute('src'); URL.revokeObjectURL(url); };
  d.showModal(); v.play().catch(() => {});
}
$('player-close').onclick = () => $('player').close();

/* ---------- diagnóstico: lo que va pasando, visible en pantalla ---------- */
const diag = [];
function log(msg) {
  const t = new Date().toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  diag.unshift(t + '  ' + msg); diag.length = Math.min(diag.length, 60);
  for (const el of document.querySelectorAll('.diag-log')) el.textContent = diag.join('\n');
}
const ERR = {
  'peer-unavailable': 'el otro teléfono no está abierto',
  'unavailable-id': 'ese nombre de conexión ya está en uso',
  network: 'sin conexión con el servidor de enlace',
  'server-error': 'el servidor de enlace falló',
  'socket-error': 'error de conexión con el servidor de enlace',
  'socket-closed': 'se cerró la conexión con el servidor de enlace',
  'browser-incompatible': 'este navegador no soporta video en directo (WebRTC)',
  webrtc: 'falló la conexión directa entre teléfonos'
};
const errText = e => (ERR[e?.type] || e?.type || 'error') + (e?.message ? ' (' + String(e.message).slice(0, 90) + ')' : '');
const ICE = { checking: 'buscando camino entre teléfonos…', connected: 'conexión lista ✓', completed: 'conexión lista ✓', disconnected: 'conexión directa interrumpida', failed: 'NO se pudo conectar directamente (la red bloquea la conexión)', closed: 'conexión cerrada' };

/* ---------- sonido ---------- */
let actx;
function audio() { try { actx ||= new (window.AudioContext || window.webkitAudioContext)(); if (actx.state === 'suspended') actx.resume(); } catch {} return actx; }
function beep() {
  const a = audio(); if (!a) return;
  const o = a.createOscillator(), g = a.createGain();
  o.frequency.value = 880; g.gain.value = 0.15;
  o.connect(g).connect(a.destination); o.start(); o.stop(a.currentTime + 0.18);
}
let siren = null;
function sirenOn() {
  const a = audio(); if (!a || siren) return;
  const o = a.createOscillator(), lfo = a.createOscillator(), lg = a.createGain(), g = a.createGain();
  o.type = 'sawtooth'; o.frequency.value = 900;
  lfo.frequency.value = 1.6; lg.gain.value = 350;
  lfo.connect(lg).connect(o.frequency);
  g.gain.value = 1; o.connect(g).connect(a.destination);
  o.start(); lfo.start();
  siren = { o, lfo };
  $('alarm-banner').classList.remove('hidden');
  try { navigator.vibrate?.([600, 300, 600, 300, 600]); } catch {}
}
function sirenOff() {
  if (siren) { try { siren.o.stop(); siren.lfo.stop(); } catch {} siren = null; }
  $('alarm-banner').classList.add('hidden');
}

/* ---------- casa y conexión ---------- */
const ALPHA = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newCode() { const a = new Uint32Array(12); crypto.getRandomValues(a); const s = [...a].map(n => ALPHA[n % ALPHA.length]).join(''); return s.slice(0, 4) + '-' + s.slice(4, 8) + '-' + s.slice(8); }
const normCode = c => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const pretty = c => { const n = normCode(c); return n.match(/.{1,4}/g)?.join('-') || ''; };
const peerBase = () => 'vigia-' + normCode(store.get('home', '')).toLowerCase();
const panelId = n => peerBase() + '-p' + n;
/* Servidor intermediario (TURN): se usa solo cuando la conexión directa no es posible
   (mismo wifi con aislamiento de clientes, datos móviles con CGNAT…). Se guarda solo en el teléfono. */
const STUN = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }];
function parseTurn(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  const api = t.match(/https:\/\/[\w.-]+\/api\/v1\/turn\/credentials\?apiKey=[\w-]+/i);
  if (api) return { api: api[0] };
  const urls = [...new Set(t.match(/turns?:[^\s"'`,\]\}]+/gi) || [])];
  const user = t.match(/user(?:name)?["']?\s*[:=]\s*["'`]?([^"'`\s,}]+)/i)?.[1];
  const cred = t.match(/(?:credential|password)["']?\s*[:=]\s*["'`]?([^"'`\s,}]+)/i)?.[1];
  if (!urls.length || !user || !cred) return null;
  return { servers: [{ urls, username: user, credential: cred }] };
}
let turnCache = null;
async function loadIce() {
  const cfg = store.get('turn', null);
  if (!cfg) return [];
  if (cfg.servers) return cfg.servers;
  if (cfg.api) {
    if (turnCache && Date.now() - turnCache.at < 6 * 36e5) return turnCache.list;
    try {
      const r = await fetch(cfg.api); const list = await r.json();
      if (Array.isArray(list) && list.length) { turnCache = { at: Date.now(), list }; store.set('turnLast', list); return list; }
    } catch {}
    return store.get('turnLast', []);
  }
  return [];
}
function relayWorks(list) {
  return new Promise(res => {
    let pc; try { pc = new RTCPeerConnection({ iceServers: list, iceTransportPolicy: 'relay' }); } catch { return res(false); }
    const done = v => { clearTimeout(t); try { pc.close(); } catch {} res(v); };
    const t = setTimeout(() => done(false), 8000);
    pc.onicecandidate = e => { if (e.candidate && / relay /.test(e.candidate.candidate)) done(true); };
    pc.createDataChannel('x'); pc.createOffer().then(o => pc.setLocalDescription(o)).catch(() => done(false));
  });
}
let extraIce = [];
function peerOpts() {
  const srv = store.get('server', null); // para pruebas: ?srv=host:puerto
  const o = { debug: 0, config: { iceServers: [...STUN, ...extraIce] } };
  if (srv) { const [host, port] = srv.split(':'); Object.assign(o, { host, port: +port || 443, path: '/', secure: location.protocol === 'https:' && port != '9000' }); }
  return o;
}
/* ---------- Telegram: avisos cuando ningún panel está mirando ----------
   La cámara escribe directamente al bot del usuario. La clave se guarda solo en sus teléfonos. */
async function tgApi(token, method, fields = {}) {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) Array.isArray(v) ? f.append(k, v[0], v[1]) : f.append(k, v);
  // sin campos se pide por GET: un formulario vacío puede volver con la respuesta en blanco
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, Object.keys(fields).length ? { method: 'POST', body: f } : { cache: 'no-store' });
  let j; try { j = JSON.parse(await res.text()); } catch { throw new Error('respuesta no válida (código ' + res.status + ')'); }
  if (!j.ok) throw new Error(j.description || 'error ' + res.status);
  return j.result;
}
const tgText = (cfg, text) => tgApi(cfg.token, 'sendMessage', { chat_id: cfg.chat, text });
function tgClip(cfg, blob, caption) {
  const mp4 = blob.type.includes('mp4');
  return tgApi(cfg.token, mp4 ? 'sendVideo' : 'sendDocument', { chat_id: cfg.chat, caption, [mp4 ? 'video' : 'document']: [blob, 'vigia.' + (mp4 ? 'mp4' : 'webm')] });
}
function appUrl() { return location.origin + location.pathname; }

/* ---------- navegador: en Xiaomi el lector de QR abre Mi Browser o una ventana interna ---------- */
{
  const ua = navigator.userAgent;
  const isAndroid = /Android/i.test(ua);
  const isChrome = /Chrome\//.test(ua) && !/; wv\)|MiuiBrowser|XiaoMi|SamsungBrowser|EdgA|OPR\/|YaBrowser|UCBrowser|HeyTapBrowser|FBAN|FBAV|Instagram|Line\//i.test(ua);
  const bad = isAndroid && !isChrome && !/Firefox\//.test(ua);
  if (bad || !window.RTCPeerConnection || !navigator.mediaDevices?.getUserMedia) {
    $('browser-warn').classList.remove('hidden');
    const u = new URL(location.href);
    $('open-chrome').href = isAndroid
      ? `intent://${u.host}${u.pathname}${u.search}${u.hash}#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=${encodeURIComponent('https://play.google.com/store/apps/details?id=com.android.chrome')};end`
      : u.href;
    if (!isAndroid) $('open-chrome').textContent = 'Abre este enlace en Safari o Chrome';
    $('warn-close').onclick = () => $('browser-warn').classList.add('hidden');
  }
}

/* ---------- actualización automática ----------
   Mira cada 15 min si hay versión nueva. Cada pantalla decide cuándo es buen momento para recargar. */
let updateReady = null;
async function checkUpdate() {
  try {
    const v = (await (await fetch('sw.js', { cache: 'no-store' })).text()).match(/CACHE = '([\w-]+)'/)?.[1];
    updateReady = v && v !== VERSION ? v : null;
  } catch {}
}
function applyUpdate() {
  const t = store.get('updTry', {}); // si la recarga aún trae la versión vieja, no se insiste en bucle
  if (!updateReady || (t.v === updateReady && Date.now() - t.at < 30 * 60e3)) return false;
  store.set('updTry', { v: updateReady, at: Date.now() });
  log('Actualizando Vigía…'); location.reload(); return true;
}
setTimeout(checkUpdate, 20000); setInterval(checkUpdate, 15 * 60e3);

/* ---------- arranque ---------- */
const qs = new URLSearchParams(location.search);
if (qs.get('srv')) store.set('server', qs.get('srv'));
if (qs.get('casa')) {
  store.set('home', pretty(qs.get('casa')));
  store.set('role', qs.get('modo') === 'panel' ? 'panel' : 'camara');
  history.replaceState(null, '', location.pathname + location.hash);
}
purgeOld(); setInterval(purgeOld, 36e5);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
let installEvt = null;
addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; $('install-btn').classList.remove('hidden'); });
$('install-btn').onclick = async () => { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice; installEvt = null; $('install-btn').classList.add('hidden'); };

function route() {
  const role = store.get('role', null);
  if (role === 'panel' && store.get('home')) return Panel.start();
  if (role === 'camara' && store.get('home')) return Cam.open();
  show('inicio');
}
$('pick-panel').onclick = () => { if (!store.get('home')) store.set('home', newCode()); store.set('role', 'panel'); route(); };
$('pick-cam').onclick = () => { $('join-form').classList.remove('hidden'); $('join-code').focus(); };
$('join-form').onsubmit = e => {
  e.preventDefault();
  const c = normCode($('join-code').value);
  if (c.length !== 12) return toast('El código tiene 12 letras y números, como K7MQ-29TX-PL4D.', 'warn');
  store.set('home', pretty(c)); store.set('role', 'camara'); route();
};

/* =================================================================
   PANEL
   ================================================================= */
const Panel = (() => {
  let peer = null, myN = 0, started = false;
  const live = new Map();          // camId -> {conn, stream, call}
  const pending = new Map();       // video que llegó antes que la conexión de datos
  let known = store.get('cams', {}); // camId -> {name, lastSeen}
  const saveKnown = () => store.set('cams', known);
  let actFilter = 'clips';

  function start() {
    show('panel');
    if (!started) {
      started = true; bindUi(); connect(1);
      // las cámaras vistas hace poco deben volver; si no, se avisa
      for (const [id, k] of Object.entries(known)) if (!k.stopped && Date.now() - (k.lastSeen || 0) < 864e5) lost.set(id, { since: Date.now() + 15000 });
      setInterval(watch, 5000);
    }
    tab(location.hash.slice(1) || 'panel');
    renderAll();
  }

  async function connect(n) {
    myN = n;
    setStatus('Conectando…');
    extraIce = await loadIce();
    if (extraIce.length && n === 1) log('Panel: intermediario (TURN) activado');
    peer = new Peer(panelId(n), peerOpts());
    log('Panel: conectando al servidor de enlace como panel ' + n + '…');
    peer.on('open', () => { setStatus('En línea · panel ' + n, 'ok'); log('Panel: en línea ✓ · casa ' + store.get('home') + ' · esperando cámaras'); });
    peer.on('connection', c => { log('Panel: una cámara está llamando…'); toast('Una cámara se está conectando…'); onConn(c); });
    peer.on('call', call => {
      log('Panel: recibiendo video de una cámara…');
      call.on('iceStateChanged', st => log('Panel · video: ' + (ICE[st] || st)));
      call.answer();
      call.on('stream', s => { const c = live.get(call.peer); if (c) { c.stream = s; c.call = call; renderGrid(); } else pending.set(call.peer, { s, call }); });
      call.on('close', () => {});
    });
    peer.on('disconnected', () => { setStatus('Reconectando…', 'bad'); log('Panel: se perdió el servidor de enlace, reconectando…'); retrySoon(3000); });
    peer.on('error', e => {
      log('Panel: error · ' + errText(e));
      if (e.type === 'unavailable-id') {
        peer.destroy();
        if (n < MAX_PANELS) return connect(n + 1);
        setStatus('Ya hay dos paneles abiertos', 'bad');
        toast('Ya hay dos paneles abiertos para esta casa. Cierra uno y recarga.', 'warn');
        setTimeout(() => connect(1), 15000);
      } else if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(e.type)) {
        setStatus('Sin conexión, reintentando…', 'bad');
        retrySoon(5000);
      }
    });
  }
  // un solo reintento a la vez: varios a la vez se pisaban entre sí
  let relinkT = 0;
  function retrySoon(ms) {
    clearTimeout(relinkT);
    relinkT = setTimeout(() => {
      if (peer.destroyed) return connect(1);
      if (peer.disconnected) try { peer.reconnect(); } catch { try { peer.destroy(); } catch {} connect(1); }
    }, ms);
  }
  function setStatus(t, k = '') { const p = $('panel-status'); p.textContent = t; p.className = 'pill ' + k; }

  /* --- vigila que las cámaras sigan vivas: una cámara muda también es un aviso --- */
  const lost = new Map(); // camId -> {since, alerted}
  let lastWatch = Date.now();
  function pong(conn) { try { if (conn.open) conn.send({ t: 'hb', vis: document.visibilityState === 'visible' }); } catch {} }
  function markLost(id) { if (known[id] && !known[id].stopped && !lost.has(id)) lost.set(id, { since: Date.now() }); }
  function watch() {
    const now = Date.now(), slept = now - lastWatch > 15000; lastWatch = now;
    if (slept) { // este teléfono estuvo dormido: se da margen antes de culpar a las cámaras
      for (const c of live.values()) c.seen = now;
      for (const l of lost.values()) if (!l.alerted) l.since = now;
    }
    for (const [id, c] of live) {
      pong(c.conn);
      if (c.hb && now - c.seen > 35000 && now > c.busyUntil) { live.delete(id); try { c.conn.close(); } catch {} markLost(id); renderGrid(); }
    }
    for (const [id, l] of lost) {
      if (live.has(id) || !known[id]) { lost.delete(id); continue; }
      if (!l.alerted && now - l.since > 30000) {
        l.alerted = true;
        cameraEvent(id, 'lost', 'Ha dejado de responder. Puede estar apagada, sin internet o con Vigía cerrada.');
      }
    }
  }
  async function cameraEvent(id, type, body) {
    const name = known[id]?.name || 'Cámara';
    log('Panel: «' + name + '» · ' + EVENT_LABEL[type]);
    notify(name + ' · ' + EVENT_LABEL[type], body, 'estado-' + id, true);
    await dbPut('events', { id: uid(), ts: Date.now(), cam: id, camName: name, type });
    if (actFilter === 'events') renderActivity();
  }

  /* --- la cámara llama pero no entra: se averigua por qué y se muestra en su recuadro --- */
  const tries = new Map(), why = new Map(); let lastExplain = 0;
  async function explain(id) {
    if (live.has(id) || Date.now() - lastExplain < 20000) return;
    lastExplain = Date.now(); turnCache = null;
    const list = await loadIce();
    const msg = !store.get('turn', null) ? 'La cámara llama, pero la red bloquea el video. Falta configurar el intermediario (TURN) en Ajustes.'
      : !list.length || !await relayWorks(list) ? 'La cámara llama, pero la red bloquea el video y el intermediario (TURN) no responde. Mira en Metered si se agotó el límite del mes.'
      : 'La cámara llama, pero no termina de conectar. El intermediario responde: revisa el internet de ese teléfono.';
    if (list.length && peer?.options?.config) peer.options.config.iceServers = [...STUN, ...(extraIce = list)];
    if (live.has(id)) return;
    why.set(id, msg); log('Panel: «' + (known[id]?.name || 'cámara nueva') + '» · ' + msg);
    if (!known[id]) toast(msg, 'warn');
    renderGrid();
  }

  function onConn(conn) {
    conn.on('iceStateChanged', st => {
      log('Panel · datos: ' + (ICE[st] || st));
      if (st === 'failed') { if (!opened) explain(conn.peer); try { conn.close(); } catch {} }
    });
    let opened = false; tries.set(conn.peer, Date.now()); renderGrid();
    setTimeout(() => { if (!opened && !live.has(conn.peer)) explain(conn.peer); }, 25000);
    conn.on('open', () => {
      opened = true; tries.delete(conn.peer); why.delete(conn.peer); log('Panel: cámara conectada ✓');
      if (!live.has(conn.peer) && live.size >= MAX_CAMS) { conn.send({ t: 'full' }); setTimeout(() => conn.close(), 500); return; }
      const old = live.get(conn.peer); if (old && old.conn !== conn) try { old.conn.close(); } catch {}
      const pv = pending.get(conn.peer); pending.delete(conn.peer);
      live.set(conn.peer, { conn, stream: pv?.s || null, call: pv?.call || null, motion: 0, alarm: false, rec: false, seen: Date.now(), busyUntil: 0, hb: false, bat: null });
      const l = lost.get(conn.peer); lost.delete(conn.peer);
      if (l?.alerted) toast((known[conn.peer]?.name || 'La cámara') + ' vuelve a estar en línea');
      conn.send({ t: 'hello-panel', n: myN, v: PROTO }); pong(conn);
      if (store.get('tgAt')) conn.send({ t: 'tg', cfg: store.get('tg', null), at: store.get('tgAt') });
      const tc = store.get('turn', null);
      if (tc) conn.send({ t: 'turn', cfg: tc });
    });
    conn.on('data', d => onData(conn, d));
    conn.on('close', () => { const c = live.get(conn.peer); if (c && c.conn === conn) { live.delete(conn.peer); markLost(conn.peer); renderGrid(); } });
    conn.on('error', e => log('Panel: error con una cámara · ' + errText(e)));
  }

  async function onData(conn, d) {
    if (!d || typeof d !== 'object') return;
    const id = conn.peer, c = live.get(id);
    if (c && c.conn === conn) c.seen = Date.now();
    if (d.t === 'hello') {
      known[id] = { name: String(d.name || 'Cámara').slice(0, 24), lastSeen: Date.now(), dest: d.dest };
      if (c && d.v >= 5) c.hb = true;
      log('Panel: «' + known[id].name + '» emparejada ✓');
      saveKnown(); renderGrid();
    } else if (d.t === 'hb' && c) {
      const was = c.sensor; c.bat = d.bat || null; c.sensor = d.sensor; c.snd = d.snd;
      if (known[id]) { known[id].lastSeen = Date.now(); saveKnown(); }
      if (d.sensor === false && was !== false) cameraEvent(id, 'sensor', 'No hay imagen. Vigía intenta recuperarla.');
      renderGrid();
    } else if (d.t === 'warn' && c && EVENT_LABEL[d.kind]) {
      cameraEvent(id, d.kind, { hidden: 'Puede dejar de vigilar. Vuelve a abrir Vigía en ese teléfono.', battery: 'Conéctalo al cargador o se apagará.' }[d.kind] || '');
    } else if (d.t === 'stopped') {
      if (known[id]) { known[id].stopped = true; saveKnown(); }
      live.delete(id); lost.delete(id); renderGrid();
      cameraEvent(id, 'stopped', 'Alguien pulsó «Detener» en ese teléfono. Ya no vigila.');
    } else if (d.t === 'sending' && c) {
      c.busyUntil = Date.now() + 90000; // un clip grande puede tapar los latidos
    } else if (d.t === 'events' && Array.isArray(d.list)) {
      const list = d.list.slice(0, 300), name = known[id]?.name || 'Cámara';
      for (const e of list) await dbPut('events', { id: id + ':' + e.id, ts: +e.ts || Date.now(), cam: id, camName: name, type: EVENT_LABEL[e.type] ? e.type : 'motion' });
      conn.send({ t: 'ack', events: list.map(e => e.id) });
      if (list.length) toast(`${name}: ${list.length} ${list.length === 1 ? 'aviso' : 'avisos'} mientras no mirabas`);
      renderStats(); renderActivity();
    } else if (d.t === 'state' && c && known[id]) {
      c.alarm = !!d.alarm; c.rec = !!d.rec; if (d.name) known[id].name = String(d.name).slice(0, 24);
      known[id].lastSeen = Date.now(); saveKnown(); renderGrid();
    } else if (d.t === 'motion') {
      const name = known[id]?.name || 'Cámara', type = d.kind === 'noise' ? 'noise' : 'motion';
      if (c) { c.motion = Date.now(); c.kind = type; renderGrid(); setTimeout(renderGrid, 8100); }
      await dbPut('events', { id: d.id ? id + ':' + d.id : uid(), ts: d.ts || Date.now(), cam: id, camName: name, type });
      if (d.id) conn.send({ t: 'ack', events: [d.id] });
      alertMotion(name, type);
      renderStats(); if (actFilter === 'events') renderActivity();
    } else if (d.t === 'part' && d.data && c) {
      if (d.i === 0) c.parts = { id: d.id, list: [], meta: d };
      if (c.parts?.id !== d.id || c.parts.list.length !== d.i) return;
      c.parts.list.push(d.data);
      if (d.i === d.n - 1) { const { list, meta } = c.parts; c.parts = null; await onData(conn, { t: 'clip', id: meta.id, ts: meta.ts, mime: meta.mime, reason: meta.reason, data: new Blob(list) }); }
    } else if (d.t === 'clip' && d.data) {
      const blob = new Blob([d.data], { type: d.mime || 'video/webm' });
      if (c) c.busyUntil = 0;
      await dbPut('clips', { id: d.id ? id + ':' + d.id : uid(), ts: d.ts || Date.now(), cam: id, camName: known[id]?.name || 'Cámara', reason: d.reason || 'motion', mime: d.mime, blob, size: blob.size });
      if (d.id) conn.send({ t: 'ack', clip: d.id }); // la cámara no borra su copia hasta recibir esto
      if (!viewing) toast('Grabación recibida de ' + (known[id]?.name || 'una cámara'));
      renderStats(); if (actFilter === 'clips') renderActivity();
    }
  }

  function alertMotion(name, type) {
    notify(EVENT_LABEL[type] + ' en ' + name, 'Detectado · ' + new Date().toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' }), name, type === 'noise');
  }
  function notify(title, body, tag, urgent) {
    toast(title, 'warn');
    if (store.get('sound', true)) { beep(); if (urgent) { setTimeout(beep, 300); setTimeout(beep, 600); } }
    if (store.get('vibrate', true)) try { navigator.vibrate?.(urgent ? [400, 150, 400, 150, 400] : [200, 100, 200]); } catch {}
    if ('Notification' in window && Notification.permission === 'granted') {
      const opts = { body, icon: 'icons/icon-192.png', tag: 'vigia-' + tag, renotify: true, requireInteraction: !!urgent };
      navigator.serviceWorker?.ready.then(r => r.showNotification(title, opts)).catch(() => { try { new Notification(title, opts); } catch {} });
    }
  }

  function send(id, msg) { const c = live.get(id); if (c?.conn?.open) c.conn.send(msg); }

  /* --- render --- */
  function renderAll() { renderGrid(); renderStats(); renderPair(); renderSettings(); renderActivity(); }

  const offText = (id, k) => (Date.now() - (tries.get(id) || 0) < 90000 && why.get(id)) || (Date.now() - (tries.get(id) || 0) < 40000 ? 'La cámara está llamando, conectando…' : 'Desconectada · visto ' + (k.lastSeen ? fmtTime(k.lastSeen) : 'nunca'));

  function renderGrid() {
    const grid = $('grid');
    const ids = [...new Set([...live.keys(), ...Object.keys(known)])];
    ids.sort((a, b) => (live.has(b) - live.has(a)) || (known[a]?.name || '').localeCompare(known[b]?.name || ''));
    $('empty').classList.toggle('hidden', ids.length > 0);
    // conservar los <video> existentes para no cortar la imagen
    const keep = new Map([...grid.querySelectorAll('.tile')].map(t => [t.dataset.id, t]));
    let pos = 0;
    for (const id of ids) {
      const c = live.get(id), k = known[id] || { name: 'Cámara' };
      let t = keep.get(id);
      if (!t) {
        t = document.createElement('article'); t.className = 'tile'; t.dataset.id = id;
        t.innerHTML = `<div class="vid"><video playsinline autoplay muted></video><div class="off"></div><div class="badges"></div></div>
          <div class="meta"><b></b><span class="pill"></span></div>
          <div class="actions">
            <button class="btn" data-a="alarm">Alarma</button>
            <button class="btn" data-a="rec">Grabar ${CLIP_SECONDS} s</button>
            <button class="btn" data-a="sound">Sonido</button>
            <button class="btn" data-a="full">Ampliar</button>
            <button class="btn ghost" data-a="forget">Quitar</button>
          </div>`;
      }
      keep.delete(id);
      if (grid.children[pos] !== t) grid.insertBefore(t, grid.children[pos] || null);
      pos++;
      const v = t.querySelector('video');
      if (c?.stream && v.srcObject !== c.stream) { v.srcObject = c.stream; v.play().catch(() => {}); }
      if (!c?.stream && v.srcObject) v.srcObject = null;
      const off = t.querySelector('.off');
      off.classList.toggle('hidden', !!c?.stream);
      off.textContent = c ? 'Conectando video…' : offText(id, k);
      t.querySelector('.meta b').textContent = k.name;
      const pill = t.querySelector('.meta .pill');
      pill.textContent = c ? 'En vivo' : 'Sin conexión'; pill.className = 'pill ' + (c ? 'ok' : 'bad');
      const moving = c && Date.now() - c.motion < 8000;
      t.classList.toggle('alert', !!moving);
      t.querySelector('.badges').innerHTML = (moving ? `<span class="pill motion">${c.kind === 'noise' ? 'Ruido' : 'Movimiento'}</span>` : '') + (c?.sensor === false ? '<span class="pill rec">Sin imagen</span>' : '') + (c?.snd === false ? '<span class="pill rec">Sin alarma ni ruido: toca su pantalla</span>' : '') + (c?.bat && !c.bat.chg ? `<span class="pill ${c.bat.pct <= 20 ? 'rec' : ''}">Batería ${+c.bat.pct} %, sin cargar</span>` : '') + (c?.rec ? '<span class="pill rec">● Grabando</span>' : '') + (c?.alarm ? '<span class="pill rec">Alarma sonando</span>' : '');
      const ab = t.querySelector('[data-a=alarm]');
      ab.textContent = c?.alarm ? 'Parar alarma' : 'Alarma'; ab.classList.toggle('on', !!c?.alarm);
      for (const b of t.querySelectorAll('[data-a=alarm],[data-a=rec],[data-a=sound],[data-a=full]')) b.disabled = !c;
      t.querySelector('[data-a=sound]').textContent = v.muted ? 'Sonido' : 'Silenciar';
    }
    for (const t of keep.values()) t.remove();
    renderViewer();
    renderStats();
  }

  /* --- visor: una cámara a pantalla completa. Solo se cierra con «Atrás» (el de la app o el del teléfono) --- */
  let viewing = null, viewWake = null;
  const fs = () => document.fullscreenElement || document.webkitFullscreenElement;
  const tileVideo = id => [...document.querySelectorAll('#grid .tile')].find(t => t.dataset.id === id)?.querySelector('video');
  function openViewer(id) {
    if (viewing || !live.has(id)) return;
    viewing = id;
    const v = $('viewer-video'), tv = tileVideo(id);
    v.muted = tv ? tv.muted : true; if (tv) tv.muted = true;
    history.pushState({ viewer: true }, '');
    $('viewer').classList.remove('hidden'); document.body.classList.add('viewing');
    const el = document.documentElement; // toda la página, para que los avisos de otras cámaras se vean encima
    try { (el.requestFullscreen?.({ navigationUI: 'hide' }) || el.webkitRequestFullscreen?.())?.catch?.(() => {}); } catch {}
    viewerAwake(); renderViewer();
  }
  function closeViewer() {
    if (!viewing) return;
    const v = $('viewer-video'), tv = tileVideo(viewing); if (tv) tv.muted = v.muted;
    viewing = null; v.srcObject = null;
    $('viewer').classList.add('hidden'); document.body.classList.remove('viewing');
    if (fs()) try { (document.exitFullscreen || document.webkitExitFullscreen).call(document)?.catch?.(() => {}); } catch {}
    try { viewWake?.release(); } catch {} viewWake = null;
    if (history.state?.viewer) history.back();
    renderGrid();
  }
  async function viewerAwake() {
    if (!viewing || (viewWake && !viewWake.released)) return;
    try { viewWake = await navigator.wakeLock?.request('screen'); if (!viewing) { viewWake?.release(); viewWake = null; } } catch {}
  }
  function renderViewer() {
    if (!viewing) return;
    const c = live.get(viewing), v = $('viewer-video');
    if (c?.stream && v.srcObject !== c.stream) { v.srcObject = c.stream; v.play().catch(() => {}); }
    $('viewer-name').textContent = known[viewing]?.name || 'Cámara';
    $('viewer-off').classList.toggle('hidden', !!c?.stream);
    $('viewer-off').textContent = c ? 'Conectando video…' : offText(viewing, known[viewing] || {}) + ' Volverá aquí en cuanto se conecte.';
    $('viewer-badge').innerHTML = (c && Date.now() - c.motion < 8000 ? `<span class="pill motion">${c.kind === 'noise' ? 'Ruido' : 'Movimiento'}</span>` : '') + (c?.rec ? '<span class="pill rec">● Grabando</span>' : '');
    $('viewer-alarm').textContent = c?.alarm ? 'Parar alarma' : 'Alarma'; $('viewer-alarm').classList.toggle('on', !!c?.alarm);
    $('viewer-sound').textContent = v.muted ? 'Sonido' : 'Silenciar';
    for (const b of ['viewer-alarm', 'viewer-rec', 'viewer-sound']) $(b).disabled = !c;
  }
  function bindViewer() {
    $('viewer-back').onclick = closeViewer;
    addEventListener('popstate', closeViewer);
    const onFs = () => { if (viewing && !fs() && document.visibilityState === 'visible') closeViewer(); }; // «Atrás» del teléfono
    document.addEventListener('fullscreenchange', onFs); document.addEventListener('webkitfullscreenchange', onFs);
    $('viewer-alarm').onclick = () => { const c = live.get(viewing); if (c) send(viewing, { t: 'alarm', on: !c.alarm }); };
    $('viewer-rec').onclick = () => { send(viewing, { t: 'rec' }); toast('Grabando ' + CLIP_SECONDS + ' s en ' + known[viewing]?.name); };
    $('viewer-sound').onclick = () => { const v = $('viewer-video'); v.muted = !v.muted; v.play().catch(() => {}); renderViewer(); };
  }

  async function renderStats() {
    $('st-online').textContent = live.size;
    try {
      const today = new Date(); today.setHours(0, 0, 0, 0);
      const ev = await dbAll('events'), cl = await dbAll('clips');
      $('st-events').textContent = ev.filter(e => e.ts >= +today && (e.type === 'motion' || e.type === 'noise')).length;
      $('st-clips').textContent = cl.length;
    } catch {}
  }

  async function renderActivity() {
    const list = $('act-list');
    let rows = [];
    try { rows = await dbAll(actFilter); } catch {}
    if (!rows.length) { list.innerHTML = `<p class="hint">${actFilter === 'clips' ? 'Aún no hay grabaciones. Cuando una cámara detecte movimiento, el clip llegará aquí.' : 'Aún no hay avisos.'}</p>`; return; }
    list.innerHTML = rows.map(r => actFilter === 'clips'
      ? `<div class="item"><div class="ico">▶</div><div class="txt"><b>${esc(r.camName)}</b><span>${esc(fmtTime(r.ts))} · ${reasonText(r.reason)} · ${esc(fmtSize(r.size || 0))}</span></div><button class="btn" data-play="${esc(r.id)}">Ver</button><button class="btn ghost" data-del="${esc(r.id)}" aria-label="Borrar">✕</button></div>`
      : `<div class="item"><div class="ico m">!</div><div class="txt"><b>${esc(r.camName)}</b><span>${EVENT_LABEL[r.type] || 'Movimiento'} · ${esc(fmtTime(r.ts))}</span></div></div>`).join('');
    list.onclick = async e => {
      const p = e.target.closest('[data-play]'), d = e.target.closest('[data-del]');
      if (p) { const clip = rows.find(r => r.id === p.dataset.play); if (clip) playClip(clip); }
      if (d && await ask('¿Borrar esta grabación?')) { await dbDel('clips', d.dataset.del); renderActivity(); renderStats(); }
    };
  }

  function renderPair() {
    const code = store.get('home');
    const link = appUrl() + '?casa=' + normCode(code);
    $('pair-code').textContent = code;
    $('pair-link').value = link;
    $('panel-link').value = link + '&modo=panel';
    try {
      const q = qrcode(0, 'M'); q.addData(link); q.make();
      $('qr').innerHTML = q.createSvgTag({ cellSize: 6, margin: 0, scalable: true });
    } catch { $('qr').textContent = ''; }
    $('home-name').textContent = store.get('homeName', 'Vigía');
  }

  function renderTurn() {
    const c = store.get('turn', null);
    $('turn-state').textContent = c ? 'Activado: ' + (c.api ? 'clave de API de Metered' : (c.servers[0].urls[0] || 'servidor propio')) : 'No configurado. Sin él, la conexión falla en algunos wifi y redes móviles.';
    $('turn-state').className = 'pill ' + (c ? 'ok' : '');
    $('turn-test').classList.toggle('hidden', !c);
    $('turn-save').textContent = c ? 'Guardar cambios (vacío = quitar)' : 'Guardar';
  }
  async function testTurn() {
    const list = await loadIce();
    if (!list.length) { toast('No se pudieron leer los datos del intermediario. Revisa lo que pegaste.', 'warn'); return false; }
    $('turn-result').textContent = 'Probando…';
    const ok = await relayWorks(list);
    $('turn-result').textContent = ok ? 'Prueba correcta ✓: el intermediario responde.' : 'El intermediario no respondió. Revisa los datos o tu plan de Metered.';
    log('Panel: prueba del intermediario · ' + (ok ? 'correcta ✓' : 'falló'));
    return ok;
  }

  function renderTg() {
    const c = store.get('tg', null);
    $('tg-state').textContent = c ? 'Activado: avisa a ' + c.who : 'No configurado';
    $('tg-state').className = 'pill ' + (c ? 'ok' : '');
    for (const id of ['tg-test', 'tg-off', 'tg-clips-row']) $(id).classList.toggle('hidden', !c);
    $('tg-clips').checked = !!c?.clips;
  }
  function saveTg(cfg) {
    cfg ? store.set('tg', cfg) : store.del('tg');
    store.set('tgAt', Date.now());
    for (const c of live.values()) try { c.conn.send({ t: 'tg', cfg, at: store.get('tgAt') }); } catch {}
    renderTg();
  }
  const tgErr = e => /unauthorized|not found/i.test(e.message) ? 'La clave no es correcta. Cópiala otra vez de BotFather.' : e instanceof TypeError ? 'No se pudo llegar a Telegram desde este navegador.' : 'Telegram respondió: ' + e.message;
  async function connectTg() {
    const token = $('tg-token').value.match(/\d{6,}:[\w-]{30,}/)?.[0], out = $('tg-result');
    if (!token) { out.textContent = 'Eso no parece la clave del bot. Es una línea con números, dos puntos y letras.'; return; }
    out.textContent = 'Conectando…';
    try {
      const me = await tgApi(token, 'getMe');
      const ups = await tgApi(token, 'getUpdates');
      const chat = ups.map(u => u.message?.chat).filter(c => c?.type === 'private').pop();
      if (!chat) { out.textContent = `La clave funciona. Ahora abre @${me.username} en Telegram, pulsa «Iniciar» y vuelve a pulsar «Conectar» aquí.`; return; }
      const who = [chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.username || 'tu chat';
      if (!await ask(`¿Enviar los avisos de tus cámaras a «${who}» en Telegram?`)) { out.textContent = ''; return; }
      const cfg = { token, chat: chat.id, who, clips: false };
      await tgText(cfg, 'Vigía está conectada. Aquí llegarán los avisos cuando no tengas el panel abierto.');
      $('tg-token').value = ''; saveTg(cfg); out.textContent = 'Listo ✓. Deberías ver un mensaje en Telegram.';
    } catch (e) { out.textContent = tgErr(e); }
  }

  function renderSettings() {
    renderTurn(); renderTg();
    $('set-name').value = store.get('homeName', 'Mi casa');
    $('set-sound').checked = store.get('sound', true);
    $('set-vibrate').checked = store.get('vibrate', true);
    const n = 'Notification' in window ? Notification.permission : 'unsupported';
    $('notif-state').textContent = { granted: 'Notificaciones activadas. Llegan mientras Vigía esté abierto o en segundo plano reciente.', denied: 'Notificaciones bloqueadas: actívalas en los ajustes del navegador para este sitio.', default: 'Recibe un aviso del sistema cuando una cámara detecte movimiento.', unsupported: 'Este navegador no permite notificaciones. En iPhone, instala Vigía en la pantalla de inicio primero (iOS 16.4 o superior).' }[n];
    $('ask-notif').classList.toggle('hidden', n !== 'default');
    navigator.storage?.estimate?.().then(e => { $('storage-use').textContent = `Usando ${fmtSize(e.usage || 0)} de este teléfono. Grabaciones y movimientos se borran solos a los ${RETENTION_DAYS} días.`; }).catch(() => {});
  }

  function tab(h) {
    const map = { panel: 'camaras', actividad: 'actividad', emparejar: 'emparejar', ajustes: 'ajustes' };
    const t = map[h] || 'camaras';
    for (const a of document.querySelectorAll('#tabs a')) a.classList.toggle('on', a.dataset.tab === t);
    for (const s of document.querySelectorAll('#v-panel .tab')) s.classList.toggle('hidden', s.id !== 't-' + t);
    if (t === 'actividad') renderActivity();
    if (t === 'ajustes') renderSettings();
  }

  function bindUi() {
    if (history.state?.viewer) history.replaceState(null, '');
    bindViewer();
    document.addEventListener('visibilitychange', () => {
      for (const c of live.values()) pong(c.conn); // la cámara sabe así si alguien está mirando
      if (document.visibilityState !== 'visible' || !peer) return;
      watch();
      viewerAwake();
      if (!viewing && !document.querySelector('dialog[open]') && !$('tg-token').value && !$('turn-input').value && applyUpdate()) return;
      if (peer.destroyed) { log('Panel: volviendo, reconectando…'); connect(1); }
      else if (peer.disconnected) { log('Panel: volviendo, reconectando…'); try { peer.reconnect(); } catch {} }
    });
    addEventListener('hashchange', () => { if (store.get('role') === 'panel') tab(location.hash.slice(1)); });
    document.addEventListener('pointerdown', () => audio(), { once: true });
    $('grid').addEventListener('click', async e => {
      const b = e.target.closest('[data-a]'); if (!b) return;
      const t = b.closest('.tile'), id = t.dataset.id, c = live.get(id), v = t.querySelector('video');
      const a = b.dataset.a;
      if (a === 'alarm' && c) send(id, { t: 'alarm', on: !c.alarm });
      if (a === 'rec' && c) { send(id, { t: 'rec' }); toast('Grabando ' + CLIP_SECONDS + ' s en ' + known[id]?.name); }
      if (a === 'sound') { v.muted = !v.muted; if (!v.muted) v.play().catch(() => {}); renderGrid(); }
      if (a === 'full') openViewer(id);
      if (a === 'forget' && await ask(`¿Quitar «${known[id]?.name}» de la lista? Si vuelve a conectarse aparecerá de nuevo.`)) {
        delete known[id]; saveKnown(); if (c) send(id, { t: 'bye' }); renderGrid();
      }
    });
    $('act-filter').onclick = e => {
      const b = e.target.closest('button'); if (!b) return;
      actFilter = b.dataset.f;
      for (const x of $('act-filter').children) x.classList.toggle('on', x === b);
      renderActivity();
    };
    const copy = async (text, msg) => { try { await navigator.clipboard.writeText(text); toast(msg); } catch { toast('Mantén pulsado el enlace para copiarlo.'); } };
    $('copy-link').onclick = () => copy($('pair-link').value, 'Enlace copiado. Ábrelo en el teléfono viejo.');
    $('copy-panel-link').onclick = () => copy($('panel-link').value, 'Enlace del panel copiado.');
    $('share-link').onclick = async () => {
      if (navigator.share) try { await navigator.share({ title: 'Vigía · cámara', text: 'Abre este enlace en el teléfono que hará de cámara:', url: $('pair-link').value }); } catch {}
      else copy($('pair-link').value, 'Enlace copiado.');
    };
    $('set-name').onchange = () => { store.set('homeName', $('set-name').value.trim() || 'Mi casa'); renderPair(); };
    $('set-sound').onchange = e => store.set('sound', e.target.checked);
    $('set-vibrate').onchange = e => store.set('vibrate', e.target.checked);
    $('turn-save').onclick = async () => {
      const raw = $('turn-input').value;
      if (!raw.trim()) {
        store.del('turn'); store.del('turnLast'); renderTurn(); toast('Intermediario quitado. Recargando…'); setTimeout(() => location.reload(), 900); return;
      }
      const cfg = parseTurn(raw);
      if (!cfg) return toast('No encontré los datos del servidor en lo que pegaste. Copia el bloque completo que muestra Metered.', 'warn');
      store.set('turn', cfg); turnCache = null; $('turn-input').value = '';
      renderTurn();
      const ok = await testTurn();
      if (ok) { toast('Intermediario guardado y funcionando ✓. Recargando…'); for (const c of live.values()) try { c.conn.send({ t: 'turn', cfg }); } catch {} setTimeout(() => location.reload(), 1500); }
    };
    $('turn-test').onclick = testTurn;
    $('tg-connect').onclick = connectTg;
    $('tg-off').onclick = async () => { if (await ask('¿Quitar los avisos por Telegram? Las cámaras apagadas lo sabrán cuando vuelvan a conectarse.')) { saveTg(null); $('tg-result').textContent = ''; } };
    $('tg-test').onclick = async () => { try { await tgText(store.get('tg'), 'Prueba de Vigía ✓'); $('tg-result').textContent = 'Enviado ✓. Mira Telegram.'; } catch (e) { $('tg-result').textContent = tgErr(e); } };
    $('tg-clips').onchange = e => saveTg({ ...store.get('tg'), clips: e.target.checked });
    $('ask-notif').onclick = async () => { try { await Notification.requestPermission(); } catch {} renderSettings(); };
    $('clear-all').onclick = async () => { if (await ask('¿Borrar todas las grabaciones y movimientos de este teléfono?')) { await dbClear('clips'); await dbClear('events'); renderActivity(); renderStats(); renderSettings(); } };
    $('new-code').onclick = async () => {
      if (!await ask('Al cambiar el código, todas las cámaras y el otro panel deberán emparejarse de nuevo. ¿Continuar?')) return;
      store.set('home', newCode()); store.set('cams', {}); location.reload();
    };
    $('reset-role').onclick = async () => { if (await ask('Este teléfono dejará de ser el panel y pasará a ser una cámara de la misma casa. ¿Continuar?')) { store.set('role', 'camara'); location.reload(); } };
  }

  return { start };
})();

/* =================================================================
   CÁMARA
   ================================================================= */
const Cam = (() => {
  let peer = null, stream = null, running = false, retryT = 0, motionT = 0, wake = null;
  const panels = new Map(); // panelPeerId -> {conn, call}
  let panelMissLogged = false;
  let alarm = false, recording = false, lastHit = {}, prev = null, warm = 0;
  const cfg = () => ({ name: $('cam-name').value.trim() || 'Cámara', facing: $('cam-facing').value, sens: $('cam-sens').value, dest: $('cam-dest').value, audio: $('cam-audio').checked, noise: $('cam-noise').value });
  let bound = false;

  function open() {
    show('camara');
    const s = store.get('camCfg', {});
    $('cam-name').value = s.name || '';
    $('cam-facing').value = s.facing || 'environment';
    $('cam-sens').value = s.sens || 'mid';
    $('cam-dest').value = s.dest || 'both';
    $('cam-noise').value = s.noise || 'off';
    $('cam-audio').checked = !!s.audio;
    $('cam-home').textContent = 'Casa ' + store.get('home');
    if (!bound) bind();
    renderClips();
    if (store.get('camOn') && !running) { log('Cámara: la página se recargó, reanudando la vigilancia…'); if (store.get('dimOn')) $('dim').classList.remove('hidden'); start(); }
    if (!window.isSecureContext) toast('La cámara solo funciona con https://. Abre el enlace del panel.', 'warn');
  }

  function camId() { let id = store.get('camId'); if (!id) { id = uid(); store.set('camId', id); } return peerBase() + '-c-' + id; }

  async function getStream(c) {
    const s = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: c.facing }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 20, max: 24 } },
      audio: c.audio || c.noise !== 'off' ? { echoCancellation: true, noiseSuppression: c.noise === 'off', autoGainControl: c.noise === 'off' } : false
    });
    // con «avisar si hay ruido» pero sin transmitir sonido, el micrófono se usa solo para medir
    noiseTrack?.stop(); noiseTrack = s.getAudioTracks()[0] || null;
    if (noiseTrack && !c.audio) s.removeTrack(noiseTrack);
    return s;
  }

  let starting = false;
  async function start() {
    if (running || starting) return; starting = true;
    try { await startCam(); } finally { starting = false; }
  }
  async function startCam() {
    const c = cfg(); store.set('camCfg', c);
    audio(); // desbloquea el sonido de la alarma con este toque
    setStatus('Pidiendo permiso de cámara…');
    try { stream = await getStream(c); }
    catch (e) { setStatus('Sin permiso de cámara', 'bad'); toast('No se pudo abrir la cámara: ' + (e.name === 'NotAllowedError' ? 'permiso denegado. Actívalo en los ajustes del navegador.' : e.message), 'warn'); return; }
    $('cam-video').srcObject = stream;
    startedAt = silentSince = Date.now(); idTries = 0;
    running = true; store.set('camOn', true); sensorOk = true;
    navigator.storage?.persist?.().catch(() => {});
    watchBattery(); setupNoise();
    $('cam-setup').classList.add('hidden'); $('cam-live').classList.remove('hidden');
    keepAwake();
    connectPeer();
    startMotion();
  }

  async function stop() {
    running = false; store.set('camOn', false);
    clearInterval(retryT); clearInterval(motionT); clearInterval(noiseT); sirenOff(); alarm = false;
    broadcast({ t: 'stopped' });
    pushAlert('stopped', 0);
    await new Promise(r => setTimeout(r, 500)); // tiempo para que el aviso salga
    for (const p of panels.values()) { try { p.call?.close(); p.conn.close(); } catch {} }
    panels.clear();
    try { peer?.destroy(); } catch {}
    stream?.getTracks().forEach(t => t.stop()); stream = null;
    noiseTrack?.stop(); noiseTrack = null;
    $('cam-video').srcObject = null;
    try { wake?.release(); } catch {} wake = null;
    $('cam-setup').classList.remove('hidden'); $('cam-live').classList.add('hidden');
    setStatus('Detenida');
  }

  function setStatus(t, k = '') { const p = $('cam-status'); p.textContent = t; p.className = 'pill ' + k; }
  function updateStatus() {
    if (!running) return;
    const n = [...panels.values()].filter(p => p.conn.open).length;
    if (!peer || peer.disconnected) setStatus('Sin conexión, reintentando…', 'bad');
    else setStatus(n ? `En vivo · ${n} ${n === 1 ? 'panel' : 'paneles'} mirando` : 'Buscando el panel… ábrelo en tu móvil', n ? 'ok' : '');
  }

  let relinkT = 0;
  function relinkSoon(ms) {
    clearTimeout(relinkT);
    relinkT = setTimeout(() => {
      if (!running) return;
      if (peer.destroyed) return connectPeer();
      if (peer.disconnected) try { peer.reconnect(); } catch { try { peer.destroy(); } catch {} connectPeer(); }
    }, ms);
  }
  async function connectPeer() {
    setStatus('Conectando…');
    if (!window.RTCPeerConnection) { log('Cámara: este navegador no soporta video en directo (WebRTC). Prueba con Chrome actualizado.'); setStatus('Navegador no compatible', 'bad'); return; }
    log('Cámara: conectando al servidor de enlace…');
    extraIce = await loadIce();
    if (extraIce.length) log('Cámara: intermediario (TURN) activado');
    peer = new Peer(camId(), peerOpts());
    peer.on('open', () => { log('Cámara: en línea ✓ · casa ' + store.get('home') + ' · buscando el panel'); updateStatus(); tryPanels(); });
    peer.on('disconnected', () => { log('Cámara: se perdió el servidor de enlace, reconectando…'); updateStatus(); relinkSoon(3000); });
    peer.on('connection', c => c.close()); // solo la cámara inicia conexiones
    peer.on('error', e => {
      if (e.type === 'peer-unavailable') { // el panel no está abierto: normal para el panel 2
        silentSince = Date.now();
        const m = String(e.message || '').match(/-p(\d)$/);
        const miss = m && panels.get(panelId(m[1])); if (miss && !miss.conn.open) { try { miss.conn.close(); } catch {} panels.delete(panelId(m[1])); }
        if (!m || m[1] === '1') { if (!panelMissLogged) log('Cámara: el panel no está abierto. Abre Vigía en el teléfono panel y deja la pantalla encendida.'); panelMissLogged = true; }
        return;
      }
      log('Cámara: error · ' + errText(e));
      if (e.type === 'unavailable-id') { // tras una recarga el servidor puede tardar en soltar el nombre; se conserva para no aparecer como otra cámara
        if (++idTries > 14) { store.del('camId'); idTries = 0; }
        try { peer.destroy(); } catch {} clearTimeout(relinkT); relinkT = setTimeout(() => running && connectPeer(), 5000); return;
      }
      if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(e.type)) {
        updateStatus();
        relinkSoon(5000);
      }
    });
    clearInterval(retryT);
    retryT = setInterval(tick, 8000);
  }

  /* --- latido: estado de la cámara, conexiones muertas, pantalla y sensor --- */
  let startedAt = 0, idTries = 0;
  const hearing = () => !!actx && actx.state === 'running'; // sin esto no suena la alarma ni se mide el ruido
  let bat = null, batWarned = false, sensorOk = true, swapping = false, lastTime = -1, stuck = 0;
  async function tick() {
    if (!running) return;
    const now = Date.now();
    for (const [pid, p] of panels) if (p.v >= 5 && now - p.pong > 75000) { // el panel ya no contesta
      try { p.call?.close(); p.conn.close(); } catch {} panels.delete(pid);
    }
    if ([...panels.values()].some(p => p.conn.open) || !peer?.open) silentSince = now;
    if (now - silentSince > 120000) { // ni conecta ni responde nadie: el enlace puede estar muerto sin avisar
      silentSince = now; log('Cámara: el enlace no contesta, se abre uno nuevo…');
      for (const p of panels.values()) try { p.conn.close(); } catch {}
      panels.clear(); try { peer.destroy(); } catch {} return connectPeer();
    }
    tryPanels(); updateStatus(); for (const p of panels.values()) tuneVideo(p);
    if (!wake || wake.released) keepAwake();
    maybeUpdate();
    checkSensor();
    broadcast({ t: 'hb', bat, sensor: sensorOk, snd: hearing() });
    flush();
  }
  // la cámara se recarga (unos segundos) solo en calma y si puede volver a abrirse sin preguntar permiso
  let checkingUpd = false;
  async function maybeUpdate() {
    if (!updateReady || checkingUpd || recording || flushing || alarm || swapping || document.visibilityState !== 'visible') return;
    if (watched() || Date.now() - Math.max(startedAt, lastHit.motion || 0, lastHit.noise || 0) < 60000) return;
    checkingUpd = true;
    try {
      const names = cfg().audio || cfg().noise !== 'off' ? ['camera', 'microphone'] : ['camera'];
      for (const name of names) if ((await navigator.permissions.query({ name })).state !== 'granted') return;
      if (!recording && !alarm) applyUpdate();
    } catch {} finally { checkingUpd = false; }
  }
  async function watchBattery() {
    if (bat || !navigator.getBattery) return;
    try {
      const b = await navigator.getBattery();
      const upd = () => {
        bat = { pct: Math.round(b.level * 100), chg: b.charging };
        if (b.charging) batWarned = false;
        else if (bat.pct <= 20 && !batWarned && running) { batWarned = true; warn('battery'); }
      };
      upd(); b.onlevelchange = upd; b.onchargingchange = upd;
    } catch {}
  }
  function warn(kind) { broadcast({ t: 'warn', kind }); pushAlert(kind, 0); }
  function checkSensor() {
    if (swapping || !stream || document.visibilityState !== 'visible') return;
    const v = $('cam-video'), t = stream.getVideoTracks()[0];
    stuck = v.currentTime === lastTime ? stuck + 1 : 0; lastTime = v.currentTime;
    if (v.paused) v.play().catch(() => {});
    if (!t || t.readyState === 'ended' || stuck >= 2) recover();
  }
  async function recover() {
    log('Cámara: sin imagen, volviendo a abrir la cámara…');
    try { await swapStream(); stuck = 0; sensorOk = true; log('Cámara: imagen recuperada ✓'); }
    catch { if (sensorOk) { sensorOk = false; pushAlert('sensor', 0); } }
  }
  async function swapStream() {
    swapping = true;
    try {
      stream.getTracks().forEach(t => t.stop());
      const ns = await getStream(cfg());
      if (!running) { ns.getTracks().forEach(t => t.stop()); return; }
      stream = ns;
      $('cam-video').srcObject = ns;
      for (const p of panels.values()) for (const t of ns.getTracks()) {
        const s = p.call?.peerConnection?.getSenders().find(x => x.track?.kind === t.kind);
        try { await s?.replaceTrack(t); } catch {}
      }
      setupNoise(); prev = null; warm = Date.now() + 2000;
    } finally { swapping = false; }
  }

  /* --- avisos por Telegram, solo si nadie tiene el panel a la vista --- */
  const pushed = {};
  const watched = () => [...panels.values()].some(p => p.conn.open && p.vis && Date.now() - p.pong < 25000);
  function pushAlert(kind, cooldown) {
    const c = store.get('tg', null), now = Date.now();
    if (!c || watched() || now - (pushed[kind] || 0) < cooldown) return false;
    pushed[kind] = now;
    tgText(c, `Vigía · ${cfg().name}: ${EVENT_LABEL[kind]} (${new Date().toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' })})`)
      .catch(e => { pushed[kind] = 0; log('Cámara: no se pudo avisar por Telegram · ' + e.message); });
    return true;
  }

  /* --- cola: nada se borra de aquí hasta que el panel confirma que lo tiene --- */
  const acks = new Map(); let flushing = false;
  const waitAck = id => new Promise(res => { const t = setTimeout(() => { acks.delete(id); res(false); }, 80000); acks.set(id, (v = true) => { clearTimeout(t); acks.delete(id); res(v); }); });
  async function flush() {
    if (flushing) return; flushing = true;
    try {
      for (;;) {
        const p = [...panels.values()].find(x => x.conn.open && x.v >= 5 && Date.now() - x.pong < 25000);
        if (!p) return;
        const ev = (await dbAll('events')).filter(e => e.pending && Date.now() - e.ts > 5000).slice(0, 300);
        if (ev.length) p.conn.send({ t: 'events', list: ev.map(({ id, ts, type }) => ({ id, ts, type })) });
        const wait = (await dbAll('clips')).filter(c => c.pending);
        // si se acumulan muchos, se envían los 30 más recientes y el resto queda en este teléfono
        for (const c of wait.slice(30)) await dbPut('clips', { ...c, pending: false, keep: true });
        const c = wait[0]; if (!c || p.v < 7 || Date.now() - p.openedAt < 10000) return; // primero el directo
        if (!await sendClip(p, c)) return; // se reintenta en el siguiente latido
        if (c.keep) await dbPut('clips', { ...c, pending: false }); else await dbDel('clips', c.id);
        renderClips();
      }
    } catch (e) { log('Cámara: envío pendiente · ' + (e?.message || e)); }
    finally { flushing = false; }
  }
  // en trozos pequeños: así el video en directo y los latidos no se quedan esperando detrás del clip
  async function sendClip(p, c) {
    const data = await c.blob.arrayBuffer(), size = 32768, n = Math.ceil(data.byteLength / size), ok = waitAck(c.id);
    for (let i = 0; i < n; i++) {
      const t0 = Date.now();
      while ((p.conn.dataChannel?.bufferedAmount || 0) > 65536) {
        if (!p.conn.open || Date.now() - t0 > 40000) { acks.get(c.id)?.(false); return false; }
        await new Promise(r => setTimeout(r, 60));
      }
      if (!p.conn.open) { acks.get(c.id)?.(false); return false; }
      p.conn.send({ t: 'part', id: c.id, i, n, data: data.slice(i * size, (i + 1) * size), ...(i ? {} : { ts: c.ts, mime: c.mime, reason: c.reason }) });
    }
    return ok;
  }
  // menos datos: calidad moderada y nada de video mientras nadie mira
  function tuneVideo(p) {
    const s = p.call?.peerConnection?.getSenders().find(x => x.track?.kind === 'video'); if (!s) return;
    const on = p.v < 7 || p.vis;
    const q = s.getParameters(), e = q.encodings?.[0]; if (!e || (e.maxBitrate === 700000 && e.active === on)) return;
    e.maxBitrate = 700000; e.active = on; s.setParameters(q).catch(() => {});
  }
  // vuelve a pedir los datos del intermediario tras varios fallos, y renueva el enlace si se quedó mudo
  let fails = 0, silentSince = 0;
  async function refreshIce() {
    turnCache = null; const list = await loadIce();
    if (list.length && peer?.options?.config) peer.options.config.iceServers = [...STUN, ...(extraIce = list)];
  }
  async function saveClip(c) {
    try { await dbPut('clips', c); }
    catch { // sin espacio: se borran las más viejas y se reintenta
      for (const x of (await dbAll('clips')).slice(-20)) await dbDel('clips', x.id);
      try { await dbPut('clips', c); } catch { log('Cámara: no queda espacio para grabar'); return; }
    }
    const q = (await navigator.storage?.estimate?.().catch(() => null))?.quota || 1e9, max = Math.min(2e9, q * 0.6);
    let sum = 0;
    for (const x of await dbAll('clips')) { sum += x.size || 0; if (sum > max) await dbDel('clips', x.id); }
  }

  function tryPanels() {
    if (!running || !peer || peer.disconnected || peer.destroyed) return;
    for (let n = 1; n <= MAX_PANELS; n++) {
      const pid = panelId(n), cur = panels.get(pid);
      if (cur && (cur.conn.open || Date.now() - cur.since < 30000)) continue; // por el intermediario puede tardar
      if (cur) { try { cur.call?.close(); cur.conn.close(); } catch {} panels.delete(pid); if (++fails % 2 === 0) refreshIce(); }
      const conn = peer.connect(pid, { reliable: true, serialization: 'binary' });
      const entry = { conn, call: null, since: Date.now(), v: 0, pong: Date.now(), vis: false, openedAt: 0 };
      panels.set(pid, entry);
      conn.on('iceStateChanged', st => {
        log('Cámara · panel ' + n + ': ' + (ICE[st] || st));
        clearTimeout(entry.iceT);
        // si la conexión falla o se corta y no vuelve en 6 s, se cierra y se reintenta enseguida
        if (st === 'failed' && ++fails % 2 === 0) refreshIce();
        if (st === 'failed' || st === 'disconnected') entry.iceT = setTimeout(() => { try { entry.call?.close(); conn.close(); } catch {} panels.delete(pid); tryPanels(); }, st === 'failed' ? 500 : 6000);
      });
      conn.on('open', () => {
        panelMissLogged = false; entry.openedAt = Date.now(); fails = 0;
        log('Cámara: conectada al panel ' + n + ' ✓ · enviando video');
        sendHello(conn);
        entry.call = peer.call(pid, stream);
        entry.call?.on('iceStateChanged', st => { log('Cámara · video al panel ' + n + ': ' + (ICE[st] || st)); if (st === 'connected') tuneVideo(entry); });
        updateStatus();
      });
      conn.on('data', d => onCmd(conn, d, entry));
      conn.on('close', () => { if (panels.get(pid) === entry) { try { entry.call?.close(); } catch {} panels.delete(pid); } updateStatus(); });
      conn.on('error', e => log('Cámara: error con el panel ' + n + ' · ' + errText(e)));
    }
  }
  function sendHello(conn) { const c = cfg(); conn.send({ t: 'hello', name: c.name, dest: c.dest, v: PROTO }); conn.send({ t: 'hb', bat, sensor: sensorOk, snd: hearing() }); conn.send({ t: 'state', alarm, rec: recording }); }
  function broadcast(msg) { for (const p of panels.values()) if (p.conn.open) try { p.conn.send(msg); } catch {} }
  const state = () => broadcast({ t: 'state', alarm, rec: recording, name: cfg().name });

  function onCmd(conn, d, entry) {
    if (!d || typeof d !== 'object') return;
    entry.pong = Date.now();
    if (d.t === 'hello-panel') { entry.v = d.v || 0; flush(); }
    if (d.t === 'hb') { entry.vis = !!d.vis; tuneVideo(entry); }
    if (d.t === 'ack') { if (d.clip) acks.get(d.clip)?.(); for (const id of d.events || []) dbDel('events', id); }
    if (d.t === 'tg' && d.at > store.get('tgAt', 0)) { d.cfg ? store.set('tg', d.cfg) : store.del('tg'); store.set('tgAt', d.at); log('Cámara: avisos por Telegram ' + (d.cfg ? 'activados ✓' : 'quitados')); }
    if (d.t === 'alarm') { alarm = !!d.on; alarm ? sirenOn() : sirenOff(); state(); }
    if (d.t === 'rec') record('manual');
    if (d.t === 'turn' && d.cfg && JSON.stringify(d.cfg) !== JSON.stringify(store.get('turn', null))) {
      store.set('turn', d.cfg); turnCache = null;
      log('Cámara: el panel compartió el intermediario (TURN) ✓ · se usará en las próximas conexiones');
    }
    if (d.t === 'full') toast('El panel ya tiene diez cámaras.', 'warn');
  }

  /* --- detección de movimiento: compara cuadros pequeños en gris --- */
  function startMotion() {
    const cv = document.createElement('canvas'); cv.width = 64; cv.height = 48;
    const cx = cv.getContext('2d', { willReadFrequently: true });
    const v = $('cam-video');
    prev = null; warm = Date.now() + 3000;
    clearInterval(motionT);
    motionT = setInterval(() => {
      if (!running || v.readyState < 2) return;
      cx.drawImage(v, 0, 0, 64, 48);
      const px = cx.getImageData(0, 0, 64, 48).data, cur = new Uint8Array(64 * 48);
      for (let i = 0, j = 0; i < px.length; i += 4, j++) cur[j] = (px[i] * 77 + px[i + 1] * 150 + px[i + 2] * 29) >> 8;
      if (prev) {
        let changed = 0, total = 0;
        for (let j = 0; j < cur.length; j++) total += cur[j];
        const avg = total / cur.length, thr = avg < 40 ? 18 : 28; // de noche, umbral más bajo
        for (let j = 0; j < cur.length; j++) if (Math.abs(cur[j] - prev[j]) > thr) changed++;
        const ratio = changed / cur.length;
        const need = { low: 0.08, mid: 0.035, high: 0.015 }[cfg().sens];
        // un cambio de luz que afecta a casi todo el cuadro (encender la luz) no cuenta
        if (Date.now() > warm && ratio > need && ratio < 0.85) onMotion();
      }
      prev = cur;
    }, 350);
  }

  function onMotion() { detected('motion', 5 * 60e3); }
  function detected(kind, pushEvery) {
    const now = Date.now();
    $('cam-motion').textContent = kind === 'noise' ? 'Ruido' : 'Movimiento';
    $('cam-motion').classList.remove('hidden');
    clearTimeout(detected.t); detected.t = setTimeout(() => $('cam-motion').classList.add('hidden'), 3000);
    if (now - (lastHit[kind] || 0) < 15000) return; // como mucho un aviso de cada tipo cada 15 s
    lastHit[kind] = now;
    const id = uid();
    dbPut('events', { id, ts: now, type: kind, pending: true }).catch(() => {}).then(() => broadcast({ t: 'motion', kind, id, ts: now }));
    const pushedNow = pushAlert(kind, pushEvery);
    if (cfg().dest !== 'none') record(kind, pushedNow && store.get('tg', null)?.clips);
  }

  /* --- ruido fuerte y sostenido (llanto, gritos, golpes): mide volumen, no reconoce qué suena --- */
  let noiseTrack = null, noiseT = 0, noiseSrc = null;
  function setupNoise() {
    clearInterval(noiseT); try { noiseSrc?.disconnect(); } catch {} noiseSrc = null;
    const need = { low: 0.16, mid: 0.08, high: 0.035 }[cfg().noise], a = audio();
    if (!need || !noiseTrack || !a) return;
    noiseSrc = a.createMediaStreamSource(new MediaStream([noiseTrack]));
    const an = a.createAnalyser(); an.fftSize = 2048; noiseSrc.connect(an);
    const buf = new Float32Array(an.fftSize); let hits = [];
    noiseT = setInterval(() => {
      if (a.state === 'suspended') a.resume().catch(() => {});
      if (siren) { hits = []; return; }
      an.getFloatTimeDomainData(buf);
      let e = 0; for (const x of buf) e += x * x;
      hits.push(Math.sqrt(e / buf.length) > need); if (hits.length > 10) hits.shift();
      if (hits.filter(Boolean).length >= 4) { hits = []; detected('noise', 2 * 60e3); }
    }, 250);
  }

  function pickMime() {
    if (!window.MediaRecorder) return null;
    for (const m of ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4;codecs=avc1', 'video/mp4'])
      if (MediaRecorder.isTypeSupported?.(m)) return m;
    return '';
  }

  function record(reason, toTelegram) {
    if (recording || !stream) return;
    const mime = pickMime();
    if (mime === null) { toast('Este navegador no puede grabar video.', 'warn'); return; }
    let rec;
    try { rec = new MediaRecorder(stream, { ...(mime ? { mimeType: mime } : {}), videoBitsPerSecond: 700000, audioBitsPerSecond: 32000 }); }
    catch { try { rec = new MediaRecorder(stream); } catch { return; } }
    const chunks = [], ts = Date.now();
    rec.ondataavailable = e => e.data?.size && chunks.push(e.data);
    rec.onstop = async () => {
      recording = false; $('cam-rec').classList.add('hidden'); state();
      const type = rec.mimeType || mime || 'video/webm';
      const blob = new Blob(chunks, { type });
      if (!blob.size) return;
      const dest = cfg().dest, id = uid();
      // primero se guarda aquí; se envía después y solo se borra si el panel lo confirma
      await saveClip({ id, ts, cam: 'local', camName: cfg().name, reason, mime: type, blob, size: blob.size, pending: reason === 'manual' || dest !== 'local', keep: dest === 'both' || dest === 'local' });
      renderClips(); flush();
      const tg = store.get('tg', null);
      if (toTelegram && tg) tgClip(tg, blob, `${cfg().name} · ${reasonText(reason)}`).catch(e => log('Cámara: no se pudo enviar el clip a Telegram · ' + e.message));
    };
    recording = true; $('cam-rec').classList.remove('hidden'); state();
    rec.start(1000);
    setTimeout(() => { try { rec.state !== 'inactive' && rec.stop(); } catch {} }, CLIP_SECONDS * 1000);
  }

  async function renderClips() {
    let rows = []; try { rows = await dbAll('clips'); } catch {}
    const list = $('cam-clips');
    list.innerHTML = rows.length ? rows.map(r => `<div class="item"><div class="ico">▶</div><div class="txt"><b>${esc(fmtTime(r.ts))}</b><span>${reasonText(r.reason)} · ${esc(fmtSize(r.size || 0))}${r.pending ? ' · pendiente de enviar' : ''}</span></div><button class="btn" data-play="${esc(r.id)}">Ver</button></div>`).join('')
      : '<p class="hint">Ninguna. Aquí se guardan los clips si eliges «Este teléfono» o si el panel no está conectado.</p>';
    list.onclick = e => { const p = e.target.closest('[data-play]'); if (p) { const c = rows.find(r => r.id === p.dataset.play); if (c) playClip(c); } };
  }

  async function keepAwake() {
    try { wake = await navigator.wakeLock?.request('screen'); } catch {}
  }
  document.addEventListener('visibilitychange', () => {
    if (!running) return;
    if (document.visibilityState !== 'visible') return warn('hidden');
    keepAwake(); tick();
    if (peer && (peer.destroyed || peer.disconnected)) { log('Cámara: volviendo, reconectando…'); try { peer.destroyed ? connectPeer() : peer.reconnect(); } catch {} }
  });

  async function flip() {
    if (!stream || swapping) return;
    const c = cfg(); c.facing = c.facing === 'user' ? 'environment' : 'user';
    $('cam-facing').value = c.facing; store.set('camCfg', c);
    try { await swapStream(); } catch { toast('No se pudo cambiar de lente.', 'warn'); }
  }

  function bind() {
    bound = true;
    document.addEventListener('pointerdown', () => audio()); // tras una recarga, el sonido necesita un toque
    $('cam-setup').onsubmit = e => { e.preventDefault(); start(); };
    $('cam-stop').onclick = async () => { if (await ask('¿Detener la cámara? Dejará de vigilar.')) stop(); };
    $('cam-flip').onclick = flip;
    $('cam-name').onchange = () => { store.set('camCfg', cfg()); state(); };
    for (const id of ['cam-sens', 'cam-dest', 'cam-noise']) $(id).onchange = () => store.set('camCfg', cfg());
    $('cam-dim').onclick = () => { store.set('dimOn', true); $('dim').classList.remove('hidden'); document.documentElement.requestFullscreen?.().catch(() => {}); };
    $('dim').ondblclick = () => { store.set('dimOn', false); $('dim').classList.add('hidden'); document.exitFullscreen?.().catch(() => {}); };
    let lastTap = 0;
    $('dim').addEventListener('touchend', () => { const n = Date.now(); if (n - lastTap < 400) $('dim').ondblclick(); lastTap = n; });
    $('cam-leave').onclick = async () => { if (await ask('Este teléfono dejará de ser cámara y pasará a ser un panel de la misma casa. ¿Continuar?')) { if (running) await stop(); store.set('role', 'panel'); location.reload(); } };
  }

  return { open };
})();

route();
}
