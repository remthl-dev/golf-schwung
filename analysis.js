// analysis.js - reine Auswertung einer Golf-Schwung-Analyse (kein DOM, keine Abhaengigkeiten).
// Eingabe: Samples { t (ms), lm (33 MediaPipe-Pose-Punkte, normiert), wl (33 Weltpunkte in m oder null) }.
//
// Koordinaten intern: x * aspect, y unveraendert ("Einheiten" = Bildhoehe 1).
// Alle Strecken in Rumpflaengen S (Schultermitte - Hueftmitte). Haende werden relativ zur
// Hueftmitte betrachtet, damit Gehen/Verschieben des ganzen Koerpers keine Bewegung der Haende ist.

export const DEFAULTS = { handed: 'right', aspect: 0.5625, sensitivity: 1.0 };

const DEG = 180 / Math.PI;

// Alle Schwellen an einer Stelle (Einheiten: S = Rumpflaenge, ms, S/s)
const CFG = {
  bufferMs: 6000,        // Ringpuffer
  smoothMs: 90,          // Glaettungsfenster Geschwindigkeit (kausal)
  centerHalfMs: 45,      // Halbfenster fuer rueckblickende (zentrierte) Geschwindigkeit
  calmMs: 450,           // Ruhefenster fuer Ansprechen
  calmSpeed: 0.35,       // S/s, Median im Ruhefenster
  calmScatter: 0.25,     // S, max. Streuung der Haende im Ruhefenster
  calmHipSpeed: 0.5,     // S/s, Median Hueftgeschwindigkeit (Person steht)
  calmHipScatter: 0.3,   // S
  handsBelowShoulder: 0.35, // Haende mind. so weit unter der Schultermitte
  handsNearHip: 0.9,     // Haende hoechstens so weit von der Hueftmitte
  handsTogether: 0.6,    // Handgelenkabstand beim Ansprechen
  startDist: 0.25,       // S, Abstand von der Referenz
  startSpeed: 0.7,       // S/s
  startSpeedLow: 0.15,   // S/s, Rueckwaertssuche tStart (Untergrenze; waechst mit dem Rauschen)
  minTop: 0.8,           // S, kleinster Abstand am hoechsten Punkt
  topUp: 0.4,            // S, Haende am Top mind. so weit ueber der Referenz
  reverseMargin: 0.15,   // S, Rueckgang vom Maximum, ab dem "Umkehr" gilt
  maxSepSwing: 0.9,      // S, max. Handgelenkabstand im Schwung (einhaendiges Winken raus)
  maxSepAbort: 1.3,      // S, darueber sofort Abbruch (eine Hand weit weg von der anderen)
  impactDist: 0.4,       // S
  impactDistLoose: 0.6,  // S, wenn der Abstand danach wieder deutlich steigt
  impactRise: 0.12,      // S, so weit muessen die Haende nach dem tiefsten Punkt wieder steigen
  impactBand: 0.6,       // S, tiefster Punkt hoechstens so weit ueber der Ansprechhoehe
  maxBackswingMs: 3000,
  maxDownswingMs: 750,
  minBackswingMs: 300,
  minDownswingMs: 100,
  lostMs: 500,           // Person weg
  followSlow: 0.5,       // S/s
  followSlowMs: 300,
  followMaxMs: 1500,
  visWrist: 0.3,
  visWristBoth: 0.6,     // ab hier zaehlt der Handgelenkabstand
  frontalShW: 0.5,       // Schulterbreite im Bild ab diesem Anteil der Rumpflaenge = von vorn gefilmt
  torsoM: 0.50,          // Annahme Rumpflaenge ohne Weltpunkte
  visTorso: 0.2,
  preMs: 500,            // Vorlauf in swing.samples
  refPreMs: 700,         // Referenzfenster vor tStart
  refGapMs: 30,
  shoulderWidthM: 0.40,  // Annahme ohne Weltpunkte
};

// ---------------------------------------------------------------- Hilfsfunktionen

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const r1 = (x) => Math.round(x * 10) / 10;
const finite = (x) => typeof x === 'number' && isFinite(x);

function wrapPi(a) {
  a = (a + Math.PI) % (2 * Math.PI);
  if (a < 0) a += 2 * Math.PI;
  return a - Math.PI;
}

function median(arr) {
  if (!arr.length) return NaN;
  const s = arr.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function mean(arr) {
  let s = 0;
  for (const v of arr) s += v;
  return arr.length ? s / arr.length : NaN;
}

// Fenster [a,b] um Frame i: back ms zurueck, fwd ms vor, mindestens 3 Punkte
function win(frames, i, backMs, fwdMs) {
  const t = frames[i].t;
  let a = i, b = i;
  while (a > 0 && t - frames[a - 1].t <= backMs) a--;
  while (b < frames.length - 1 && frames[b + 1].t - t <= fwdMs) b++;
  while (b - a + 1 < 3) {
    if (a > 0) a--;
    else if (b < frames.length - 1) b++;
    else break;
  }
  return [a, b];
}

// Kleinste-Quadrate-Steigung von zwei Feldern ueber frames[a..b] in Einheiten/s
function slope(frames, a, b, kx, ky) {
  const n = b - a + 1;
  if (n < 2) return [0, 0];
  let tm = 0, xm = 0, ym = 0;
  for (let i = a; i <= b; i++) { tm += frames[i].t; xm += frames[i][kx]; ym += frames[i][ky]; }
  tm /= n; xm /= n; ym /= n;
  let stt = 0, stx = 0, sty = 0;
  for (let i = a; i <= b; i++) {
    const dt = frames[i].t - tm;
    stt += dt * dt; stx += dt * (frames[i][kx] - xm); sty += dt * (frames[i][ky] - ym);
  }
  if (stt < 1e-6) return [0, 0];
  return [(stx / stt) * 1000, (sty / stt) * 1000];
}

// zentrierte Handgeschwindigkeit (Einheiten/s) am Frame i
function speedAt(frames, i, halfMs) {
  const [a, b] = win(frames, i, halfMs, halfMs);
  const [vx, vy] = slope(frames, a, b, 'rx', 'ry');
  return Math.hypot(vx, vy);
}

// y = a t^2 + b t + c per kleinste Quadrate (Cramer)
function quadFit(ts, ys) {
  let s0 = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0, y0 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i], y = ys[i], t2 = t * t;
    s0 += 1; s1 += t; s2 += t2; s3 += t2 * t; s4 += t2 * t2;
    y0 += y; y1 += y * t; y2 += y * t2;
  }
  const det3 = (m) =>
    m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) -
    m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) +
    m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
  const M = [[s4, s3, s2], [s3, s2, s1], [s2, s1, s0]];
  const D = det3(M);
  if (Math.abs(D) < 1e-18) return null;
  const rep = (col, v) => M.map((row, r) => row.map((x, c) => (c === col ? v[r] : x)));
  const v = [y2, y1, y0];
  return { a: det3(rep(0, v)) / D, b: det3(rep(1, v)) / D, c: det3(rep(2, v)) / D };
}

