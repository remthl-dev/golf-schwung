// Golf-Schwung: Kamera -> Pose-Tracking -> Schwungerkennung -> Live-Werte und Zeitlupe.
// Alles laeuft im Browser auf dem Geraet. Bilder liegen nur kurz im Arbeitsspeicher.
import { createTracker } from './tracker.js';
import { SwingDetector, rate } from './analysis.js';

const $ = (id) => document.getElementById(id);
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (_) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) { /* privat/voll: egal */ } },
};

const opts = Object.assign({ cam: 'user', handed: 'right', model: 'lite', sens: 1, voice: false }, store.get('golf.opts', {}));
const saveOpts = () => store.set('golf.opts', opts);

const video = $('video');
const overlay = $('overlay');
const ctx = overlay.getContext('2d');
const stage = $('stage');

const RING_MS = 7000;        // so viel Vorlauf bleibt fuer die Zeitlupe im Speicher
const KEEP_REPLAYS = 6;      // fuer so viele Schwuenge bleiben die Bilder abrufbar
const SLOWMO = 4;            // Zeitlupe 1/4

let tracker = null;
let detector = new SwingDetector({ handed: opts.handed, sensitivity: opts.sens });
let running = false;
let source = 'camera';       // 'camera' | 'file'
let stream = null;
let mode = 'live';           // 'live' | 'replay'
let replayToken = 0;
let useCaptureTime = null;
let fileOffset = 0, lastMediaMs = 0;
let lastT = 0, fpsEma = 0;
let ring = [];               // {t, lm, blob}
let pendingBlobs = 0;
let trail = [];              // Handweg des laufenden Schwungs (normierte Bildkoordinaten)
let addressMark = null;      // Kopfposition beim Ansprechen
let history = store.get('golf.history', []);   // [{key, n, metrics, notes}]
const replays = new Map();   // key -> {swing, frames}
let shownKey = null;
let lastSwingExport = null;
let stepFps = 0, stepToken = 0;
let detectErrors = 0, switchingCpu = false;

const grab = document.createElement('canvas');
const gctx = grab.getContext('2d');

// ---------- Anzeige-Helfer ----------
const de = (n, d = 0) => (n == null || !isFinite(n) ? '–' : n.toFixed(d).replace('.', ','));
const deg = (n) => (n == null || !isFinite(n) ? '–' : Math.round(n) + '°');
const cm = (n) => (n == null || !isFinite(n) ? '–' : (n > 0 ? '+' : n < 0 ? '−' : '') + de(Math.abs(n), 0) + ' cm');

const STATE_TEXT = {
  no_person: 'Keine Person im Bild',
  idle: 'Stell dich ruhig hin',
  address: 'Ansprechen erkannt – los',
  backswing: 'Rückschwung',
  downswing: 'Abschwung',
  follow: 'Durchschwung',
};

function setBadge(state, text) {
  const b = $('badge');
  b.hidden = false;
  b.dataset.state = state;
  $('badgeText').textContent = text || STATE_TEXT[state] || state;
}

function say(text) {
  if (!opts.voice || !('speechSynthesis' in window)) return;
  try {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'de-DE';
    u.rate = 1.05;
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  } catch (_) { /* keine Stimme: egal */ }
}

// ---------- Zeichnen ----------
const BONES = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24],
  [23, 25], [25, 27], [24, 26], [26, 28], [27, 31], [28, 32]];
const JOINTS = [11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28];

function headOf(lm) {
  const a = lm[7], b = lm[8];
  if (a && b && (a.visibility ?? 1) > 0.3 && (b.visibility ?? 1) > 0.3) {
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, r: Math.max(0.02, Math.hypot(a.x - b.x, (a.y - b.y)) * 0.75) };
  }
  const n = lm[0];
  return n ? { x: n.x, y: n.y, r: 0.035 } : null;
}

