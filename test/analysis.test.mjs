// Tests fuer analysis.js: synthetischer Schwung-Generator + Pruefungen.
// Ausfuehren: node --test test/
import test from 'node:test';
import assert from 'node:assert/strict';
import { SwingDetector, analyzeSwing, rate, DEFAULTS } from '../analysis.js';

// ------------------------------------------------------------------ Generator

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function gauss(r) {
  let u = 0;
  while (!u) u = r();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r());
}
const smooth = (u) => { u = Math.min(1, Math.max(0, u)); return u * u * (3 - 2 * u); };
const bez = (p0, p1, p2, t) => p0.map((_, i) => (1 - t) * (1 - t) * p0[i] + 2 * (1 - t) * t * p1[i] + t * t * p2[i]);
const lerp3 = (a, b, t) => a.map((_, i) => a[i] + (b[i] - a[i]) * t);

const SC = 0.4;            // Bildhoehen-Einheiten pro Meter
const A_ = [0.05, 0.0, -0.20];       // Haende beim Ansprechen (Meter, relativ zur Hueftmitte, z<0 = zur Kamera)
const TOP = [-0.22, -0.88, 0.15];
const IMP = [0.08, -0.02, -0.20];
const FIN = [0.30, -0.80, 0.05];
const P1B = [-0.35, -0.25, -0.10];
const P1D = [-0.20, -0.20, -0.18];
const P1F = [0.33, -0.02, -0.10];

function mx(p, m) { return [p[0] * m, p[1], p[2]]; }
function rot(deg, m, x, z) {   // Drehung um die Hochachse; positiv = Brust dreht zur Trail-Seite
  const a = deg * m * Math.PI / 180;
  return [x * Math.cos(a) + z * Math.sin(a), -x * Math.sin(a) + z * Math.cos(a)];
}
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a) => Math.hypot(a[0], a[1], a[2]);

function elbowOf(S, W, a, b, pole) {
  const d = sub(W, S);
  const D = len(d);
  const u = mul(d, 1 / D);
  const Dc = Math.min(D, a + b - 1e-6);
  const x = (a * a - b * b + Dc * Dc) / (2 * Dc);
  const h = Math.sqrt(Math.max(0, a * a - x * x));
  let p = sub(pole, mul(u, dot(pole, u)));
  if (len(p) < 1e-6) p = [0, 1, 0];
  p = mul(p, 1 / len(p));
  return add(add(S, mul(u, x)), mul(p, h));
}

const AR = 0.526, BR = 0.474;

// Koerperpunkte (Meter). P: { bodyX, H, shRot, hipRot, head:[dx,dy], wrists:{left,right}, k }
function bodyPoints(P, m) {
  const pts = new Array(33);
  const set = (i, p) => { pts[i] = p; };
  const sRot = (x) => { const [X, Z] = rot(P.shRot, m, x, 0); return [X, -0.5, Z]; };
  const hRot = (x) => { const [X, Z] = rot(P.hipRot, m, x, 0); return [X, 0, Z]; };
  const SL = sRot(0.2), SR = sRot(-0.2);
  set(11, SL); set(12, SR);
  set(23, hRot(0.15)); set(24, hRot(-0.15));
  const ho = [P.head[0], P.head[1], 0];
  set(7, add([0.08, -0.70, 0], ho)); set(8, add([-0.08, -0.70, 0], ho));
  set(0, add([0, -0.68, -0.10], ho));
  [1, 2, 3].forEach((i) => set(i, add([0.03, -0.72, -0.09], ho)));
  [4, 5, 6].forEach((i) => set(i, add([-0.03, -0.72, -0.09], ho)));
  set(9, add([0.02, -0.64, -0.08], ho)); set(10, add([-0.02, -0.64, -0.08], ho));
  set(25, [0.12, 0.45, 0]); set(26, [-0.12, 0.45, 0]);
  set(27, [0.14, 0.88, 0]); set(28, [-0.14, 0.88, 0]);
  set(29, [0.14, 0.92, 0]); set(30, [-0.14, 0.92, 0]);
  set(31, [0.14, 0.92, -0.1]); set(32, [-0.14, 0.92, -0.1]);
  // Handgelenke: Lead-Hand etwas hoeher; linkes Handgelenk liegt auf der +x-Seite
  const offL = [0.03, m === 1 ? -0.04 : 0.04, 0];
  const offR = [-0.03, m === 1 ? 0.04 : -0.04, 0];
  const WL = P.wrists && P.wrists.left ? P.wrists.left : add(P.H, offL);
  const WR = P.wrists && P.wrists.right ? P.wrists.right : add(P.H, offR);
  set(15, WL); set(16, WR);
  const a = AR * P.k, b = BR * P.k;
  set(13, elbowOf(SL, WL, a, b, [0.6, 1, 0]));
  set(14, elbowOf(SR, WR, a, b, [-0.6, 1, 0]));
  set(17, add(WL, [0, 0.05, 0])); set(19, add(WL, [0, 0.05, 0])); set(21, add(WL, [0, 0.05, 0]));
  set(18, add(WR, [0, 0.05, 0])); set(20, add(WR, [0, 0.05, 0])); set(22, add(WR, [0, 0.05, 0]));
  return pts;
}