// Scheitel der Parabel durch drei Punkte (ungleiche Abstaende); auf [t0,t2] begrenzt
function vertex3(t0, y0, t1, y1, t2, y2) {
  const f01 = (y1 - y0) / (t1 - t0);
  const f12 = (y2 - y1) / (t2 - t1);
  const a = (f12 - f01) / (t2 - t0);
  if (!(a > 1e-12)) return t1;
  const v = (t0 + t1) / 2 - f01 / (2 * a);
  return clamp(v, t0, t2);
}

// ---------------------------------------------------------------- Frames

// Ein Sample in einheitliche Groessen umrechnen. null, wenn Person/Handgelenke nicht brauchbar.
function toFrame(sample, aspect) {
  const lm = sample && sample.lm;
  if (!lm || lm.length < 29) return null;
  const P = (i) => {
    const p = lm[i];
    if (!p || !finite(p.x) || !finite(p.y)) return null;
    return { x: p.x * aspect, y: p.y, v: p.visibility == null ? 1 : p.visibility };
  };
  const sl = P(11), sr = P(12), hl = P(23), hr = P(24), wl = P(15), wr = P(16);
  if (!(sl && sr && hl && hr && wl && wr)) return null;
  // Von der Seite/hinten ist ein Handgelenk oft verdeckt. Beide Haende halten den Schlaeger,
  // also reicht das besser sichtbare; nur wenn beide unsicher sind, ist das Bild unbrauchbar.
  if (Math.max(wl.v, wr.v) < CFG.visWrist) return null;
  if (Math.max(sl.v, sr.v) < CFG.visTorso || Math.max(hl.v, hr.v) < CFG.visTorso) return null;

  const sx = (sl.x + sr.x) / 2, sy = (sl.y + sr.y) / 2;
  const px = (hl.x + hr.x) / 2, py = (hl.y + hr.y) / 2;
  const S = Math.hypot(sx - px, sy - py);
  if (S < 1e-3) return null;
  const bothWrists = wl.v >= CFG.visWristBoth && wr.v >= CFG.visWristBoth;
  let hx, hy;
  if (bothWrists || Math.abs(wl.v - wr.v) < 0.15) { hx = (wl.x + wr.x) / 2; hy = (wl.y + wr.y) / 2; }
  else { const b = wl.v > wr.v ? wl : wr; hx = b.x; hy = b.y; }

  const el = P(7), er = P(8), no = P(0);
  const earOk = !!(el && er && el.v >= 0.3 && er.v >= 0.3);
  const f = {
    t: sample.t, s: sample,
    hx, hy, rx: hx - px, ry: hy - py, px, py, sx, sy, S,
    slx: sl.x, srx: sr.x,
    sep: bothWrists ? Math.hypot(wl.x - wr.x, wl.y - wr.y) : 0,   // nur wertbar, wenn beide sicher zu sehen sind
    sepOk: bothWrists,
    shW: Math.hypot(sl.x - sr.x, sl.y - sr.y),
    hipW: Math.hypot(hl.x - hr.x, hl.y - hr.y),
    earOk, ex: earOk ? (el.x + er.x) / 2 : 0, ey: earOk ? (el.y + er.y) / 2 : 0,
    nOk: !!no, nx: no ? no.x : 0, ny: no ? no.y : 0,
    vis: (sl.v + sr.v + hl.v + hr.v + wl.v + wr.v) / 6,
    wsh: null, whp: null, shM: null, toM: null,
    v: 0, hv: 0, v2: 0, hv2: 0,
  };

  const w = sample.wl;
  if (w && w.length >= 25) {
    const a = w[11], b = w[12], c = w[23], d = w[24];
    const ok = (p) => p && finite(p.x) && finite(p.y) && finite(p.z);
    if (ok(a) && ok(b) && ok(c) && ok(d)) {
      f.wsh = Math.atan2(a.z - b.z, a.x - b.x);   // Linie rechts -> links in der Horizontalebene
      f.whp = Math.atan2(c.z - d.z, c.x - d.x);
      f.shM = Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
      f.toM = Math.hypot((a.x + b.x - c.x - d.x) / 2, (a.y + b.y - c.y - d.y) / 2, (a.z + b.z - c.z - d.z) / 2);
    }
  }
  return f;
}

function headPos(f, useEars) {
  if (useEars) return f.earOk ? { x: f.ex, y: f.ey } : null;
  return f.nOk ? { x: f.nx, y: f.ny } : null;
}

function circMean(angles) {
  let s = 0, c = 0;
  for (const a of angles) { s += Math.sin(a); c += Math.cos(a); }
  return Math.atan2(s, c);
}