function handsOf(lm) {
  const a = lm[15], b = lm[16];
  if (!a || !b) return null;
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

function drawSkeleton(lm, w, h, { trailPts = null, mark = null } = {}) {
  const lw = Math.max(2, w / 160);
  if (trailPts && trailPts.length > 1) {
    ctx.beginPath();
    trailPts.forEach((p, i) => (i ? ctx.lineTo(p.x * w, p.y * h) : ctx.moveTo(p.x * w, p.y * h)));
    ctx.strokeStyle = 'rgba(215, 242, 75, .9)';
    ctx.lineWidth = lw * 1.2;
    ctx.lineJoin = 'round';
    ctx.stroke();
  }
  if (mark) {
    ctx.beginPath();
    ctx.arc(mark.x * w, mark.y * h, mark.r * w, 0, Math.PI * 2);
    ctx.setLineDash([lw * 2, lw * 2]);
    ctx.strokeStyle = 'rgba(95, 211, 138, .95)';
    ctx.lineWidth = lw;
    ctx.stroke();
    ctx.setLineDash([]);
  }
  if (!lm) return;
  ctx.lineCap = 'round';
  ctx.strokeStyle = 'rgba(255, 255, 255, .92)';
  ctx.lineWidth = lw;
  for (const [a, b] of BONES) {
    const p = lm[a], q = lm[b];
    if (!p || !q || (p.visibility ?? 1) < 0.35 || (q.visibility ?? 1) < 0.35) continue;
    ctx.beginPath();
    ctx.moveTo(p.x * w, p.y * h);
    ctx.lineTo(q.x * w, q.y * h);
    ctx.stroke();
  }
  ctx.fillStyle = '#d7f24b';
  for (const i of JOINTS) {
    const p = lm[i];
    if (!p || (p.visibility ?? 1) < 0.35) continue;
    ctx.beginPath();
    ctx.arc(p.x * w, p.y * h, lw * 1.5, 0, Math.PI * 2);
    ctx.fill();
  }
  const hd = headOf(lm);
  if (hd) {
    ctx.beginPath();
    ctx.arc(hd.x * w, hd.y * h, hd.r * w, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255, 255, 255, .92)';
    ctx.lineWidth = lw;
    ctx.stroke();
  }
}

function fitCanvas() {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) return false;
  const scale = Math.min(1, 720 / Math.min(vw, vh));
  const w = Math.round(vw * scale), h = Math.round(vh * scale);
  if (overlay.width !== w || overlay.height !== h) {
    overlay.width = w; overlay.height = h;
    stage.style.setProperty('--ar', String(vw / vh));
    const g = 288 / Math.min(vw, vh);
    grab.width = Math.round(vw * g); grab.height = Math.round(vh * g);
    detector.setOptions({ aspect: vw / vh });
  }
  return true;
}

// ---------- Bildpuffer fuer die Zeitlupe ----------
function captureFrame(t, lm) {
  const entry = { t, lm, blob: null };
  ring.push(entry);
  while (ring.length && ring[0].t < t - RING_MS) ring.shift();
  if (pendingBlobs > 3) return;            // Geraet kommt nicht nach: Bild auslassen, Punkte bleiben
  try {
    gctx.drawImage(video, 0, 0, grab.width, grab.height);
    pendingBlobs++;
    grab.toBlob((b) => { pendingBlobs--; entry.blob = b; }, 'image/jpeg', 0.6);
  } catch (_) { /* Bild nicht lesbar: nur Skelett */ }
}

// ---------- Hauptschleife ----------
function schedule() {
  if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(onFrame);
  else requestAnimationFrame((now) => onFrame(now, null));
}

function frameTime(now, meta) {
  if (source === 'file') {
    const ms = (meta && typeof meta.mediaTime === 'number' ? meta.mediaTime : video.currentTime) * 1000;
    if (ms + 200 < lastMediaMs) {           // Datei beginnt von vorn
      fileOffset += lastMediaMs + 800;
      detector.reset(); trail = []; addressMark = null;
    }
    lastMediaMs = ms;
    return fileOffset + ms;
  }
  if (useCaptureTime === null) useCaptureTime = !!(meta && typeof meta.captureTime === 'number');
  return useCaptureTime && meta && typeof meta.captureTime === 'number' ? meta.captureTime : now;
}

function onFrame(now, meta) {
  if (!running) return;
  schedule();
  if (video.readyState < 2 || !fitCanvas() || !tracker) return;
  processFrame(frameTime(now, meta));
}