// Armlaengen so waehlen, dass der Fuehrungsarm am hoechsten Punkt den Winkel leadArm hat
function calibrateK(o, m) {
  const p = { H: mx(TOP, m), shRot: o.shoulderTurn, hipRot: o.hipTurn, head: [0, 0] };
  const pts = bodyPoints({ ...p, k: 1 }, m);
  const lead = m === 1 ? 11 : 12;
  const wr = m === 1 ? 15 : 16;
  const D = len(sub(pts[wr], pts[lead]));
  const th = o.leadArm * Math.PI / 180;
  return D / Math.sqrt(AR * AR + BR * BR - 2 * AR * BR * Math.cos(th));
}

function poseToSample(P, o, m, rnd, t) {
  const pts = bodyPoints(P, m);
  const cx = o.aspect / 2, cy = 0.6;
  const nl = 0.0015 * o.noise, nw = 0.004 * o.noise;
  const lm = pts.map((p) => {
    const ux = cx + (p[0] + P.bodyX) * SC + gauss(rnd) * nl;
    const uy = cy + p[1] * SC + gauss(rnd) * nl;
    return { x: ux / o.aspect, y: uy, z: p[2] * SC, visibility: 0.9 + 0.1 * rnd() };
  });
  const wl = o.noWorld ? null : pts.map((p) => ({ x: p[0] + gauss(rnd) * nw, y: p[1] + gauss(rnd) * nw, z: p[2] + gauss(rnd) * nw }));
  return { t, lm, wl };
}

function baseOpts(opts) {
  return {
    fps: 30, backswingMs: 900, downswingMs: 300, shoulderTurn: 90, hipTurn: 45, headDrift: 0,
    handed: 'right', noise: 1, aspect: 0.5625, leadArm: 165, calmMs: 1500, count: 1,
    pauseMs: 40, followMs: 600, holdMs: 500, returnMs: 800, tailMs: 600, jitterMs: 0, seed: 1, noWorld: false,
    ...opts,
  };
}

function timestamps(o, durMs, rnd) {
  const dt = 1000 / o.fps;
  const ts = [];
  for (let i = 0; i * dt <= durMs; i++) {
    let t = i * dt;
    if (o.jitterMs && i > 0) t += (rnd() * 2 - 1) * Math.min(o.jitterMs, dt * 0.4);
    ts.push(t);
  }
  return ts;
}

