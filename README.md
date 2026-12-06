# Golf-Schwung

Live-Auswertung des Golfschwungs im Handy-Browser: Die Kamera filmt, Pose-Tracking (MediaPipe) erkennt Körper und Arme, nach jedem Schwung stehen sofort Tempo, Schulter- und Hüftdrehung, Kopfbewegung und Führungsarm da, dazu eine Zeitlupe mit Skelett und der Vergleich der letzten Schwünge.

Adresse: https://remthl-dev.github.io/golf-schwung/

Alles läuft auf dem Gerät. Es wird nichts hochgeladen und kein Video gespeichert; nur die Messwerte der letzten Schwünge bleiben im Browser.

## Auf der Range

1. Seite in Safari öffnen, „Kamera starten", Kamerazugriff erlauben. Beim ersten Mal lädt die Erkennung rund 20 MB.
2. Handy hochkant aufstellen, 3 bis 4 Meter Abstand, ganzer Körper mit Schläger über dem Kopf im Bild. Am besten von vorn (Brust zur Kamera) oder von hinten entlang der Ziellinie.
3. Ruhig ansprechen, bis oben „Ansprechen erkannt – los" steht (etwa eine halbe Sekunde stillstehen), dann schwingen.
4. Nach dem Schwung läuft die Zeitlupe; beim nächsten Ansprechen schaltet das Bild von selbst zurück auf live.

Unter „Einstellungen": Kamera vorn/hinten, Links-/Rechtshänder, schnelle oder genauere Erkennung, Empfindlichkeit, Tempo-Ansage, Video statt Kamera, Messdaten des letzten Schwungs teilen (JSON, zum Nachstellen der Erkennung).

## Was die Zahlen bedeuten

- **Tempo**: Dauer Rückschwung zu Abschwung. Rückschwung = erstes Wegbewegen der Hände bis zum Beginn des Abschwungs, Abschwung = bis zum tiefsten Punkt der Hände (Treffmoment). Üblich sind etwa 3 : 1.
- **Schulter-/Hüftdrehung**: größte Drehung im Rückschwung gegenüber der Ansprechhaltung. Aus einer Kamera geschätzt, als Vergleich zwischen eigenen Schwüngen brauchbar, nicht als absoluter Winkel.
- **Kopfbewegung**: größte Auslenkung des Kopfes bis zum Treffmoment in cm (über die Rumpflänge umgerechnet).
- **Führungsarm**: Ellbogenwinkel des vorderen Arms am höchsten Punkt, 180° = gestreckt.

## Aufbau

- `index.html`, `app.js` – Oberfläche, Kamera, Zeitlupe, Verlauf.
- `tracker.js` – dünne Schicht um MediaPipe. `createTracker('pose')` heute; `createTracker('hand')` ist für Gestensteuerung/Smart-Mirror vorbereitet (Modell `hand_landmarker.task` nach `vendor/` legen).
- `analysis.js` – Schwungerkennung und Kennzahlen, ohne Browser lauffähig.
- `vendor/` – MediaPipe Tasks Vision 1.2.3 und die Pose-Modelle (lite, full), selbst gehostet.
- `test/` – `node --test test/` (synthetische Schwünge), `extract.py` + `replay.mjs` (echte Videos offline durch die Erkennung schicken), `serve.py` (lokaler Server). Testvideos liegen nicht im Repo.

Lokal: `python3 test/serve.py`, dann http://localhost:8791. Mit `?video=pfad.mp4&step=60` wird eine Datei Bild für Bild ausgewertet.

## Bekannte Grenzen

- Eingestellt an wenigen echten Videos (ein Hochkant-Clip mit vier Schwüngen von vorn und von hinten, einige YouTube-Ausschnitte) und an synthetischen Schwüngen. An der echten Handykamera noch nicht geprüft.
- Bei 30 Bildern pro Sekunde dauert der Abschwung nur acht bis zehn Bilder: das Tempo ist dann auf etwa ±0,3 genau.
- Der Schläger selbst wird nicht erkannt, alle Zeitpunkte kommen aus den Händen.
- Halbe Schwünge und Chips werden absichtlich nicht gezählt (Hände müssen deutlich über Hüfthöhe kommen).