function processFrame(t) {
  if (t <= lastT) return;
  const dt = t - lastT;
  lastT = t;
  if (dt > 0 && dt < 1000) fpsEma = fpsEma ? fpsEma * 0.9 + (1000 / dt) * 0.1 : 1000 / dt;

  let res = null;
  try { res = tracker.detect(video, t); detectErrors = 0; } catch (err) {
    console.warn('Erkennung fehlgeschlagen', err);
    // Manche Geraete starten die GPU-Variante, scheitern aber beim Rechnen: dann auf CPU wechseln.
    if (++detectErrors === 8 && tracker.delegate === 'GPU' && !switchingCpu) {
      switchingCpu = true;
      const old = tracker;
      tracker = null;
      createTracker('pose', { variant: opts.model, forceCpu: true }).then((tr) => {
        old.close(); tracker = tr; switchingCpu = false; detectErrors = 0;
        $('info').textContent = 'Erkennung läuft auf dem Prozessor (langsamer), weil die Grafikeinheit nicht mitspielt.';
      }).catch((e) => { console.error(e); switchingCpu = false; tracker = old; });
      return;
    }
  }
  const sample = { t, lm: res ? res.lm : null, wl: res ? res.wl : null };
  let events = [];
  try { events = detector.push(sample) || []; } catch (err) { console.error('Auswertung fehlgeschlagen', err); }
  captureFrame(t, sample.lm);

  const st = detector.state;
  if (sample.lm && (st === 'backswing' || st === 'downswing' || st === 'follow')) {
    const hp = handsOf(sample.lm);
    if (hp) trail.push(hp);
  }
  for (const ev of events) handleEvent(ev, sample);

  if (mode === 'live') {
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    drawSkeleton(sample.lm, overlay.width, overlay.height, { trailPts: trail, mark: addressMark });
    setBadge(st);
  }
  updateLive(sample);
  $('fps').hidden = false;
  $('fps').textContent = Math.round(fpsEma) + ' fps';
}

function updateLive(sample) {
  let l = null;
  try { l = detector.live(sample); } catch (_) { l = null; }
  $('liveShoulder').textContent = l ? deg(l.shoulderTurnDeg) : '–';
  $('liveHip').textContent = l ? deg(l.hipTurnDeg) : '–';
  $('liveHead').textContent = l ? cm(l.headSideCm) : '–';
}

function handleEvent(ev, sample) {
  if (ev.type === 'address') {
    addressMark = sample.lm ? headOf(sample.lm) : null;
    trail = [];
    if (mode === 'replay') stopReplay();     // neuer Schwung steht an: zurueck zum Livebild
  } else if (ev.type === 'start') {
    trail = [];
    if (mode === 'replay') stopReplay();
  } else if (ev.type === 'abort') {
    trail = [];
  } else if (ev.type === 'swing') {
    const swing = ev.swing;
    const swingTrail = trail.slice();
    const mark = addressMark;
    // kurz warten, bis die letzten Bilder fertig komprimiert sind
    setTimeout(() => finishSwing(swing, swingTrail, mark), 180);
  }
}

function finishSwing(swing, swingTrail, mark) {
  const frames = ring.filter((f) => f.t >= swing.tStart - 500 && f.t <= swing.tEnd + 60).map((f) => ({ t: f.t, lm: f.lm, blob: f.blob }));
  const n = history.length ? history[history.length - 1].n + 1 : 1;
  const key = String(Date.now());
  const notes = (swing.quality && swing.quality.notes) || [];
  history.push({ key, n, metrics: swing.metrics, notes });
  if (history.length > 40) history = history.slice(-40);
  store.set('golf.history', history);
  replays.set(key, { swing, frames, trail: swingTrail, mark });
  while (replays.size > KEEP_REPLAYS) replays.delete(replays.keys().next().value);
  lastSwingExport = { swing, aspect: video.videoWidth / video.videoHeight };
  showSwing(key);
  renderHistory();
  const m = swing.metrics;
  if (m && isFinite(m.tempoRatio)) say('Tempo ' + de(m.tempoRatio, 1));
  startReplay(key);
}