// Pose-Parameter eines Schwung-Zyklus zum Zeitpunkt t (ms ab Zyklusbeginn)
function cyclePose(o, m, t, k) {
  // backswingMs/downswingMs gelten bis zur Mitte der Umkehr-Pause (tTop)
  const B = o.backswingMs - o.pauseMs / 2, D = o.downswingMs - o.pauseMs / 2;
  const t0 = o.calmMs, t1 = t0 + B, t2 = t1 + o.pauseMs, t3 = t2 + D, t4 = t3 + o.followMs, t5 = t4 + o.holdMs, t6 = t5 + o.returnMs;
  const A = mx(A_, m);
  const bre = Math.sin(2 * Math.PI * t / 4000) * 0.003;
  let H = [A[0], A[1] + bre, A[2]], sh = 0, hp = 0, g = 0;
  if (t < t0) { /* ruhig */ }
  else if (t < t1) {
    const p = smooth((t - t0) / B);
    H = bez(A, mx(P1B, m), mx(TOP, m), p); sh = o.shoulderTurn * p; hp = o.hipTurn * p; g = p;
  } else if (t < t2) {
    H = mx(TOP, m); sh = o.shoulderTurn; hp = o.hipTurn; g = 1;
  } else if (t < t3) {
    const u = (t - t2) / D, p = 2.2 * u * u - 1.2 * u * u * u;
    H = bez(mx(TOP, m), mx(P1D, m), mx(IMP, m), p);
    sh = o.shoulderTurn * (1 - p); hp = o.hipTurn * (1 - Math.min(1, 1.4 * p)); g = 1;
  } else if (t < t4) {
    const q = (t - t3) / o.followMs, pf = 1 - (1 - q) * (1 - q);
    H = bez(mx(IMP, m), mx(P1F, m), mx(FIN, m), pf);
    sh = -0.7 * o.shoulderTurn * pf; hp = -0.9 * o.hipTurn * pf; g = 1;
  } else if (t < t5) {
    H = mx(FIN, m); sh = -0.7 * o.shoulderTurn; hp = -0.9 * o.hipTurn; g = 1;
  } else if (t < t6) {
    const w = smooth((t - t5) / o.returnMs);
    H = lerp3(mx(FIN, m), A, w); sh = -0.7 * o.shoulderTurn * (1 - w); hp = -0.9 * o.hipTurn * (1 - w); g = 1 - w;
  }
  const P = { bodyX: 0, H, shRot: sh, hipRot: hp, head: [m * o.headDrift / 100 * g, 0], k };
  return { P, total: t6 + 300 };
}

/**
 * Erzeugt eine Schwung-Abfolge. Rueckgabe: { samples, truth } mit truth = Liste je Schwung
 * { tStart, tTop, tImpact, tEnd }.
 */
export function makeSwing(opts) {
  const o = baseOpts(opts);
  const m = o.handed === 'left' ? -1 : 1;
  const rnd = mulberry32(o.seed);
  const k = calibrateK(o, m);
  const cyc = cyclePose(o, m, 0, k).total;
  const dur = cyc * o.count;
  const ts = timestamps(o, dur, rnd);
  const samples = ts.map((t) => {
    const c = Math.min(o.count - 1, Math.floor(t / cyc));
    const { P } = cyclePose(o, m, t - c * cyc, k);
    return poseToSample(P, o, m, rnd, t);
  });
  const truth = [];
  for (let c = 0; c < o.count; c++) {
    const base = c * cyc;
    const t0 = base + o.calmMs, tTop = t0 + o.backswingMs, t3 = tTop + o.downswingMs;
    truth.push({ tStart: t0, tTop, tImpact: t3, tEnd: t3 + o.followMs });
  }
  return { samples, truth, opts: o };
}

// Szenarien ohne Schwung: 'still', 'wave' (Winken mit einer Hand), 'walk' (Hin- und Hergehen)
export function makeScenario(kind, opts) {
  const o = baseOpts(opts);
  const m = o.handed === 'left' ? -1 : 1;
  const rnd = mulberry32(o.seed);
  const k = 0.56;
  const A = mx(A_, m);
  const dur = kind === 'walk' ? 12000 : kind === 'wave' ? 8000 : 8000;
  const ts = timestamps(o, dur, rnd);
  const samples = ts.map((t) => {
    const P = { bodyX: 0, H: [A[0], A[1] + Math.sin(2 * Math.PI * t / 4000) * 0.003, A[2]], shRot: 0, hipRot: 0, head: [0, 0], k };
    if (kind === 'wave') {
      const tw0 = 1500, tw1 = tw0 + 500, tw2 = tw1 + 2500, tw3 = tw2 + 500;
      if (t >= tw0 && t < tw3) {
        let up = 0;
        if (t < tw1) up = smooth((t - tw0) / 500);
        else if (t < tw2) up = 1;
        else up = 1 - smooth((t - tw2) / 500);
        const base = add(A, [-0.03, 0.04, 0]);
        const wave = [-0.35 + 0.15 * Math.sin(2 * Math.PI * 2.5 * (t - tw1) / 1000), -0.85, 0.0];
        P.wrists = { right: lerp3(base, wave, up) };
      }
    } else if (kind === 'walk') {
      P.bodyX = 0.6 * Math.sin(2 * Math.PI * t / 5000);
      if (!o.clasped) {
        const sw = 0.08 * Math.sin(2 * Math.PI * t / 1000);
        P.wrists = { left: [0.22, 0.05 - Math.abs(sw) * 0.1, sw], right: [-0.22, 0.05 - Math.abs(sw) * 0.1, -sw] };
      }
    }
    return poseToSample(P, o, m, rnd, t);
  });
  return { samples, opts: o };
}

