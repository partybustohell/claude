# Alpine Traverse

A playable first-person stretch of high alpine ridge, built to read as a climber's
helmet camera. You start on the mountain, in control: a boot-deep trench in hard snow,
a rock buttress on the right, a short uphill step in shade, then a narrow crest that
leads to a black outcrop and a safe stopping place beyond it. About 22 m of route;
the 30 s reference pass covers the first 13 m.

- Engine: Three.js 0.180 on WebGL2, plain ES modules, bundled with Vite. No Unreal
  install and no GPU were available in the build environment, so this is the
  strongest real-time 3D stack that could be run and tested there.
- The route, the snow track, the climber, the axe, the sky and the sound are
  generated from code at start-up. The surrounding mountains are real terrain:
  open elevation data of a ridge crest in the Alaska Range (62.7719 N,
  151.7632 W), rotated and exaggerated 1.5x in height (`public/dem/`). Rock and snow surface detail comes
  from CC0 scanned materials (`public/tex/`). Sources are listed under Credits.
- The reference film is not part of the game or the repository.

## Run

```bash
npm install
```

```bash
npm run dev
```

Open the printed URL (default `http://localhost:5173`). For a production bundle:

```bash
npm run build
```

```bash
npm run preview
```

URL options: `?q=low|medium|high` (mesh density, shadow size, MSAA), `?scale=1`
(render scale; default is the device pixel ratio, capped at 2), `?mute`, `?perf`
(frame rate in the tab title; there is no HUD), `?replay=reference`.

## Controls

| Input | Action |
| --- | --- |
| W A S D | Deliberate steps, relative to the body. Releasing finishes the current weight transfer and settles the stance. |
| Mouse | Turns the head freely. The torso follows gradually once the neck passes about 70 degrees. Click once to lock the pointer. |
| Hold left mouse | Plant the axe in reachable snow on the right. The spike stays fixed in the world; release to withdraw. |
| R | Restart from the beginning. |
| P | Play the reference pass. Any live input takes over at once. |
| F9 | Start / stop recording your own input (downloads `recording.json`). |

Rules of the route:

- Each boot is placed by a surface contact test and locked through the weight
  transfer. The next foot prefers an existing print or the groove when one is within
  a small distance of where you are steering.
- With the axe planted, a step that would overextend the arm waits until you lift
  the axe.
- A poorly placed step on a steep lip can slide. Holding the axe arrests the slide if
  snow is within reach. A missed recovery fades out and restarts.
- Passing the outcrop completes the traverse; you stay free to look around.

## Reference replay and comparison captures

The reference pass is recorded input (movement, look, axe) fed through the same
player controller as live input. It is defined as keyframes in
`src/dev/referenceScript.js`; `npm run make-replay` writes the per-tick frames to
`public/replays/reference.json`, the same format F9 records.

In the game: press `P`, or open `/?replay=reference`.

Deterministic stills at the comparison times (0.5, 3.5, 10, 15, 18.5, 23.5, 26,
29.5 s), written to `captures/`:

```bash
npm run capture
```

Side by side with your own copy of the film (needs `ffmpeg`; the film is only read
by this tool):

```bash
npm run capture -- --film /path/to/reference.mp4
```

Every frame of a time range, tiled into a contact sheet, for inspecting planted
contacts:

```bash
npm run capture -- --sequence 10.2,11.4,30 --out captures/seq
```

The capture, performance and live tools drive headless Chromium through Playwright,
which is not a dependency of the game: `npm i -D playwright && npx playwright install chromium`.

## Tests

| Command | What it covers |
| --- | --- |
| `npm test` | 36 headless checks on the simulation: replay determinism and timing, stopping mid-route, looking sideways while walking, slip and axe arrest, fall and reset, restart, completing the traverse, axe reach limit, and that a planted foot never moves between ticks. |
| `node tools/livetest.mjs` | 8 checks in a real browser page: replay on load, live input taking over, mouse look, audio start, walking, restart, replay key, no page or WebGL errors. |
| `node tools/audio-test.mjs --quick` | Offline renders of the audio engine with level, spectrum and timing checks. |
| `node tools/audio-pass.mjs --ref <wav>` | The soundtrack of the 30 s reference pass, rendered offline from the simulation's own events and state (same seed, same schedule; samples equal to within about one 16-bit step), written as WAV with wind, breath and contact stems, and measured against a reference recording: band levels per second, exposed against sheltered wind, lulls, octave spectrum, transient counts, one sound per contact event, breathing period, peak, DC, clicks, stereo image, fade-in. `--seeds <n>` adds the spread over more seeds, since the game itself is unseeded. |
| `npm run perf` | Frame-time statistics of the reference pass in real time. |

