// Spielt die aus echten Videos gezogenen Koerperpunkte durch die Schwungerkennung.
//   node test/replay.mjs test/data/suvi_rt60.json [--v] [--speed 8]
// --speed N: Zeitstempel durch N teilen (Zeitlupenaufnahme als Echtzeit behandeln)
import { readFileSync } from 'node:fs';
import { SwingDetector, rate } from '../analysis.js';

const args = process.argv.slice(2);
const verbose = args.includes('--v');
const si = args.indexOf('--speed');
const speed = si >= 0 ? Number(args[si + 1]) : 1;
const hi = args.indexOf('--handed');
const handed = hi >= 0 ? args[hi + 1] : 'right';
const ei = args.indexOf('--every');
const every = ei >= 0 ? Number(args[ei + 1]) : 1;
const files = args.filter((a) => a.endsWith('.json'));

const unpack = (pts, vis) => (pts ? pts.map((p) => ({ x: p[0], y: p[1], z: p[2], visibility: vis ? p[3] : 1 })) : null);

for (const file of files) {
  const d = JSON.parse(readFileSync(file, 'utf8'));
  const det = new SwingDetector({ handed, aspect: d.aspect });
  const states = {};
  const swings = [];
  let aborts = 0;
  for (const [idx, s] of d.samples.entries()) {
    if (idx % every) continue;
    const sample = { t: s.t / speed, lm: unpack(s.lm, true), wl: unpack(s.wl, false) };
    const evs = det.push(sample) || [];
    det.live(sample);
    states[det.state] = (states[det.state] || 0) + 1;
    for (const e of evs) {
      if (verbose && e.type !== 'swing') console.log(`  ${(sample.t / 1000).toFixed(2)}s ${e.type}${e.reason ? ' (' + e.reason + ')' : ''}`);
      if (e.type === 'abort') aborts++;
      if (e.type === 'swing') swings.push(e.swing);
    }
  }
  console.log(`\n${d.name}  (${(d.fps * speed / every).toFixed(0)} fps effektiv, ${(d.samples.length / d.fps / speed).toFixed(1)} s)  Schwuenge: ${swings.length}, Abbrueche: ${aborts}`);
  console.log('  Zustaende:', JSON.stringify(states));
  for (const sw of swings) {
    const m = sw.metrics;
    const r = rate(m);
    const f = (v, n = 0) => (v == null || !isFinite(v) ? '–' : v.toFixed(n));
    console.log(`  @${(sw.tStart / 1000).toFixed(2)}s  Rueck ${f(m.backswingMs)} ms  Ab ${f(m.downswingMs)} ms  Tempo ${f(m.tempoRatio, 1)} (${r.tempo})  Schulter ${f(m.shoulderTurnDeg)}°  Huefte ${f(m.hipTurnDeg)}°  Kopf max ${f(m.headMoveMaxCm, 1)} cm (${r.head})  Arm ${f(m.leadArmDeg)}° (${r.leadArm})  [${m.turnSource}] ${sw.quality && sw.quality.notes ? sw.quality.notes.join('; ') : ''}`);
  }
}