// ------------------------------------------------------------------ Hilfen fuer die Tests

function run(samples, opts) {
  const det = new SwingDetector(opts);
  const events = [];
  for (const s of samples) for (const e of det.push(s)) events.push(e);
  return { det, events };
}
const types = (events) => events.map((e) => e.type);
const swings = (events) => events.filter((e) => e.type === 'swing').map((e) => e.swing);
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol + 1e-9, `${msg || ''} ${a} nicht innerhalb ${tol} von ${b}`);

// ------------------------------------------------------------------ Tests

for (const fps of [30, 60]) {
  test(`Tempo 900/300 ms bei ${fps} fps wird erkannt`, () => {
    const { samples, truth } = makeSwing({ fps });
    const { events } = run(samples, { handed: 'right' });
    assert.deepEqual(types(events).filter((t) => t !== 'abort'), ['address', 'start', 'top', 'impact', 'swing']);
    assert.equal(events.filter((e) => e.type === 'abort').length, 0);
    const sw = swings(events)[0];
    near(sw.metrics.tempoRatio, 3.0, fps === 30 ? 0.35 : 0.2, 'tempoRatio');
    near(sw.tStart, truth[0].tStart, 60, 'tStart');
    near(sw.tTop, truth[0].tTop, 50, 'tTop');
    // absolute Marken tragen ein Bild Verzoegerung (Ausreisser-Filter ueber drei Bilder); die Dauern nicht
    near(sw.tImpact, truth[0].tImpact, 30 + 1000 / fps, 'tImpact');
    assert.ok(sw.tStart < sw.tTop && sw.tTop < sw.tImpact && sw.tImpact < sw.tEnd);
    assert.ok(sw.samples.length > 10 && sw.samples[0].t <= sw.tStart - 400);
    assert.equal(sw.quality.notes.some((n) => n.includes('Bildrate')), fps < 40);
  });
}

test('Schulterdrehung 90 Grad / Hueftdrehung 45 Grad', () => {
  const { samples } = makeSwing({ fps: 30, shoulderTurn: 90, hipTurn: 45 });
  const sw = swings(run(samples).events)[0];
  assert.equal(sw.metrics.turnSource, 'world');
  near(sw.metrics.shoulderTurnDeg, 90, 8, 'Schulter');
  near(sw.metrics.hipTurnDeg, 45, 8, 'Huefte');
  near(sw.metrics.xFactorDeg, 45, 10, 'X-Factor');
});

test('Andere Drehungen: 70 / 30 Grad', () => {
  const { samples } = makeSwing({ fps: 60, shoulderTurn: 70, hipTurn: 30 });
  const sw = swings(run(samples).events)[0];
  near(sw.metrics.shoulderTurnDeg, 70, 8);
  near(sw.metrics.hipTurnDeg, 30, 8);
});

test('Kopfdrift 6 cm (zum Ziel und weg vom Ziel) wird auf +-2 cm gemessen', () => {
  for (const drift of [6, -6]) {
    const { samples } = makeSwing({ fps: 30, headDrift: drift });
    const sw = swings(run(samples).events)[0];
    near(sw.metrics.headMoveSideCm, drift, 2, `seitlich bei ${drift}`);
    near(sw.metrics.headMoveMaxCm, 6, 2, 'max');
    near(sw.metrics.headMoveUpCm, 0, 2, 'hoch');
  }
  const still = swings(run(makeSwing({ fps: 30, headDrift: 0 }).samples).events)[0];
  assert.ok(still.metrics.headMoveMaxCm < 2.5, `Kopf ohne Drift: ${still.metrics.headMoveMaxCm}`);
});

test('Fuehrungsarm 165 Grad am hoechsten Punkt', () => {
  const sw = swings(run(makeSwing({ fps: 30, leadArm: 165 }).samples).events)[0];
  near(sw.metrics.leadArmDeg, 165, 6);
  const bent = swings(run(makeSwing({ fps: 30, leadArm: 130 }).samples).events)[0];
  near(bent.metrics.leadArmDeg, 130, 6);
  assert.equal(rate(bent.metrics).leadArm, 'off');
});