// ---------- Ergebnis-Anzeige ----------
function showSwing(key) {
  const h = history.find((x) => x.key === key);
  if (!h) return;
  shownKey = key;
  const m = h.metrics || {};
  let r = {};
  try { r = rate(m) || {}; } catch (_) { r = {}; }
  $('lastEmpty').hidden = true;
  $('lastBody').hidden = false;
  $('lastTitle').textContent = 'Schwung Nr. ' + h.n;
  const tempo = $('mTempo');
  tempo.textContent = de(m.tempoRatio, 1);
  const small = document.createElement('small');
  small.textContent = ' : 1';
  tempo.appendChild(small);
  tempo.dataset.rate = r.tempo || '';
  $('mTempoSub').textContent = `Rück ${de(m.backswingMs / 1000, 2)} s · Ab ${de(m.downswingMs / 1000, 2)} s · gut ist etwa 3 : 1`;
  $('mShoulder').textContent = deg(m.shoulderTurnDeg);
  $('mHip').textContent = deg(m.hipTurnDeg);
  $('mHead').textContent = de(m.headMoveMaxCm, 0) + ' cm';
  $('mHead').dataset.rate = r.head || '';
  $('mArm').textContent = deg(m.leadArmDeg);
  $('mArm').dataset.rate = r.leadArm || '';
  const notes = ['Drehwinkel sind aus einer Kamera geschätzt.'].concat(h.notes || []);
  $('mNotes').textContent = notes.join(' ');
}

function renderHistory() {
  const body = $('history');
  body.textContent = '';
  const rows = history.slice(-8).reverse();
  const cell = (tr, text, rateVal) => {
    const td = document.createElement('td');
    td.className = 'num';
    td.textContent = text;
    if (rateVal) td.dataset.rate = rateVal;
    tr.appendChild(td);
  };
  for (const h of rows) {
    const m = h.metrics || {};
    let r = {};
    try { r = rate(m) || {}; } catch (_) { r = {}; }
    const tr = document.createElement('tr');
    tr.dataset.id = h.key;
    if (h.key === shownKey) tr.className = 'sel';
    cell(tr, String(h.n));
    cell(tr, de(m.tempoRatio, 1), r.tempo);
    cell(tr, deg(m.shoulderTurnDeg));
    cell(tr, deg(m.hipTurnDeg));
    cell(tr, de(m.headMoveMaxCm, 0) + ' cm', r.head);
    cell(tr, deg(m.leadArmDeg), r.leadArm);
    body.appendChild(tr);
  }
  if (rows.length > 1) {
    const avg = (k) => {
      const v = rows.map((h) => h.metrics && h.metrics[k]).filter((x) => typeof x === 'number' && isFinite(x));
      return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
    };
    const tr = document.createElement('tr');
    tr.className = 'avg';
    cell(tr, 'Ø');
    cell(tr, de(avg('tempoRatio'), 1));
    cell(tr, deg(avg('shoulderTurnDeg')));
    cell(tr, deg(avg('hipTurnDeg')));
    cell(tr, de(avg('headMoveMaxCm'), 0) + ' cm');
    cell(tr, deg(avg('leadArmDeg')));
    body.appendChild(tr);
  }
  if (!rows.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 6;
    td.className = 'empty';
    td.style.textAlign = 'left';
    td.textContent = 'Noch keine Schwünge.';
    tr.appendChild(td);
    body.appendChild(tr);
  }
}

// ---------- Zeitlupe ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function phaseAt(t, s) {
  if (t < s.tStart) return 'Ansprechen';
  if (t < s.tTop) return 'Rückschwung';
  if (t < s.tImpact) return 'Abschwung';
  return 'Durchschwung';
}