## Measured performance

Hardware available for this build: 4 CPU cores, no GPU. Chromium rendered through
SwiftShader (software Vulkan). Numbers from `npm run perf`:

| Setting | Result |
| --- | --- |
| 1920x1080, `q=high`, software renderer | 0.2 fps (mean 4137 ms per frame, 95th percentile 4583 ms) |
| JavaScript time per frame for draw submission, 1080p | 1.5 ms mean, 2.0 ms 95th percentile |
| Simulation | 3600 ticks (30 s at 120 Hz) in about 70 ms, 0.02 ms per tick |
| Scene load per frame | 54 draw calls, 4.05 M triangles over all passes (shadow, far, near), 11 shader programs, 19 textures |
| Download | 21 MB, of which 17 MB is elevation and baked lighting data |
| Start-up | About 3 to 4 s to first frame in headless Chromium |

The 60 fps at 1080p target has not been measured: there was no GPU to measure it
on. The software-renderer figures say nothing about GPU speed. To measure on real
hardware, open `/?replay=reference&perf` and read the tab title, or run
`npm run perf -- --gpu --headed`. If it falls short, `?q=medium` or `?q=low` and
`?scale=1` are the first things to try.

## Not tested

- Frame rate on any GPU, and the 60 fps target.
- Sound by ear. The audio was only measured (levels, spectra, timing), never listened to.
- Mouse look under a real pointer lock. Headless Chromium reports synthetic mouse
  motion as cancelling pairs once the pointer is locked, so only the unlocked path
  and the controller's look input were exercised.
- Browsers other than Chromium; touch and gamepad input (not implemented).
- Play by a person. All gameplay checks were scripted.

## Most visible remaining differences from the film

1. The climber's hand and body. The glove is a blended form without finger detail,
   the hand sits about twice as far from the camera as in the film, and looking
   down shows one knee where the film shows both boots with crampons.
2. Snow close to the boots. The film's snow is carved into large rounded, partly
   translucent blue forms. Here the track is a slot with smaller, more regular
   lumps, and its floor stays in shadow where the film's is partly sunlit.
3. Mountain layout and rock detail. The terrain is a real place, so the peaks do
   not sit where the film's do: the view left at 3.5 s shows a sunlit face where
   the film shows a shaded glacier valley. The 10 m elevation data gives smooth
   crags; ledges and snow pockets on them are shader detail, not geometry.

## Layout

```
src/sim/      deterministic 120 Hz simulation (runs in Node): terrain, snow imprints,
              player controller, world, replay
src/render/   WebGL renderer: clipmap terrain, shadows, sky, climber rig, props, debris
src/audio/    procedural audio engine (Web Audio)
src/dev/      reference pass keyframes
tools/        tests, capture, performance, replay baking
tools/dem/    build_dem.py: downloads elevation tiles and writes public/dem/*_h.png
tools/bake-maps.mjs   bakes sun shadow, sky visibility and curvature into public/dem/*_m.png
```

To rebuild the terrain data (needs Python with numpy, pillow and scipy):

```bash
python3 tools/dem/build_dem.py --cache /tmp/dem-cache
```

```bash
node tools/bake-maps.mjs
```

Re-run the second command after any change to the terrain shape in `src/sim/terrain.js`.

## Credits

Libraries: three.js (MIT), Vite (MIT).

Elevation data: Terrain Tiles on AWS Open Data (Mapzen/Tilezen terrarium tiles),
which for this area combine these sources:

- ArcticDEM terrain data DEM(s) were created from DigitalGlobe, Inc., imagery
  and funded under National Science Foundation awards 1043681, 1559691, and
  1542736.
- United States 3DEP (formerly NED) and global GMTED2010 and SRTM terrain data
  courtesy of the U.S. Geological Survey.

Surface scans: `cliff_side`, `rock_face_04`, `snow_01`, `snow_02` from Poly Haven
(CC0).

Shader
snippets adapted from published sources: hash functions after Dave Hoskins (MIT),
ACES tone-curve fit by Krzysztof Narkowicz (public domain), derivative-damped fractal
noise after Inigo Quilez's articles.