test('Zwei Schwuenge hintereinander ergeben zwei swing-Ereignisse', () => {
  const { samples } = makeSwing({ fps: 30, count: 2 });
  const { events } = run(samples);
  assert.equal(swings(events).length, 2);
  assert.deepEqual(types(events).filter((t) => t !== 'abort'),
    ['address', 'start', 'top', 'impact', 'swing', 'address', 'start', 'top', 'impact', 'swing']);
  const [a, b] = swings(events);
  assert.notEqual(a.id, b.id);
  near(b.metrics.tempoRatio, 3.0, 0.4);
});

test('Ruhiges Stehen, Winken, Hin-und-her-Gehen ergeben keinen Schwung', () => {
  for (const fps of [30, 60]) {
    for (const kind of ['still', 'wave', 'walk']) {
      const { events } = run(makeScenario(kind, { fps }).samples);
      assert.equal(swings(events).length, 0, `${kind}@${fps}: ${JSON.stringify(types(events))}`);
      assert.ok(!types(events).includes('impact'), `${kind}@${fps}: impact`);
    }
  }
  // Winken wird als einhaendige Bewegung abgebrochen, nicht erst nach 3 s Zeitueberschreitung
  const wave = run(makeScenario('wave', { fps: 30 }).samples).events;
  assert.ok(wave.some((e) => e.type === 'abort' && e.reason === 'einhaendig'), JSON.stringify(types(wave)));
  // Gehen mit zusammengefalteten Haenden: Koerper bewegt sich, Haende relativ nicht
  const { events } = run(makeScenario('walk', { fps: 30, clasped: true }).samples);
  assert.equal(swings(events).length, 0, JSON.stringify(types(events)));
});

test('Ruhiges Stehen setzt eine Referenz und bleibt in address', () => {
  const { det, events } = run(makeScenario('still', { fps: 30 }).samples);
  assert.equal(det.state, 'address');
  assert.equal(types(events).filter((t) => t === 'address').length, 1);
  const ref = det.reference;
  assert.ok(ref && ref.cmPerUnit > 100 && ref.cmPerUnit < 400);
  assert.ok(ref.head.x > 0 && ref.head.x < 1 && ref.head.y > 0 && ref.head.y < 1);
  near(ref.shoulderWidth, 0.4 * 0.4, 0.01);
});

test('Linkshaender funktioniert, Rechtshaender-Einstellung nicht', () => {
  const { samples } = makeSwing({ fps: 30, handed: 'left', headDrift: 6, leadArm: 160 });
  const sw = swings(run(samples, { handed: 'left' }).events)[0];
  assert.ok(sw, 'kein Schwung erkannt');
  near(sw.metrics.tempoRatio, 3.0, 0.35);
  near(sw.metrics.shoulderTurnDeg, 90, 8);
  near(sw.metrics.headMoveSideCm, 6, 2, 'Kopf Richtung Ziel');
  near(sw.metrics.leadArmDeg, 160, 6);
  // mit falscher Seite: Erkennung klappt, Fuehrungsarm ist dann der falsche Arm
  const wrong = swings(run(samples, { handed: 'right' }).events)[0];
  assert.ok(wrong && !(Math.abs(wrong.metrics.leadArmDeg - 160) < 3));
});

test('Fehlende wl faellt auf 2D zurueck, ohne zu werfen', () => {
  const { samples } = makeSwing({ fps: 30, noWorld: true, shoulderTurn: 70, hipTurn: 40 });
  let sw;
  assert.doesNotThrow(() => { sw = swings(run(samples).events)[0]; });
  assert.ok(sw, 'kein Schwung ohne wl');
  assert.equal(sw.metrics.turnSource, 'foreshortening');
  near(sw.metrics.shoulderTurnDeg, 70, 10);
  near(sw.metrics.hipTurnDeg, 40, 10);
  assert.ok(Number.isFinite(sw.metrics.leadArmDeg));
  assert.ok(sw.quality.notes.some((n) => n.includes('3D')));
  // Kopf: Umrechnung ueber Annahme 0,40 m Schulterbreite
  const d = swings(run(makeSwing({ fps: 30, noWorld: true, headDrift: 6 }).samples).events)[0];
  near(d.metrics.headMoveSideCm, 6, 2);
});