async function startReplay(key) {
  const rp = replays.get(key);
  if (!rp || rp.frames.length < 4) return;
  const token = ++replayToken;
  mode = 'replay';
  video.classList.add('dimmed');
  $('btnLive').hidden = false;
  $('phase').hidden = false;
  setBadge('replay', 'Zeitlupe ¼');
  const { swing, frames } = rp;
  const nearest = (t) => frames.reduce((best, f, i) => (Math.abs(f.t - t) < Math.abs(frames[best].t - t) ? i : best), 0);
  const iTop = nearest(swing.tTop), iImpact = nearest(swing.tImpact);
  const w = overlay.width, h = overlay.height;
  let lastBmp = null;     // fehlt zu einem Bild das Foto, bleibt das vorige stehen (kein Flackern)
  for (let loop = 0; loop < 3 && token === replayToken; loop++) {
    const path = [];
    for (let i = 0; i < frames.length && token === replayToken; i++) {
      const f = frames[i];
      let bmp = null;
      if (f.blob) { try { bmp = await createImageBitmap(f.blob); } catch (_) { bmp = null; } }
      if (token !== replayToken) { if (bmp && bmp.close) bmp.close(); break; }
      if (bmp) { if (lastBmp && lastBmp.close) lastBmp.close(); lastBmp = bmp; }
      ctx.clearRect(0, 0, w, h);
      if (lastBmp) ctx.drawImage(lastBmp, 0, 0, w, h);
      else { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, w, h); }
      if (f.lm && f.t >= swing.tStart) { const hp = handsOf(f.lm); if (hp) path.push(hp); }
      drawSkeleton(f.lm, w, h, { trailPts: path, mark: rp.mark });
      $('phase').textContent = i === iTop ? 'Höchster Punkt' : i === iImpact ? 'Treffmoment' : phaseAt(f.t, swing);
      const next = frames[i + 1];
      let wait = next ? Math.min(400, Math.max(30, (next.t - f.t) * SLOWMO)) : 700;
      if (i === iTop || i === iImpact) wait += 550;
      await sleep(wait);
    }
  }
  if (lastBmp && lastBmp.close) lastBmp.close();
  if (token === replayToken) stopReplay();
}

function stopReplay() {
  replayToken++;
  mode = 'live';
  video.classList.remove('dimmed');
  $('btnLive').hidden = true;
  $('phase').hidden = true;
}

// ---------- Start, Quelle, Einstellungen ----------
async function ensureTracker() {
  if (tracker && tracker.variant === opts.model) return;
  if (tracker) { tracker.close(); tracker = null; }
  tracker = await createTracker('pose', { variant: opts.model });
}

function resetRun() {
  ring = []; trail = []; addressMark = null;
  lastT = 0; fpsEma = 0; useCaptureTime = null; fileOffset = 0; lastMediaMs = 0;
  detector.reset();
}

function stopStream() {
  if (stream) { stream.getTracks().forEach((tr) => tr.stop()); stream = null; }
  video.srcObject = null;
}

async function start(kind, url) {
  const msg = $('startMsg');
  running = false;
  stopReplay();
  try {
    msg.textContent = 'Lade Erkennung …';
    await ensureTracker();
    stopStream();
    resetRun();
    source = kind;
    if (kind === 'file') {
      stage.classList.remove('mirror');
      video.src = url;
      video.loop = true;
    } else {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('Kamera nicht verfügbar. Die Seite muss über https geöffnet sein.');
      }
      msg.textContent = 'Warte auf Kamera …';
      video.removeAttribute('src');
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: opts.cam, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 60 } },
      });
      video.srcObject = stream;
      stage.classList.toggle('mirror', opts.cam === 'user');
    }
    if (kind === 'file' && stepFps) {
      // Testmodus: Datei Bild fuer Bild durchgehen (unabhaengig davon, ob der Tab im Vordergrund ist)
      video.loop = false;
      await new Promise((res) => { if (video.readyState >= 2) res(); else video.addEventListener('loadeddata', res, { once: true }); });
      $('start').hidden = true;
      msg.textContent = '';
      runStepped(stepFps);
      return;
    }
    await video.play();
    $('start').hidden = true;
    msg.textContent = '';
    running = true;
    schedule();
    keepAwake();
    $('info').textContent = `Alles läuft auf diesem Gerät. Es wird nichts hochgeladen und kein Video gespeichert. Erkennung: ${tracker.variant}, ${tracker.delegate}.`;
  } catch (err) {
    console.error(err);
    $('start').hidden = false;
    const name = err && err.name;
    msg.textContent = name === 'NotAllowedError' ? 'Kamerazugriff abgelehnt. In den Safari-Einstellungen der Seite die Kamera erlauben.'
      : name === 'NotFoundError' ? 'Keine Kamera gefunden.'
        : (err && err.message) || 'Start fehlgeschlagen.';
  }
}