// Ansprech-Referenz aus ruhigen Frames (intern, Einheiten)
function makeRef(frames, o) {
  const n = frames.length;
  if (n < 3) return null;
  const m = (k) => mean(frames.map((f) => f[k]));
  const ref = {
    t: frames[n - 1].t,
    hx: m('hx'), hy: m('hy'), rx: m('rx'), ry: m('ry'), px: m('px'), py: m('py'),
    S: m('S'), shW: m('shW'), hipW: m('hipW'), sep: m('sep'),
  };
  const earFrames = frames.filter((f) => f.earOk);
  ref.useEars = earFrames.length >= 0.7 * n;
  const hf = ref.useEars ? earFrames : frames.filter((f) => f.nOk);
  ref.head = hf.length
    ? ref.useEars
      ? { x: mean(hf.map((f) => f.ex)), y: mean(hf.map((f) => f.ey)) }
      : { x: mean(hf.map((f) => f.nx)), y: mean(hf.map((f) => f.ny)) }
    : { x: ref.hx, y: ref.hy - ref.S };
  const wf = frames.filter((f) => f.wsh != null);
  ref.shAng = wf.length >= 2 ? circMean(wf.map((f) => f.wsh)) : null;
  ref.hipAng = wf.length >= 2 ? circMean(wf.map((f) => f.whp)) : null;
  let shM = wf.length ? mean(wf.map((f) => f.shM)) : NaN;
  if (!(shM > 0.2 && shM < 0.7)) shM = CFG.shoulderWidthM;
  ref.shM = shM;
  ref.hasWorld = wf.length >= 2 && shM !== CFG.shoulderWidthM;
  let toM = wf.length ? mean(wf.map((f) => f.toM)) : NaN;
  if (!(toM > 0.3 && toM < 0.8)) toM = CFG.torsoM;
  ref.cmPerUnit = (toM * 100) / ref.S;
  // Zielrichtung: von der Trail-Schulter zur Lead-Schulter (Bild-x)
  const diff = mean(frames.map((f) => (o.handed === 'left' ? f.srx - f.slx : f.slx - f.srx)));
  ref.targetSign = Math.abs(diff) < 0.25 * ref.shW ? (o.handed === 'left' ? -1 : 1) : Math.sign(diff);
  return ref;
}

function publicRef(r, aspect) {
  return {
    t: r.t,
    head: { x: r.head.x / aspect, y: r.head.y },
    hands: { x: r.hx / aspect, y: r.hy },
    shoulderWidth: r.shW,
    hipWidth: r.hipW,
    torso: r.S,
    shoulderAngle: r.shAng == null ? null : r.shAng * DEG,
    hipAngle: r.hipAng == null ? null : r.hipAng * DEG,
    cmPerUnit: r.cmPerUnit,
  };
}

function normOpts(opts) {
  const o = { ...DEFAULTS };
  if (opts) {
    if (opts.handed === 'left' || opts.handed === 'right') o.handed = opts.handed;
    if (finite(opts.aspect) && opts.aspect > 0) o.aspect = opts.aspect;
    if (finite(opts.sensitivity) && opts.sensitivity > 0) o.sensitivity = opts.sensitivity;
  }
  return o;
}

// ---------------------------------------------------------------- Auswertung eines Schwungs