test('Einzelne null-Samples und unsichere Handgelenke stoeren nicht', () => {
  const { samples, truth } = makeSwing({ fps: 30 });
  const bad = samples.map((s, i) => {
    if (i % 17 === 5) return { t: s.t, lm: null, wl: null };
    if (i % 23 === 7) return { ...s, lm: s.lm.map((p, j) => (j === 15 ? { ...p, visibility: 0.1 } : p)) };
    return s;
  });
  const { events } = run(bad);
  const sw = swings(events);
  assert.equal(sw.length, 1, JSON.stringify(types(events)));
  near(sw[0].metrics.tempoRatio, 3.0, 0.5);
  near(sw[0].tImpact, truth[0].tImpact, 50);
});

test('Person verschwindet: abort und no_person; danach geht es weiter', () => {
  const { samples } = makeSwing({ fps: 30, count: 2 });
  const det = new SwingDetector();
  const events = [];
  let state = null;
  for (const s of samples) {
    // mitten im ersten Rueckschwung 0,8 s lang keine Person
    const gone = s.t > 2000 && s.t < 2800;
    for (const e of det.push(gone ? { t: s.t, lm: null, wl: null } : s)) events.push(e);
    if (s.t === samples.find((x) => x.t > 2700).t) state = det.state;
  }
  assert.equal(state, 'no_person');
  assert.ok(events.some((e) => e.type === 'abort' && e.reason === 'person_verloren'), JSON.stringify(types(events)));
  assert.equal(swings(events).length, 1);   // der zweite Schwung kommt durch
});

test('Unplausible Schwuenge werden abgebrochen', () => {
  // Abschwung viel zu langsam
  let r = run(makeSwing({ fps: 30, downswingMs: 1600 }).samples);
  assert.equal(swings(r.events).length, 0);
  assert.ok(r.events.some((e) => e.type === 'abort'), JSON.stringify(types(r.events)));
  // Rueckschwung unter 0,3 s
  r = run(makeSwing({ fps: 60, backswingMs: 200, downswingMs: 300 }).samples);
  assert.equal(swings(r.events).length, 0);
  // Rueckschwung ueber 3 s
  r = run(makeSwing({ fps: 30, backswingMs: 5000, downswingMs: 300 }).samples);
  assert.equal(swings(r.events).length, 0);
});

test('Unregelmaessige Zeitstempel und 24 fps', () => {
  const j = swings(run(makeSwing({ fps: 40, jitterMs: 6, seed: 3 }).samples).events)[0];
  assert.ok(j, 'kein Schwung bei Jitter');
  near(j.metrics.tempoRatio, 3.0, 0.35);
  const s24 = swings(run(makeSwing({ fps: 24 }).samples).events)[0];
  assert.ok(s24, 'kein Schwung bei 24 fps');
  near(s24.metrics.tempoRatio, 3.0, 0.6);
  assert.ok(s24.quality.notes.some((n) => n.includes('Bildrate')));
});

test('Rauschen und verschiedene Seeds', () => {
  for (const [noise, tol] of [[1, 0.35], [2, 0.8]]) {
    for (const seed of [2, 3, 4, 5, 6, 7, 8]) {
      const sw = swings(run(makeSwing({ fps: 30, noise, seed }).samples).events);
      assert.equal(sw.length, 1, `noise ${noise} seed ${seed}`);
      near(sw[0].metrics.tempoRatio, 3.0, tol, `noise ${noise} seed ${seed}`);
      near(sw[0].metrics.shoulderTurnDeg, 90, 8, `noise ${noise} seed ${seed}`);
    }
  }
});

test('Andere Tempi: 1200/300 (4,0) und 800/400 (2,0)', () => {
  const a = swings(run(makeSwing({ fps: 60, backswingMs: 1200, downswingMs: 300 }).samples).events)[0];
  near(a.metrics.tempoRatio, 4.0, 0.4);
  const b = swings(run(makeSwing({ fps: 60, backswingMs: 800, downswingMs: 400 }).samples).events)[0];
  near(b.metrics.tempoRatio, 2.0, 0.3);
});

test('Seitenverhaeltnis wird beruecksichtigt (Querformat 1.78)', () => {
  const { samples } = makeSwing({ fps: 30, aspect: 1.78, headDrift: 6 });
  const sw = swings(run(samples, { aspect: 1.78 }).events)[0];
  assert.ok(sw);
  near(sw.metrics.headMoveSideCm, 6, 2);
  near(sw.metrics.tempoRatio, 3.0, 0.35);
});