async function runStepped(fps) {
  const token = ++stepToken;
  const dur = video.duration;
  for (let t = 0; t < dur && token === stepToken; t += 1 / fps) {
    await new Promise((res) => { video.addEventListener('seeked', res, { once: true }); video.currentTime = t; });
    if (!fitCanvas()) continue;
    processFrame(t * 1000 + 1);
  }
  window.__golfStepDone = true;
}

let wakeLock = null;
async function keepAwake() {
  try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch (_) { /* nicht erlaubt: egal */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && running) keepAwake();
});

function exportLast() {
  if (!lastSwingExport) { $('info').textContent = 'Noch kein Schwung in dieser Sitzung.'; return; }
  const { swing, aspect } = lastSwingExport;
  const r = (v) => Math.round(v * 10000) / 10000;
  const pack = (pts) => (pts ? pts.map((p) => [r(p.x), r(p.y), r(p.z || 0), r(p.visibility ?? 1)]) : null);
  const data = {
    app: 'golf-schwung', aspect, handed: opts.handed,
    marks: { tStart: swing.tStart, tTop: swing.tTop, tImpact: swing.tImpact, tEnd: swing.tEnd },
    metrics: swing.metrics, quality: swing.quality,
    samples: (swing.samples || []).map((s) => ({ t: Math.round(s.t * 10) / 10, lm: pack(s.lm), wl: pack(s.wl) })),
  };
  const file = new File([JSON.stringify(data)], 'schwung-messdaten.json', { type: 'application/json' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    navigator.share({ files: [file], title: 'Schwung-Messdaten' }).catch(() => {});
  } else {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = file.name;
    a.click();
  }
}

function bind() {
  $('optCam').value = opts.cam;
  $('optHand').value = opts.handed;
  $('optModel').value = opts.model;
  $('optSens').value = opts.sens;
  $('optVoice').checked = !!opts.voice;

  $('btnStart').addEventListener('click', () => {
    if (opts.voice && 'speechSynthesis' in window) { try { speechSynthesis.speak(new SpeechSynthesisUtterance('')); } catch (_) { /* egal */ } }
    start('camera');
  });
  $('btnLive').addEventListener('click', stopReplay);
  $('btnClear').addEventListener('click', () => {
    history = []; replays.clear(); shownKey = null;
    store.set('golf.history', history);
    $('lastBody').hidden = true; $('lastEmpty').hidden = false; $('lastTitle').textContent = 'Letzter Schwung';
    renderHistory();
  });
  $('history').addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (!tr) return;
    showSwing(tr.dataset.id);
    renderHistory();
    if (replays.has(tr.dataset.id)) startReplay(tr.dataset.id);
  });
  $('optCam').addEventListener('change', (e) => { opts.cam = e.target.value; saveOpts(); if (running && source === 'camera') start('camera'); });
  $('optModel').addEventListener('change', (e) => { opts.model = e.target.value; saveOpts(); if (running) start(source, video.currentSrc); });
  $('optHand').addEventListener('change', (e) => { opts.handed = e.target.value; saveOpts(); detector.setOptions({ handed: opts.handed }); });
  $('optSens').addEventListener('change', (e) => { opts.sens = Number(e.target.value); saveOpts(); detector.setOptions({ sensitivity: opts.sens }); });
  $('optVoice').addEventListener('change', (e) => { opts.voice = e.target.checked; saveOpts(); if (opts.voice) say('Ansage an'); });
  $('optFile').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) start('file', URL.createObjectURL(f));
  });
  $('btnExport').addEventListener('click', exportLast);
}

bind();
renderHistory();
if (history.length) showSwing(history[history.length - 1].key);

// Testhilfe: ?video=pfad/zur/datei.mp4 spielt eine Datei statt der Kamera ab.
const params = new URLSearchParams(location.search);
const demo = params.get('video');
stepFps = Number(params.get('step')) || 0;
if (demo) start('file', demo);

window.__golf = { get detector() { return detector; }, get history() { return history; }, get fps() { return fpsEma; }, get mode() { return mode; }, replays };
