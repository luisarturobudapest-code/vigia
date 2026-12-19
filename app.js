/* Vigía — teléfonos viejos como cámaras de vigilancia.
   Un teléfono es el "panel" (hasta 2 a la vez) y los demás son "cámaras" (hasta 10).
   El video va directo entre teléfonos por WebRTC; PeerJS solo hace la presentación inicial. */
'use strict';
{
const MAX_CAMS = 10, MAX_PANELS = 2, RETENTION_DAYS = 10, CLIP_SECONDS = 10;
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
let extraIce = [];
function peerOpts() {
  const srv = store.get('server', null); // para pruebas: ?srv=host:puerto
  const o = { debug: 0, config: { iceServers: [...STUN, ...extraIce] } };
  if (srv) { const [host, port] = srv.split(':'); Object.assign(o, { host, port: +port || 443, path: '/', secure: location.protocol === 'https:' && port != '9000' }); }
  return o;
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
    if (!started) { started = true; bindUi(); connect(1); }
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
    peer.on('disconnected', () => { setStatus('Reconectando…', 'bad'); log('Panel: se perdió el servidor de enlace, reconectando…'); setTimeout(() => { try { if (!peer.destroyed) peer.reconnect(); } catch {} }, 3000); });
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
        setTimeout(() => { if (peer.destroyed || peer.disconnected) { try { peer.destroy(); } catch {} connect(1); } }, 5000);
      }
    });
  }
  function setStatus(t, k = '') { const p = $('panel-status'); p.textContent = t; p.className = 'pill ' + k; }

  function onConn(conn) {
    conn.on('iceStateChanged', st => {
      log('Panel · datos: ' + (ICE[st] || st));
      if (st === 'failed') try { conn.close(); } catch {}
    });
    let opened = false;
    setTimeout(() => { if (!opened) { log('Panel: la cámara no terminó de conectar en 20 s. Si ves «NO se pudo conectar directamente», la red bloquea la conexión.'); toast('Una cámara no logró conectarse. Mira Ajustes → Diagnóstico.', 'warn'); } }, 20000);
    conn.on('open', () => {
      opened = true; log('Panel: cámara conectada ✓');
      if (!live.has(conn.peer) && live.size >= MAX_CAMS) { conn.send({ t: 'full' }); setTimeout(() => conn.close(), 500); return; }
      const old = live.get(conn.peer); if (old && old.conn !== conn) try { old.conn.close(); } catch {}
      const pv = pending.get(conn.peer); pending.delete(conn.peer);
      live.set(conn.peer, { conn, stream: pv?.s || null, call: pv?.call || null, motion: 0, alarm: false, rec: false });
      conn.send({ t: 'hello-panel', n: myN });
      const tc = store.get('turn', null);
      if (tc) conn.send({ t: 'turn', cfg: tc });
    });
    conn.on('data', d => onData(conn, d));
    conn.on('close', () => { const c = live.get(conn.peer); if (c && c.conn === conn) { live.delete(conn.peer); renderGrid(); } });
    conn.on('error', e => log('Panel: error con una cámara · ' + errText(e)));
  }

  async function onData(conn, d) {
    if (!d || typeof d !== 'object') return;
    const id = conn.peer, c = live.get(id);
    if (d.t === 'hello') {
      known[id] = { name: String(d.name || 'Cámara').slice(0, 24), lastSeen: Date.now(), dest: d.dest };
      log('Panel: «' + known[id].name + '» emparejada ✓');
      saveKnown(); renderGrid();
    } else if (d.t === 'state' && c) {
      c.alarm = !!d.alarm; c.rec = !!d.rec; if (d.name) known[id].name = String(d.name).slice(0, 24);
      known[id].lastSeen = Date.now(); saveKnown(); renderGrid();
    } else if (d.t === 'motion') {
      const name = known[id]?.name || 'Cámara';
      if (c) { c.motion = Date.now(); renderGrid(); setTimeout(renderGrid, 8100); }
      await dbPut('events', { id: uid(), ts: Date.now(), cam: id, camName: name, type: 'motion' });
      alertMotion(name);
      renderStats(); if (actFilter === 'events') renderActivity();
    } else if (d.t === 'clip' && d.data) {
      const blob = new Blob([d.data], { type: d.mime || 'video/webm' });
      await dbPut('clips', { id: uid(), ts: d.ts || Date.now(), cam: id, camName: known[id]?.name || 'Cámara', reason: d.reason || 'motion', mime: d.mime, blob, size: blob.size });
      toast('Grabación recibida de ' + (known[id]?.name || 'una cámara'));
      renderStats(); if (actFilter === 'clips') renderActivity();
    }
  }

  function alertMotion(name) {
    toast('Movimiento en ' + name, 'warn');
    if (store.get('sound', true)) beep();
    if (store.get('vibrate', true)) try { navigator.vibrate?.([200, 100, 200]); } catch {}
    if ('Notification' in window && Notification.permission === 'granted') {
      const opts = { body: 'Movimiento detectado · ' + new Date().toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' }), icon: 'icons/icon-192.png', tag: 'vigia-' + name, renotify: true };
      navigator.serviceWorker?.ready.then(r => r.showNotification('Vigía · ' + name, opts)).catch(() => { try { new Notification('Vigía · ' + name, opts); } catch {} });
    }
  }

  function send(id, msg) { const c = live.get(id); if (c?.conn?.open) c.conn.send(msg); }

  /* --- render --- */
  function renderAll() { renderGrid(); renderStats(); renderPair(); renderSettings(); renderActivity(); }

  function renderGrid() {
    const grid = $('grid');
    const ids = [...new Set([...live.keys(), ...Object.keys(known)])];
    ids.sort((a, b) => (live.has(b) - live.has(a)) || (known[a]?.name || '').localeCompare(known[b]?.name || ''));
    $('empty').classList.toggle('hidden', ids.length > 0);
    // conservar los <video> existentes para no cortar la imagen
    const keep = new Map([...grid.querySelectorAll('.tile')].map(t => [t.dataset.id, t]));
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
      grid.append(t);
      const v = t.querySelector('video');
      if (c?.stream && v.srcObject !== c.stream) { v.srcObject = c.stream; v.play().catch(() => {}); }
      if (!c?.stream && v.srcObject) v.srcObject = null;
      const off = t.querySelector('.off');
      off.classList.toggle('hidden', !!c?.stream);
      off.textContent = c ? 'Conectando video…' : 'Desconectada · visto ' + (k.lastSeen ? fmtTime(k.lastSeen) : 'nunca');
      t.querySelector('.meta b').textContent = k.name;
      const pill = t.querySelector('.meta .pill');
      pill.textContent = c ? 'En vivo' : 'Sin conexión'; pill.className = 'pill ' + (c ? 'ok' : 'bad');
      const moving = c && Date.now() - c.motion < 8000;
      t.classList.toggle('alert', !!moving);
      t.querySelector('.badges').innerHTML = (moving ? '<span class="pill motion">Movimiento</span>' : '') + (c?.rec ? '<span class="pill rec">● Grabando</span>' : '') + (c?.alarm ? '<span class="pill rec">Alarma sonando</span>' : '');
      const ab = t.querySelector('[data-a=alarm]');
      ab.textContent = c?.alarm ? 'Parar alarma' : 'Alarma'; ab.classList.toggle('on', !!c?.alarm);
      for (const b of t.querySelectorAll('[data-a=alarm],[data-a=rec],[data-a=sound],[data-a=full]')) b.disabled = !c;
      t.querySelector('[data-a=sound]').textContent = v.muted ? 'Sonido' : 'Silenciar';
    }
    for (const t of keep.values()) t.remove();
    renderStats();
  }

  async function renderStats() {
    $('st-online').textContent = live.size;
    try {
      const today = new Date(); today.setHours(0, 0, 0, 0);
      const ev = await dbAll('events'), cl = await dbAll('clips');
      $('st-events').textContent = ev.filter(e => e.ts >= +today).length;
      $('st-clips').textContent = cl.length;
    } catch {}
  }

  async function renderActivity() {
    const list = $('act-list');
    let rows = [];
    try { rows = await dbAll(actFilter); } catch {}
    if (!rows.length) { list.innerHTML = `<p class="hint">${actFilter === 'clips' ? 'Aún no hay grabaciones. Cuando una cámara detecte movimiento, el clip llegará aquí.' : 'Aún no se ha detectado movimiento.'}</p>`; return; }
    list.innerHTML = rows.map(r => actFilter === 'clips'
      ? `<div class="item"><div class="ico">▶</div><div class="txt"><b>${esc(r.camName)}</b><span>${esc(fmtTime(r.ts))} · ${r.reason === 'manual' ? 'manual' : 'movimiento'} · ${esc(fmtSize(r.size || 0))}</span></div><button class="btn" data-play="${esc(r.id)}">Ver</button><button class="btn ghost" data-del="${esc(r.id)}" aria-label="Borrar">✕</button></div>`
      : `<div class="item"><div class="ico m">!</div><div class="txt"><b>${esc(r.camName)}</b><span>Movimiento · ${esc(fmtTime(r.ts))}</span></div></div>`).join('');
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
    const ok = await new Promise(res => {
      let pc; try { pc = new RTCPeerConnection({ iceServers: list, iceTransportPolicy: 'relay' }); } catch { return res(false); }
      const done = v => { clearTimeout(t); try { pc.close(); } catch {} res(v); };
      const t = setTimeout(() => done(false), 8000);
      pc.onicecandidate = e => { if (e.candidate && / relay /.test(e.candidate.candidate)) done(true); };
      pc.createDataChannel('x'); pc.createOffer().then(o => pc.setLocalDescription(o)).catch(() => done(false));
    });
    $('turn-result').textContent = ok ? 'Prueba correcta ✓: el intermediario responde.' : 'El intermediario no respondió. Revisa los datos o tu plan de Metered.';
    log('Panel: prueba del intermediario · ' + (ok ? 'correcta ✓' : 'falló'));
    return ok;
  }

  function renderSettings() {
    renderTurn();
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
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible' || !peer) return;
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
      if (a === 'full') { const el = t.querySelector('.vid'); (el.requestFullscreen?.() || v.webkitEnterFullscreen?.())?.catch?.(() => {}); }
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
  let alarm = false, recording = false, lastMotion = 0, prev = null, warm = 0;
  const cfg = () => ({ name: $('cam-name').value.trim() || 'Cámara', facing: $('cam-facing').value, sens: $('cam-sens').value, dest: $('cam-dest').value, audio: $('cam-audio').checked });
  let bound = false;

  function open() {
    show('camara');
    const s = store.get('camCfg', {});
    $('cam-name').value = s.name || '';
    $('cam-facing').value = s.facing || 'environment';
    $('cam-sens').value = s.sens || 'mid';
    $('cam-dest').value = s.dest || 'panel';
    $('cam-audio').checked = !!s.audio;
    $('cam-home').textContent = 'Casa ' + store.get('home');
    if (!bound) bind();
    renderClips();
    if (!window.isSecureContext) toast('La cámara solo funciona con https://. Abre el enlace del panel.', 'warn');
  }

  function camId() { let id = store.get('camId'); if (!id) { id = uid(); store.set('camId', id); } return peerBase() + '-c-' + id; }

  async function getStream(c) {
    const s = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: c.facing }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 20, max: 24 } },
      audio: c.audio ? { echoCancellation: true, noiseSuppression: true } : false
    });
    return s;
  }

  async function start() {
    const c = cfg(); store.set('camCfg', c);
    audio(); // desbloquea el sonido de la alarma con este toque
    setStatus('Pidiendo permiso de cámara…');
    try { stream = await getStream(c); }
    catch (e) { setStatus('Sin permiso de cámara', 'bad'); toast('No se pudo abrir la cámara: ' + (e.name === 'NotAllowedError' ? 'permiso denegado. Actívalo en los ajustes del navegador.' : e.message), 'warn'); return; }
    $('cam-video').srcObject = stream;
    running = true;
    $('cam-setup').classList.add('hidden'); $('cam-live').classList.remove('hidden');
    keepAwake();
    connectPeer();
    startMotion();
  }

  function stop() {
    running = false;
    clearInterval(retryT); clearInterval(motionT); sirenOff(); alarm = false;
    for (const p of panels.values()) { try { p.call?.close(); p.conn.close(); } catch {} }
    panels.clear();
    try { peer?.destroy(); } catch {}
    stream?.getTracks().forEach(t => t.stop()); stream = null;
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

  async function connectPeer() {
    setStatus('Conectando…');
    if (!window.RTCPeerConnection) { log('Cámara: este navegador no soporta video en directo (WebRTC). Prueba con Chrome actualizado.'); setStatus('Navegador no compatible', 'bad'); return; }
    log('Cámara: conectando al servidor de enlace…');
    extraIce = await loadIce();
    if (extraIce.length) log('Cámara: intermediario (TURN) activado');
    peer = new Peer(camId(), peerOpts());
    peer.on('open', () => { log('Cámara: en línea ✓ · casa ' + store.get('home') + ' · buscando el panel'); updateStatus(); tryPanels(); });
    peer.on('disconnected', () => { log('Cámara: se perdió el servidor de enlace, reconectando…'); updateStatus(); setTimeout(() => { try { if (running && !peer.destroyed) peer.reconnect(); } catch {} }, 3000); });
    peer.on('connection', c => c.close()); // solo la cámara inicia conexiones
    peer.on('error', e => {
      if (e.type === 'peer-unavailable') { // el panel no está abierto: normal para el panel 2
        const m = String(e.message || '').match(/-p(\d)$/);
        if (!m || m[1] === '1') { if (!panelMissLogged) log('Cámara: el panel no está abierto. Abre Vigía en el teléfono panel y deja la pantalla encendida.'); panelMissLogged = true; }
        return;
      }
      log('Cámara: error · ' + errText(e));
      if (e.type === 'unavailable-id') { store.del('camId'); try { peer.destroy(); } catch {} return setTimeout(() => running && connectPeer(), 2000); }
      if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(e.type)) {
        updateStatus();
        setTimeout(() => { if (running && (peer.destroyed || peer.disconnected)) { try { peer.destroy(); } catch {} connectPeer(); } }, 5000);
      }
    });
    clearInterval(retryT);
    retryT = setInterval(() => { tryPanels(); updateStatus(); }, 8000);
  }

  function tryPanels() {
    if (!running || !peer || peer.disconnected || peer.destroyed) return;
    for (let n = 1; n <= MAX_PANELS; n++) {
      const pid = panelId(n), cur = panels.get(pid);
      if (cur && (cur.conn.open || Date.now() - cur.since < 12000)) continue;
      if (cur) { try { cur.call?.close(); cur.conn.close(); } catch {} panels.delete(pid); }
      const conn = peer.connect(pid, { reliable: true, serialization: 'binary' });
      const entry = { conn, call: null, since: Date.now() };
      panels.set(pid, entry);
      conn.on('iceStateChanged', st => {
        log('Cámara · panel ' + n + ': ' + (ICE[st] || st));
        clearTimeout(entry.iceT);
        // si la conexión falla o se corta y no vuelve en 6 s, se cierra y se reintenta enseguida
        if (st === 'failed' || st === 'disconnected') entry.iceT = setTimeout(() => { try { entry.call?.close(); conn.close(); } catch {} panels.delete(pid); tryPanels(); }, st === 'failed' ? 500 : 6000);
      });
      conn.on('open', () => {
        panelMissLogged = false;
        log('Cámara: conectada al panel ' + n + ' ✓ · enviando video');
        sendHello(conn);
        entry.call = peer.call(pid, stream);
        entry.call?.on('iceStateChanged', st => log('Cámara · video al panel ' + n + ': ' + (ICE[st] || st)));
        updateStatus();
      });
      conn.on('data', d => onCmd(conn, d));
      conn.on('close', () => { if (panels.get(pid) === entry) { try { entry.call?.close(); } catch {} panels.delete(pid); } updateStatus(); });
      conn.on('error', e => log('Cámara: error con el panel ' + n + ' · ' + errText(e)));
    }
  }
  function sendHello(conn) { const c = cfg(); conn.send({ t: 'hello', name: c.name, dest: c.dest }); conn.send({ t: 'state', alarm, rec: recording }); }
  function broadcast(msg) { for (const p of panels.values()) if (p.conn.open) try { p.conn.send(msg); } catch {} }
  const state = () => broadcast({ t: 'state', alarm, rec: recording, name: cfg().name });

  function onCmd(conn, d) {
    if (!d || typeof d !== 'object') return;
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

  function onMotion() {
    const now = Date.now();
    $('cam-motion').classList.remove('hidden');
    clearTimeout(onMotion.t); onMotion.t = setTimeout(() => $('cam-motion').classList.add('hidden'), 3000);
    if (now - lastMotion < 15000) return; // como mucho un aviso cada 15 s
    lastMotion = now;
    broadcast({ t: 'motion', ts: now });
    if (cfg().dest !== 'none') record('motion');
  }

  function pickMime() {
    if (!window.MediaRecorder) return null;
    for (const m of ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4;codecs=avc1', 'video/mp4'])
      if (MediaRecorder.isTypeSupported?.(m)) return m;
    return '';
  }

  function record(reason) {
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
      const dest = reason === 'manual' ? 'panel' : cfg().dest;
      const open = [...panels.values()].filter(p => p.conn.open);
      let sent = false;
      if ((dest === 'panel' || dest === 'both') && open.length) {
        const buf = await blob.arrayBuffer();
        // se envía a un único teléfono: el primer panel conectado
        try { open[0].conn.send({ t: 'clip', ts, mime: type, reason, data: buf }); sent = true; } catch {}
      }
      if (dest === 'local' || dest === 'both' || !sent) {
        await dbPut('clips', { id: uid(), ts, cam: 'local', camName: cfg().name, reason, mime: type, blob, size: blob.size });
        renderClips();
      }
    };
    recording = true; $('cam-rec').classList.remove('hidden'); state();
    rec.start(1000);
    setTimeout(() => { try { rec.state !== 'inactive' && rec.stop(); } catch {} }, CLIP_SECONDS * 1000);
  }

  async function renderClips() {
    let rows = []; try { rows = await dbAll('clips'); } catch {}
    const list = $('cam-clips');
    list.innerHTML = rows.length ? rows.map(r => `<div class="item"><div class="ico">▶</div><div class="txt"><b>${esc(fmtTime(r.ts))}</b><span>${r.reason === 'manual' ? 'manual' : 'movimiento'} · ${esc(fmtSize(r.size || 0))}</span></div><button class="btn" data-play="${esc(r.id)}">Ver</button></div>`).join('')
      : '<p class="hint">Ninguna. Aquí se guardan los clips si eliges «Este teléfono» o si el panel no está conectado.</p>';
    list.onclick = e => { const p = e.target.closest('[data-play]'); if (p) { const c = rows.find(r => r.id === p.dataset.play); if (c) playClip(c); } };
  }

  async function keepAwake() {
    try { wake = await navigator.wakeLock?.request('screen'); } catch {}
  }
  document.addEventListener('visibilitychange', () => {
    if (!running || document.visibilityState !== 'visible') return;
    keepAwake();
    if (peer && (peer.destroyed || peer.disconnected)) { log('Cámara: volviendo, reconectando…'); try { peer.destroyed ? connectPeer() : peer.reconnect(); } catch {} }
  });

  async function flip() {
    if (!stream) return;
    const c = cfg(); c.facing = c.facing === 'user' ? 'environment' : 'user';
    $('cam-facing').value = c.facing; store.set('camCfg', c);
    let ns;
    try { stream.getVideoTracks().forEach(t => t.stop()); ns = await getStream(c); } catch (e) { toast('No se pudo cambiar de lente.', 'warn'); return; }
    const vt = ns.getVideoTracks()[0];
    stream.getVideoTracks().forEach(t => stream.removeTrack(t));
    stream.addTrack(vt); ns.getAudioTracks().forEach(t => t.stop());
    $('cam-video').srcObject = stream;
    for (const p of panels.values()) {
      const s = p.call?.peerConnection?.getSenders().find(x => x.track?.kind === 'video' || x.track === null);
      try { await s?.replaceTrack(vt); } catch {}
    }
    prev = null; warm = Date.now() + 2000;
  }

  function bind() {
    bound = true;
    $('cam-setup').onsubmit = e => { e.preventDefault(); start(); };
    $('cam-stop').onclick = async () => { if (await ask('¿Detener la cámara? Dejará de vigilar.')) stop(); };
    $('cam-flip').onclick = flip;
    $('cam-name').onchange = () => { store.set('camCfg', cfg()); state(); };
    for (const id of ['cam-sens', 'cam-dest']) $(id).onchange = () => store.set('camCfg', cfg());
    $('cam-dim').onclick = () => { $('dim').classList.remove('hidden'); document.documentElement.requestFullscreen?.().catch(() => {}); };
    $('dim').ondblclick = () => { $('dim').classList.add('hidden'); document.exitFullscreen?.().catch(() => {}); };
    let lastTap = 0;
    $('dim').addEventListener('touchend', () => { const n = Date.now(); if (n - lastTap < 400) $('dim').ondblclick(); lastTap = n; });
    $('cam-leave').onclick = async () => { if (await ask('Este teléfono dejará de ser cámara y pasará a ser un panel de la misma casa. ¿Continuar?')) { stop(); store.set('role', 'panel'); location.reload(); } };
  }

  return { open };
})();

route();
}