test('analyzeSwing ist rein und laeuft direkt auf Samples', () => {
  const { samples, truth } = makeSwing({ fps: 60, headDrift: 4 });
  const t = truth[0];
  const m = analyzeSwing(samples, { tAddress: t.tStart - 500, ...t }, {});
  near(m.backswingMs, 900, 5);
  near(m.downswingMs, 300, 5);
  near(m.tempoRatio, 3.0, 0.1);
  near(m.shoulderTurnDeg, 90, 8);
  near(m.headMoveSideCm, 4, 2);
  assert.doesNotThrow(() => analyzeSwing([], { tStart: 0, tTop: 1, tImpact: 2 }, {}));
});

test('Empfindlichkeit: unempfindlich verwirft kleinen Schwung nicht grundlos, empfindlich bleibt stabil', () => {
  const { samples } = makeSwing({ fps: 30 });
  assert.equal(swings(run(samples, { sensitivity: 0.7 }).events).length, 1);
  assert.equal(swings(run(samples, { sensitivity: 1.5 }).events).length, 1);
  assert.equal(swings(run(makeScenario('wave', { fps: 30 }).samples, { sensitivity: 2 }).events).length, 0);
});

test('live(): null ohne Person, sonst Werte relativ zur Referenz', () => {
  const { samples, truth } = makeSwing({ fps: 30, headDrift: 6 });
  const det = new SwingDetector();
  assert.equal(det.live({ t: 0, lm: null, wl: null }), null);
  assert.equal(det.state, 'no_person');
  let atTop = null, atRest = null;
  for (const s of samples) {
    det.push(s);
    const l = det.live(s);
    if (s.t > 1300 && s.t < 1450) atRest = l;
    if (s.t >= truth[0].tTop && !atTop) atTop = l;
  }
  assert.ok(atRest && atRest.shoulderTurnDeg < 6 && atRest.handSpeed < 1, JSON.stringify(atRest));
  assert.ok(atTop && atTop.shoulderTurnDeg > 75, JSON.stringify(atTop));
  assert.ok(atTop.handSpeed < 3);
});

test('rate() Grenzen', () => {
  const r = (tempoRatio, headMoveMaxCm, leadArmDeg) => rate({ tempoRatio, headMoveMaxCm, leadArmDeg });
  // Tempo
  assert.equal(r(2.6, 0, 180).tempo, 'good');
  assert.equal(r(3.4, 0, 180).tempo, 'good');
  assert.equal(r(3.0, 0, 180).tempo, 'good');
  assert.equal(r(2.5, 0, 180).tempo, 'ok');
  assert.equal(r(3.5, 0, 180).tempo, 'ok');
  assert.equal(r(2.2, 0, 180).tempo, 'ok');
  assert.equal(r(4.0, 0, 180).tempo, 'ok');
  assert.equal(r(2.1, 0, 180).tempo, 'off');
  assert.equal(r(4.1, 0, 180).tempo, 'off');
  // Kopf
  assert.equal(r(3, 4.9, 180).head, 'good');
  assert.equal(r(3, 5, 180).head, 'ok');
  assert.equal(r(3, 8.9, 180).head, 'ok');
  assert.equal(r(3, 9, 180).head, 'off');
  // Fuehrungsarm
  assert.equal(r(3, 0, 160).leadArm, 'good');
  assert.equal(r(3, 0, 159.9).leadArm, 'ok');
  assert.equal(r(3, 0, 145).leadArm, 'ok');
  assert.equal(r(3, 0, 144.9).leadArm, 'off');
  // fehlende Werte werfen nicht
  assert.doesNotThrow(() => rate({}));
  assert.doesNotThrow(() => rate(null));
});

test('DEFAULTS und Optionen zur Laufzeit', () => {
  assert.deepEqual(DEFAULTS, { handed: 'right', aspect: 0.5625, sensitivity: 1.0 });
  const det = new SwingDetector({ handed: 'left' });
  assert.equal(det.opts.handed, 'left');
  det.setOptions({ sensitivity: 2 });
  assert.equal(det.opts.sensitivity, 2);
  assert.equal(det.opts.handed, 'left');
  det.reset();
  assert.equal(det.state, 'no_person');
  assert.equal(det.reference, null);
});