function leadAngle(sample, o) {
  const [s, e, w] = o.handed === 'left' ? [12, 14, 16] : [11, 13, 15];
  const ang = (a, b, c) => {
    const u = [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    const v = [c[0] - b[0], c[1] - b[1], c[2] - b[2]];
    const nu = Math.hypot(...u), nv = Math.hypot(...v);
    if (nu < 1e-6 || nv < 1e-6) return null;
    return Math.acos(clamp((u[0] * v[0] + u[1] * v[1] + u[2] * v[2]) / (nu * nv), -1, 1)) * DEG;
  };
  const W = sample.wl;
  const ok3 = (p) => p && finite(p.x) && finite(p.y) && finite(p.z);
  if (W && W.length > w && ok3(W[s]) && ok3(W[e]) && ok3(W[w])) {
    return ang([W[s].x, W[s].y, W[s].z], [W[e].x, W[e].y, W[e].z], [W[w].x, W[w].y, W[w].z]);
  }
  const L = sample.lm;
  if (L && L[s] && L[e] && L[w]) {
    const q = (p) => [p.x * o.aspect, p.y, 0];
    return ang(q(L[s]), q(L[e]), q(L[w]));
  }
  return null;
}

function nearestIdx(frames, t) {
  let best = 0, bd = Infinity;
  for (let i = 0; i < frames.length; i++) {
    const d = Math.abs(frames[i].t - t);
    if (d < bd) { bd = d; best = i; }
  }
  return best;
}

// Drehung aus Weltpunkten (entfaltet, ueber 3 Samples geglaettet); null wenn zu wenig Daten
function turnWorld(frames, key, tStart, tTop) {
  const seq = frames.filter((f) => f[key] != null && f.t >= tStart - CFG.refPreMs && f.t <= tTop + 150);
  if (seq.length < 4) return null;
  const u = [seq[0][key]];
  for (let i = 1; i < seq.length; i++) u.push(u[i - 1] + wrapPi(seq[i][key] - u[i - 1]));
  const pre = [];
  seq.forEach((f, i) => { if (f.t <= tStart - CFG.refGapMs) pre.push(u[i]); });
  if (pre.length < 2) return null;
  const base = mean(pre);
  // Fenster ~100 ms glaetten, dann die groesste Auslenkung zwischen Start und hoechstem Punkt
  const half = (i) => { let a = i, b = i; while (a > 0 && seq[i].t - seq[a - 1].t <= 50) a--; while (b < seq.length - 1 && seq[b + 1].t - seq[i].t <= 50) b++; return [a, b]; };
  let best = null;
  seq.forEach((f, i) => {
    if (f.t < tStart || f.t > tTop + 40) return;
    const [a, b] = half(i);
    const v = Math.abs(mean(u.slice(a, b + 1)) - base);
    if (best == null || v > best) best = v;
  });
  return best == null ? null : best * DEG;
}

// Schaetzung aus der Verkuerzung der 2D-Linie
function turnForeshort(frames, key, baseW, tTop) {
  if (!(baseW > 0) || !frames.length) return null;
  const i = nearestIdx(frames, tTop);
  let w = Infinity;
  for (let j = 1; j <= i; j++) {
    if (frames[j].t < tTop - 400) continue;
    w = Math.min(w, mean(frames.slice(Math.max(0, j - 1), j + 2).map((f) => f[key])));
  }
  if (!isFinite(w)) w = mean(frames.slice(Math.max(0, i - 1), i + 2).map((f) => f[key]));
  return Math.acos(clamp(w / baseW, 0, 1)) * DEG;
}

/**
 * Metriken aus Samples und Zeitmarken { tAddress, tStart, tTop, tImpact, tEnd }.
 * Reine Funktion. opts: { handed, aspect }. (opts._ref: interne Referenz des Detektors.)
 */
export function analyzeSwing(samples, marks, opts) {
  const o = normOpts(opts);
  const frames = [];
  for (const s of samples || []) {
    const f = toFrame(s, o.aspect);
    if (f) frames.push(f);
  }
  const { tStart, tTop, tImpact } = marks;
  const tEnd = marks.tEnd != null ? marks.tEnd : tImpact;

  const m = {
    backswingMs: Math.round(tTop - tStart),
    downswingMs: Math.round(tImpact - tTop),
    tempoRatio: tImpact > tTop ? r1((tTop - tStart) / (tImpact - tTop)) : null,
    shoulderTurnDeg: null, hipTurnDeg: null, xFactorDeg: null, turnSource: null,
    headMoveSideCm: null, headMoveUpCm: null, headMoveMaxCm: null,
    leadArmDeg: null, handSpeedMax: null,
  };

  let ref = opts && opts._ref;
  if (!ref) {
    const pre = frames.filter((f) => f.t >= tStart - CFG.refPreMs && f.t <= tStart - CFG.refGapMs);
    ref = makeRef(pre, o);
    if (!ref && marks.tAddress != null) {
      ref = makeRef(frames.filter((f) => f.t <= marks.tAddress && f.t >= marks.tAddress - CFG.calmMs), o);
    }
  }
  if (!ref || !frames.length) return m;

  // Drehung
  let sh = turnWorld(frames, 'wsh', tStart, tTop);
  let hp = turnWorld(frames, 'whp', tStart, tTop);
  if (sh != null && hp != null) {
    m.turnSource = 'world';
    // Von vorn gefilmt ist die Tiefe der Weltpunkte schwach, die Verkuerzung der Linie im Bild dagegen
    // gut messbar: dann zaehlt der groessere der beiden Werte.
    if (ref.shW > CFG.frontalShW * ref.S) {
      const f1 = turnForeshort(frames, 'shW', ref.shW, tTop, tStart);
      if (f1 != null && f1 > sh) { sh = f1; m.turnSource = 'mixed'; }
    }
  } else {
    sh = turnForeshort(frames, 'shW', ref.shW, tTop, tStart);
    hp = turnForeshort(frames, 'hipW', ref.hipW, tTop, tStart);
    m.turnSource = 'foreshortening';
  }
  if (sh != null && hp != null) {
    m.shoulderTurnDeg = r1(sh);
    m.hipTurnDeg = r1(hp);
    m.xFactorDeg = r1(sh - hp);
  }

  // Kopfbewegung bis zum Treffmoment
  const rows = [];
  for (const f of frames) {
    if (f.t < tStart - 1 || f.t > tImpact + 1) continue;
    const h = headPos(f, ref.useEars);
    if (!h) continue;
    rows.push({
      t: f.t,
      side: ref.targetSign * (h.x - ref.head.x) * ref.cmPerUnit,
      up: -(h.y - ref.head.y) * ref.cmPerUnit,
    });
  }
  if (rows.length) {
    let maxMove = 0;
    for (let i = 0; i < rows.length; i++) {
      const w = rows.slice(Math.max(0, i - 1), i + 2);
      maxMove = Math.max(maxMove, Math.hypot(mean(w.map((r) => r.side)), mean(w.map((r) => r.up))));
    }
    const near = rows.filter((r) => r.t >= tImpact - 70 && r.t <= tImpact + 20);
    const last = near.length ? near : rows.slice(-2);
    m.headMoveSideCm = r1(mean(last.map((r) => r.side)));
    m.headMoveUpCm = r1(mean(last.map((r) => r.up)));
    m.headMoveMaxCm = r1(maxMove);
    // mehr als 45 cm ist kein Kopf mehr, sondern ein Sprung der Erkennung oder ein Schnitt im Video
    if (maxMove > 45) { m.headMoveSideCm = null; m.headMoveUpCm = null; m.headMoveMaxCm = null; }
  }

  // Fuehrungsarm am hoechsten Punkt
  const i0 = nearestIdx(frames, tTop);
  const angs = [];
  for (let i = 0; i <= Math.min(frames.length - 1, i0 + 1); i++) {
    if (frames[i].t < tTop - 130 && i < i0 - 1) continue;
    const a = leadAngle(frames[i].s, o);
    if (a != null) angs.push(a);
  }
  if (angs.length) m.leadArmDeg = r1(median(angs));

  // Handgeschwindigkeit
  let vmax = 0;
  for (let i = 0; i < frames.length; i++) {
    if (frames[i].t < tStart || frames[i].t > tEnd) continue;
    vmax = Math.max(vmax, speedAt(frames, i, CFG.centerHalfMs));
  }
  m.handSpeedMax = r1(vmax / ref.S);
  return m;
}

/** Qualitaetshinweise zu einem Schwung (Bildrate, Sichtbarkeit, fehlende Daten). */
export function assessQuality(samples, marks, opts) {
  const o = normOpts(opts);
  const notes = [];
  const ts = (samples || []).map((s) => s.t);
  const dts = [];
  for (let i = 1; i < ts.length; i++) dts.push(ts[i] - ts[i - 1]);
  const md = median(dts);
  const fps = md > 0 ? Math.round((1000 / md) * 10) / 10 : 0;
  let ok = true;
  if (fps && fps < 40) notes.push('Bildrate niedrig, Tempo nur grob');
  if (fps && fps < 20) ok = false;

  const inSwing = (samples || []).filter((s) => s.t >= marks.tStart && s.t <= (marks.tEnd != null ? marks.tEnd : marks.tImpact));
  let missing = 0, visSum = 0, visN = 0, noWorld = 0;
  for (const s of inSwing) {
    const f = toFrame(s, o.aspect);
    if (!f) missing++;
    else { visSum += f.vis; visN++; if (f.wsh == null) noWorld++; }
  }
  if (inSwing.length && missing / inSwing.length > 0.15) notes.push('Person in einigen Bildern nicht erkannt');
  if (visN && visSum / visN < 0.5) { notes.push('Koerperpunkte unsicher'); ok = false; }
  if (visN && noWorld / visN > 0.5) notes.push('Keine 3D-Daten, Drehung nur geschaetzt');
  if (marks.tImpact > marks.tTop) {
    const nDown = (samples || []).filter((s) => s.t >= marks.tTop && s.t <= marks.tImpact).length;
    if (nDown < 5) notes.push('Abschwung nur wenige Bilder, Tempo nur grob');
  }
  if (visN < 5) ok = false;
  return { ok, fps, notes };
}

/** Bewertung der Kennzahlen: je 'good' | 'ok' | 'off'. Fehlende Werte gelten neutral als 'ok'. */
export function rate(metrics) {
  const m = metrics || {};
  const band = (v, good, okay) => (!finite(v) ? 'ok' : good(v) ? 'good' : okay(v) ? 'ok' : 'off');
  return {
    tempo: band(m.tempoRatio, (v) => v >= 2.6 && v <= 3.4, (v) => v >= 2.2 && v <= 4.0),
    head: band(m.headMoveMaxCm, (v) => v < 5, (v) => v < 9),
    leadArm: band(m.leadArmDeg, (v) => v >= 160, (v) => v >= 145),
  };
}

// ---------------------------------------------------------------- Detektor

export class SwingDetector {
  constructor(opts) {
    this.opts = normOpts(opts);
    this._swingId = 0;
    this.reset();
  }

  setOptions(opts) {
    const old = this.opts;
    const merged = normOpts({ ...old, ...(opts || {}) });
    this.opts = merged;
    if (old.handed !== merged.handed || old.aspect !== merged.aspect) this.reset();
  }

  reset() {
    this._state = 'no_person';
    this._frames = [];
    this._samples = [];
    this._ref = null;
    this._sw = null;
    this._S = null;
    this._lastT = null;
    this._lastValidT = null;
    this._lastCalmT = null;
    this._tAddress = null;
  }

  get state() { return this._state; }

  get reference() { return this._ref ? publicRef(this._ref, this.opts.aspect) : null; }

  _k() { return 1 / clamp(this.opts.sensitivity, 0.4, 3); }

  _inSwing() {
    return this._state === 'backswing' || this._state === 'downswing' || this._state === 'follow';
  }

  push(sample) {
    const ev = [];
    if (!sample || !finite(sample.t)) return ev;
    if (this._lastT != null && sample.t <= this._lastT) return ev;
    this._lastT = sample.t;
    this._samples.push(sample);

    const f = toFrame(sample, this.opts.aspect);
    if (!f) {
      if (this._lastValidT != null && sample.t - this._lastValidT > CFG.lostMs && this._state !== 'no_person') {
        this._onLost(sample.t, ev);
      }
      this._trim(sample.t);
      return ev;
    }
    if (this._lastValidT != null && f.t - this._lastValidT > CFG.lostMs && this._state !== 'no_person') {
      this._onLost(f.t, ev);
    }
    this._lastValidT = f.t;
    this._addFrame(f);
    this._step(f, ev);
    this._trim(f.t);
    return ev;
  }

  _onLost(t, ev) {
    if (this._inSwing()) ev.push({ type: 'abort', reason: 'person_verloren', t });
    this._state = 'no_person';
    this._frames = [];
    this._ref = null;
    this._sw = null;
    this._S = null;
  }

  _addFrame(f) {
    const fr = this._frames;
    f.rxRaw = f.rx; f.ryRaw = f.ry;
    fr.push(f);
    const n0 = fr.length;
    if (n0 >= 3 && f.t - fr[n0 - 3].t < 250) {
      const med3 = (k) => { const v = [fr[n0 - 3][k], fr[n0 - 2][k], fr[n0 - 1][k]].sort((x, y) => x - y); return v[1]; };
      f.rx = med3('rxRaw'); f.ry = med3('ryRaw');
    }
    const [a, b] = win(fr, fr.length - 1, CFG.smoothMs, 0);
    const [vx, vy] = slope(fr, a, b, 'rx', 'ry');
    const [hx, hy] = slope(fr, a, b, 'px', 'py');
    f.v = Math.hypot(vx, vy);
    f.hv = Math.hypot(hx, hy);
    // laengeres Fenster (rauschaermer) fuer die Ruhe-Entscheidung
    const [a2, b2] = win(fr, fr.length - 1, 200, 0);
    const [wx, wy] = slope(fr, a2, b2, 'rx', 'ry');
    const [qx, qy] = slope(fr, a2, b2, 'px', 'py');
    f.v2 = Math.hypot(wx, wy);
    f.hv2 = Math.hypot(qx, qy);
  }

  _trim(now) {
    if (this._inSwing()) return;
    const lim = now - CFG.bufferMs;
    let n = 0;
    while (n < this._frames.length && this._frames[n].t < lim) n++;
    if (n) this._frames.splice(0, n);
    n = 0;
    while (n < this._samples.length && this._samples[n].t < lim) n++;
    if (n) this._samples.splice(0, n);
  }

  _toIdle() {
    this._state = 'idle';
    this._ref = null;
    this._sw = null;
  }

  _abort(reason, t, ev) {
    ev.push({ type: 'abort', reason, t });
    this._toIdle();
  }

  _dist(f) {
    const r = this._ref;
    return Math.hypot(f.rx - r.rx, f.ry - r.ry) / r.S;
  }

  _step(f, ev) {
    if (this._state === 'no_person') this._state = 'idle';
    if (this._state === 'idle' || this._state === 'address') {
      this._S = this._S == null ? f.S : this._S + 0.1 * (f.S - this._S);
    }
    const i = this._frames.length - 1;
    switch (this._state) {
      case 'idle': {
        const c = this._calm(f.t);
        if (c) {
          this._ref = c;
          this._state = 'address';
          this._tAddress = f.t;
          this._lastCalmT = f.t;
          ev.push({ type: 'address', t: f.t });
        }
        break;
      }
      case 'address': this._stepAddress(f, ev); break;
      case 'backswing': this._stepBack(f, i, ev); break;
      case 'downswing': this._stepDown(f, i, ev); break;
      case 'follow': this._stepFollow(f, ev); break;
      default: break;
    }
  }

  // Ruhefenster pruefen; liefert die Referenz (ohne die letzten 100 ms) oder null
  _calm(now) {
    const fr = this._frames, n = fr.length, S = this._S;
    if (!S || n < 6) return null;
    const w0 = now - CFG.calmMs;
    if (fr[0].t > w0 + 100) return null;
    let a = n - 1;
    while (a > 0 && fr[a - 1].t >= w0) a--;
    if (n - a < 6) return null;
    const w = fr.slice(a);
    for (const f of w) {
      if (f.hy - f.sy < CFG.handsBelowShoulder * S) return null;
      if (Math.hypot(f.hx - f.px, f.hy - f.py) > CFG.handsNearHip * S) return null;
      if (f.sep > CFG.handsTogether * S) return null;
    }
    const mrx = mean(w.map((f) => f.rx)), mry = mean(w.map((f) => f.ry));
    const mpx = mean(w.map((f) => f.px)), mpy = mean(w.map((f) => f.py));
    for (const f of w) {
      if (Math.hypot(f.rx - mrx, f.ry - mry) > CFG.calmScatter * S) return null;
      if (Math.hypot(f.px - mpx, f.py - mpy) > CFG.calmHipScatter * S) return null;
    }
    if (median(w.map((f) => f.v2)) > CFG.calmSpeed * S) return null;
    if (median(w.map((f) => f.hv2)) > CFG.calmHipSpeed * S) return null;
    const ref = makeRef(w.filter((f) => f.t <= now - 100), this.opts);
    return ref;
  }

  _stepAddress(f, ev) {
    const c = this._calm(f.t);
    if (c) { this._ref = c; this._lastCalmT = f.t; }
    const ref = this._ref;
    const k = this._k();
    const d = this._dist(f);
    if (d > CFG.startDist * k && f.v / ref.S > CFG.startSpeed * k) {
      this._beginSwing(f, ev);
    } else if (f.t - this._lastCalmT > 1500) {
      this._toIdle();
    }
  }

  _beginSwing(f, ev) {
    const fr = this._frames;
    const iT = fr.length - 1;
    const S = this._ref.S;
    const cs = new Array(fr.length);
    const from = Math.max(0, iT - 150);
    for (let i = from; i <= iT; i++) cs[i] = speedAt(fr, i, CFG.centerHalfMs) / S;
    const quiet = [];
    for (let i = from; i <= iT; i++) if (fr[i].t >= f.t - 900 && fr[i].t <= f.t - 300) quiet.push(cs[i]);
    const med = quiet.length >= 3 ? median(quiet) : 0.1;
    const thr = Math.min(0.5, Math.max(CFG.startSpeedLow, 2 * med));
    let tStart = fr[from].t;
    for (let i = iT; i >= from; i--) {
      if (cs[i] < thr) {
        if (i < iT && cs[i + 1] > cs[i]) {
          const q = (thr - cs[i]) / (cs[i + 1] - cs[i]);
          tStart = fr[i].t + q * (fr[i + 1].t - fr[i].t);
        } else tStart = fr[i].t;
        break;
      }
    }
    // Referenz endgueltig aus dem Fenster vor dem Start
    const pre = fr.filter((x) => x.t >= tStart - CFG.refPreMs && x.t <= tStart - CFG.refGapMs);
    const ref = pre.length >= 5 ? makeRef(pre, this.opts) : null;
    if (ref) this._ref = ref;
    this._S = this._ref.S;

    this._sw = { tStart, dmax: 0, iDmax: -1, maxSep: 0, tTop: null, dmin: Infinity, iMin: -1, tImpact: null, slowSince: null };
    this._state = 'backswing';
    for (let i = 0; i < fr.length; i++) if (fr[i].t >= tStart) this._trackBack(fr[i], i);
    ev.push({ type: 'start', t: tStart });
  }

  _trackBack(f, i) {
    const sw = this._sw;
    const d = this._dist(f);
    if (d > sw.dmax) { sw.dmax = d; sw.iDmax = i; }
    // kleinster Abstand der letzten drei Bilder: ein einzelner Ausreisser zaehlt nicht
    const fr = this._frames;
    let sep = f.sep;
    for (let j = Math.max(0, i - 2); j < i; j++) sep = Math.min(sep, fr[j].sep);
    sw.maxSep = Math.max(sw.maxSep, sep / this._ref.S);
  }

  _stepBack(f, i, ev) {
    const sw = this._sw, k = this._k();
    this._trackBack(f, i);
    const d = this._dist(f);
    if (f.t - sw.tStart > CFG.maxBackswingMs) { this._abort('rueckschwung_zu_lang', f.t, ev); return; }
    if (sw.maxSep > CFG.maxSepAbort) { this._abort('einhaendig', f.t, ev); return; }
    const minTop = CFG.minTop * k;
    const margin = Math.max(CFG.reverseMargin, 0.1 * sw.dmax);
    let held = d < sw.dmax - margin;
    if (held) {
      const fr = this._frames;
      let cnt = 1;
      for (let j = i - 1; j >= 0 && f.t - fr[j].t <= 70; j--) {
        if (this._dist(fr[j]) < sw.dmax - margin) cnt++; else { held = false; break; }
      }
      if (cnt < 2) held = false;
    }
    if (sw.dmax >= minTop && held) {
      this._onTop(f, i, ev);
    } else if (sw.dmax < minTop && d < CFG.startDist * k * 0.5 && f.t - sw.tStart > 150) {
      this._abort('zu_klein', f.t, ev);
    }
  }

  _onTop(f, i, ev) {
    const fr = this._frames, sw = this._sw, ref = this._ref;
    const iP = sw.iDmax, tP = fr[iP].t;
    // Parabel auf d(t) um das Maximum
    const ts = [], ys = [];
    for (let j = 0; j <= i; j++) {
      if (Math.abs(fr[j].t - tP) <= 80) { ts.push((fr[j].t - tP) / 1000); ys.push(this._dist(fr[j])); }
    }
    let tTop = tP;
    if (ts.length >= 4) {
      const q = quadFit(ts, ys);
      if (q && q.a < 0) {
        const tau = -q.b / (2 * q.a);
        if (Math.abs(tau) <= 0.08) tTop = tP + tau * 1000;
      }
    }
    if (tTop - sw.tStart < CFG.minBackswingMs) { this._abort('rueckschwung_zu_kurz', f.t, ev); return; }
    if ((ref.ry - fr[iP].ry) / ref.S < CFG.topUp) { this._abort('nicht_hoch_genug', f.t, ev); return; }
    if (sw.maxSep > CFG.maxSepSwing) { this._abort('einhaendig', f.t, ev); return; }
    sw.tTop = tTop;
    sw.tTopSeen = f.t;      // ab hier laeuft die Frist fuer den Abschwung (oben gibt es oft ein Plateau)
    this._state = 'downswing';
    sw.dmin = Infinity; sw.iMin = -1; sw.ymax = -Infinity;
    for (let j = 0; j <= i; j++) if (fr[j].t > tTop) this._trackDown(fr[j], j);
    ev.push({ type: 'top', t: tTop });
  }

  // Treffmoment: tiefster Punkt der Haende im Abschwung. Die Naehe zur Ansprechposition taugt
  // nicht, weil die Haende von der Seite/hinten gesehen im Durchschwung noch einmal dort vorbeikommen.
  _low(f) { return (f.ry - this._ref.ry) / this._ref.S; }   // 0 = Ansprechhoehe, negativ = hoeher

  _trackDown(f, i) {
    const sw = this._sw;
    const y = this._low(f);
    if (sw.iMin < 0 || y > sw.ymax) { sw.ymax = y; sw.iMin = i; }
  }

  _stepDown(f, i, ev) {
    const fr = this._frames, sw = this._sw;
    this._trackDown(f, i);
    if (f.t - sw.tTopSeen > CFG.maxDownswingMs) { this._abort('abschwung_zu_lang', f.t, ev); return; }
    if (sw.iMin < 0) return;
    const y = this._low(f);
    const low = sw.ymax >= -CFG.impactBand;                 // Haende sind wieder etwa auf Ansprechhoehe
    const rising = low && y < sw.ymax - CFG.impactRise && i > sw.iMin + 1;
    const stopped = low && f.t - fr[sw.iMin].t > 250;
    if (rising || stopped) {
      const im = sw.iMin;
      let tI = fr[im].t;
      if (im >= 1 && im + 1 <= i) {
        const yy = (j) => -this._low(fr[j]);
        tI = vertex3(fr[im - 1].t, yy(im - 1), fr[im].t, yy(im), fr[im + 1].t, yy(im + 1));
        if (!(Math.abs(tI - fr[im].t) <= Math.max(fr[im + 1].t - fr[im].t, fr[im].t - fr[im - 1].t))) tI = fr[im].t;
      }
      if (tI - sw.tTop < CFG.minDownswingMs) { this._abort('abschwung_zu_kurz', f.t, ev); return; }
      sw.tImpact = tI;
      this._state = 'follow';
      sw.slowSince = null;
      ev.push({ type: 'impact', t: tI });
    }
  }

  _stepFollow(f, ev) {
    const sw = this._sw, ref = this._ref;
    if (f.v / ref.S < CFG.followSlow) { if (sw.slowSince == null) sw.slowSince = f.t; } else sw.slowSince = null;
    const settled = sw.slowSince != null && f.t - sw.slowSince >= CFG.followSlowMs && f.t - sw.tImpact >= 200;
    if (settled || f.t - sw.tImpact >= CFG.followMaxMs) this._finish(f.t, ev);
  }

  // Hoechsten Punkt rueckblickend verfeinern. Modell: d(t) = dm - aL (t-tv)^2 vor tv und
  // dm - aR (t-tv)^2 danach (gleicher Scheitel, unterschiedliche Kruemmung: sanftes Abbremsen im
  // Rueckschwung, hartes Beschleunigen im Abschwung). tv per Suche, Rest linear. Ein symmetrischer
  // Fit liegt bei solchen Schwuengen einige 10 ms zu frueh.
  _refineTop() {
    const fr = this._frames, sw = this._sw;
    const tP = fr[sw.iDmax].t;
    // Echte Schwuenge haben oben oft ein Plateau: die Haende stehen fast, waehrend der Schlaeger
    // noch auslaeuft. Als hoechster Punkt gilt deshalb der Moment, in dem der Abschwung beginnt:
    // vom schnellsten Punkt des Abschwungs rueckwaerts, bis die Handgeschwindigkeit unter 20 % faellt.
    {
      const S = this._ref.S;
      let iPk = -1, vPk = 0;
      const cs = new Array(fr.length);
      for (let j = sw.iDmax; j < fr.length && fr[j].t <= sw.tImpact + 40; j++) {
        cs[j] = speedAt(fr, j, CFG.centerHalfMs) / S;
        if (cs[j] > vPk) { vPk = cs[j]; iPk = j; }
      }
      if (iPk > sw.iDmax && vPk > 2) {
        // Zeitpunkte, an denen die Geschwindigkeit (rueckwaerts gesehen) unter 40 % bzw. 20 % faellt;
        // die Gerade durch beide wird auf Geschwindigkeit null verlaengert = Beginn des Abschwungs.
        const cross = (thr) => {
          for (let j = iPk - 1; j >= sw.iDmax; j--) {
            if (cs[j] < thr) {
              const q = cs[j + 1] > cs[j] ? (thr - cs[j]) / (cs[j + 1] - cs[j]) : 0;
              return fr[j].t + q * (fr[j + 1].t - fr[j].t);
            }
          }
          return null;
        };
        const t20 = cross(0.2 * vPk), t40 = cross(0.4 * vPk);
        if (t20 != null) {
          let t = t20;
          if (t40 != null && t40 > t20) t = Math.max(t20 - (t40 - t20), t20 - 60, tP - 60);
          if (t - sw.tStart >= CFG.minBackswingMs && sw.tImpact - t >= CFG.minDownswingMs) return t;
        }
      }
    }
    const pts = [];
    for (const f of fr) {
      const dt = f.t - tP;
      if (dt < -250 || dt > 250 || f.t > sw.tImpact) continue;
      const d = this._dist(f);
      if (sw.dmax - d > 0.4) continue;
      pts.push([dt / 1000, d]);
    }
    if (pts.length < 6) return sw.tTop;
    let best = null;
    for (let tv = -0.15; tv <= 0.15; tv += 0.002) {
      // Normalgleichungen fuer [dm, aL, aR]: d = dm - aL*xl - aR*xr
      let n = 0, sl = 0, sr = 0, sll = 0, srr = 0, slr = 0, yd = 0, yl = 0, yr = 0;
      for (const [t, d] of pts) {
        const xl = t < tv ? (t - tv) * (t - tv) : 0, xr = t >= tv ? (t - tv) * (t - tv) : 0;
        n++; sl += xl; sr += xr; sll += xl * xl; srr += xr * xr; slr += xl * xr;
        yd += d; yl += d * xl; yr += d * xr;
      }
      // Unbekannte u=[dm, -aL, -aR]
      const M = [[n, sl, sr], [sl, sll, slr], [sr, slr, srr]];
      const v = [yd, yl, yr];
      const det3 = (m) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
      const D = det3(M);
      if (Math.abs(D) < 1e-15) continue;
      const rep = (c) => M.map((row, r) => row.map((x, k) => (k === c ? v[r] : x)));
      const dm = det3(rep(0)) / D, aL = -det3(rep(1)) / D, aR = -det3(rep(2)) / D;
      if (!(aL > 0 && aR > 0)) continue;
      let sse = 0;
      for (const [t, d] of pts) {
        const x = (t - tv) * (t - tv);
        const e = d - (dm - (t < tv ? aL : aR) * x);
        sse += e * e;
      }
      if (!best || sse < best.sse) best = { sse, tv };
    }
    if (!best) return sw.tTop;
    const t = tP + best.tv * 1000;
    if (Math.abs(t - sw.tTop) > 120 || t - sw.tStart < CFG.minBackswingMs || sw.tImpact - t < CFG.minDownswingMs) return sw.tTop;
    return t;
  }

  _finish(tEnd, ev) {
    const sw = this._sw;
    sw.tTop = this._refineTop();
    const marks = { tAddress: this._tAddress, tStart: sw.tStart, tTop: sw.tTop, tImpact: sw.tImpact, tEnd };
    const samples = this._samples.filter((s) => s.t >= sw.tStart - CFG.preMs && s.t <= tEnd);
    const o = { handed: this.opts.handed, aspect: this.opts.aspect, _ref: this._ref };
    const metrics = analyzeSwing(samples, marks, o);
    const quality = assessQuality(samples, marks, o);
    ev.push({
      type: 'swing',
      swing: {
        id: ++this._swingId,
        tStart: sw.tStart, tTop: sw.tTop, tImpact: sw.tImpact, tEnd,
        samples, metrics, quality,
      },
    });
    this._toIdle();
  }

  // Live-Werte fuer die Anzeige
  live(sample) {
    const f = sample ? toFrame(sample, this.opts.aspect) : null;
    if (!f) return null;
    const ref = this._ref;
    // Handgeschwindigkeit aus dem Puffer plus diesem Sample
    const fr = this._frames;
    let tmp = fr.filter((x) => x.t >= f.t - CFG.smoothMs - 1 && x.t < f.t);
    const last = fr[fr.length - 1];
    if (last && last.t === f.t) tmp = fr.filter((x) => x.t >= f.t - CFG.smoothMs - 1);
    else tmp.push(f);
    let speed = 0;
    if (tmp.length >= 2) {
      const [vx, vy] = slope(tmp, 0, tmp.length - 1, 'rx', 'ry');
      speed = Math.hypot(vx, vy) / (ref ? ref.S : (this._S || f.S));
    }
    const out = {
      state: this._state,
      shoulderTurnDeg: null, hipTurnDeg: null, headSideCm: null, headUpCm: null,
      handSpeed: r1(speed),
    };
    if (ref) {
      const turn = (ang, refAng, key, baseW, frontal) => {
        const fore = Math.acos(clamp(f[key] / baseW, 0, 1)) * DEG;
        if (ang == null || refAng == null) return fore;
        const world = Math.abs(wrapPi(ang - refAng)) * DEG;
        // kleine Verkuerzungen sind Rauschen (1 % schmaler waeren schon 8 Grad): erst ab 30 Grad werten
        return frontal && baseW > frontal * ref.S && fore > 30 ? Math.max(world, fore) : world;
      };
      out.shoulderTurnDeg = r1(turn(f.wsh, ref.shAng, 'shW', ref.shW, CFG.frontalShW));
      out.hipTurnDeg = r1(turn(f.whp, ref.hipAng, 'hipW', ref.hipW, 0));
      const h = headPos(f, ref.useEars);
      if (h) {
        out.headSideCm = r1(ref.targetSign * (h.x - ref.head.x) * ref.cmPerUnit);
        out.headUpCm = r1(-(h.y - ref.head.y) * ref.cmPerUnit);
      }
    }
    return out;
  }
}
