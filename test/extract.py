"""Zieht aus Testvideos die Koerperpunkte (dasselbe Modell wie in der App) und legt sie als JSON ab.
Damit laesst sich die Schwungerkennung ohne Browser an echten Aufnahmen pruefen:
    .venv/bin/python test/extract.py test/clips/*.mp4
    node test/replay.mjs test/data/*.json
"""
import json
import sys
from pathlib import Path

import cv2
import mediapipe as mp
from mediapipe.tasks import python as mp_python
from mediapipe.tasks.python import vision

ROOT = Path(__file__).resolve().parent.parent


def extract(path: Path, variant: str = "lite") -> dict:
    opts = vision.PoseLandmarkerOptions(
        base_options=mp_python.BaseOptions(model_asset_path=str(ROOT / "vendor" / f"pose_landmarker_{variant}.task")),
        running_mode=vision.RunningMode.VIDEO,
        num_poses=1,
    )
    cap = cv2.VideoCapture(str(path))
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    w, h = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    samples = []
    with vision.PoseLandmarker.create_from_options(opts) as lmk:
        i = 0
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            t = i * 1000.0 / fps
            i += 1
            img = mp.Image(image_format=mp.ImageFormat.SRGB, data=cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
            res = lmk.detect_for_video(img, int(round(t)))
            if res.pose_landmarks:
                lm = [[round(p.x, 4), round(p.y, 4), round(p.z, 4), round(p.visibility, 3)] for p in res.pose_landmarks[0]]
                wl = [[round(p.x, 4), round(p.y, 4), round(p.z, 4)] for p in res.pose_world_landmarks[0]]
            else:
                lm, wl = None, None
            samples.append({"t": round(t, 1), "lm": lm, "wl": wl})
    cap.release()
    return {"name": path.stem, "fps": fps, "aspect": w / h, "width": w, "height": h, "samples": samples}


if __name__ == "__main__":
    out = ROOT / "test" / "data"
    out.mkdir(parents=True, exist_ok=True)
    for arg in sys.argv[1:]:
        p = Path(arg)
        d = extract(p)
        (out / f"{p.stem}.json").write_text(json.dumps(d))
        found = sum(1 for s in d["samples"] if s["lm"])
        print(f"{p.stem}: {len(d['samples'])} Bilder, {found} mit Person, {d['fps']:.1f} fps, {d['width']}x{d['height']}")
