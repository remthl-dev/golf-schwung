// Tracker-Schicht: kapselt MediaPipe, damit die App nur "Bild rein, Punkte raus" sieht.
// Bewusst allgemein gehalten: createTracker('pose') heute, createTracker('hand') spaeter
// (Smart-Mirror, Gestensteuerung) mit derselben Schnittstelle detect(video, ts).
import { FilesetResolver, PoseLandmarker, HandLandmarker } from './vendor/vision_bundle.mjs';

const BASE = new URL('./vendor/', import.meta.url).href;
let filesetPromise = null;

function fileset() {
  if (!filesetPromise) filesetPromise = FilesetResolver.forVisionTasks(BASE + 'wasm');
  return filesetPromise;
}

const KINDS = {
  pose: {
    cls: PoseLandmarker,
    model: (variant) => BASE + `pose_landmarker_${variant === 'full' ? 'full' : 'lite'}.task`,
    options: { numPoses: 1, minPoseDetectionConfidence: 0.5, minPosePresenceConfidence: 0.5, minTrackingConfidence: 0.5 },
    pick: (r) => (r.landmarks && r.landmarks.length
      ? { lm: r.landmarks[0], wl: r.worldLandmarks && r.worldLandmarks[0] ? r.worldLandmarks[0] : null }
      : null),
  },
  // Vorbereitet, Modell liegt noch nicht im Ordner (hand_landmarker.task nach vendor/ legen).
  hand: {
    cls: HandLandmarker,
    model: () => BASE + 'hand_landmarker.task',
    options: { numHands: 2 },
    pick: (r) => (r.landmarks && r.landmarks.length ? { hands: r.landmarks, handedness: r.handedness } : null),
  },
};

export async function createTracker(kind = 'pose', { variant = 'lite', forceCpu = false } = {}) {
  const k = KINDS[kind];
  if (!k) throw new Error('Unbekannter Tracker: ' + kind);
  const fs = await fileset();
  let task = null;
  let delegate = 'GPU';
  const make = (d) => k.cls.createFromOptions(fs, {
    baseOptions: { modelAssetPath: k.model(variant), delegate: d },
    runningMode: 'VIDEO',
    ...k.options,
  });
  try {
    if (forceCpu) throw new Error('CPU verlangt');
    task = await make('GPU');
  } catch (err) {
    console.warn('GPU nicht verfuegbar, nehme CPU', err);
    delegate = 'CPU';
    task = await make('CPU');
  }
  let lastTs = 0;
  return {
    kind,
    variant,
    delegate,
    // ts in Millisekunden; MediaPipe verlangt streng steigende Zeitstempel.
    detect(source, ts) {
      const t = Math.max(lastTs + 1, Math.round(ts));
      lastTs = t;
      return k.pick(task.detectForVideo(source, t));
    },
    close() {
      try { task.close(); } catch (_) { /* egal */ }
    },
  };
}
