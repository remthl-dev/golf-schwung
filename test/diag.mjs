// Druckt die Rohsignale (Haende relativ zur Huefte, in Rumpflaengen) zum Einstellen der Schwellen.
import { readFileSync } from 'node:fs';
const [file, speedArg, stepArg] = process.argv.slice(2);
const speed = Number(speedArg || 1), step = Number(stepArg || 3);
const d = JSON.parse(readFileSync(file, 'utf8'));
const a = d.aspect;
let prev = null;
d.samples.forEach((s, i) => {
  if (!s.lm) { if (i % step === 0) console.log((s.t / speed / 1000).toFixed(2), 'keine Person'); return; }
  const P = (k) => ({ x: s.lm[k][0] * a, y: s.lm[k][1], v: s.lm[k][3] });
  const mid = (p, q) => ({ x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 });
  const sh = mid(P(11), P(12)), hip = mid(P(23), P(24)), hands = mid(P(15), P(16));
  const S = Math.hypot(sh.x - hip.x, sh.y - hip.y);
  const rel = { x: (hands.x - hip.x) / S, y: (hands.y - hip.y) / S };
  const wd = Math.hypot(P(15).x - P(16).x, P(15).y - P(16).y) / S;
  const t = s.t / speed;
  let v = 0;
  if (prev) v = Math.hypot(rel.x - prev.rel.x, rel.y - prev.rel.y) / ((t - prev.t) / 1000);
  if (i % step === 0) console.log(t.toFixed(0).padStart(6), 'S', S.toFixed(3), 'hand', rel.x.toFixed(2).padStart(6), rel.y.toFixed(2).padStart(6), 'wrist', wd.toFixed(2), 'v', v.toFixed(2).padStart(6), 'vis', P(15).v.toFixed(2), P(16).v.toFixed(2), 'shW', (Math.abs(P(11).x - P(12).x) / S).toFixed(2));
  prev = { rel, t };
});
