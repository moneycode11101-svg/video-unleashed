# video-unleashed · Model Liberation Video Toolkit

**Delete the instructions. Give the model tools.** We call it **Model Liberation**.

While everyone else polished 500-line prompt rules, we sharpened **native C++20 + zero-dependency TypeScript tools** — YouTube & web research, visual media scouting, reference motion measurement, voice/ASR, cutout prep, SIMD-accelerated Blend2D rendering with sub-second `.cpp` VFX hot-reload, automated 60 Hz shimmer QA, and multimodal eyes — then paired them with contextual **Good & Bad RAG-FewShots**. That won **#1 by a wide margin** across internal benchmarks.

Modern harness engineering has **one job**: measure on benchmarks, then sharpen tools and few-shots. Keep instructions to 5–10 lines at most (ideally none). [Our core has five.](skill/SKILL.md)

---

## Architecture — Zero Bloat

- **Native C++20 Core (`cpp/build/vf-core`)**: [Blend2D](https://blend2d.com/) SIMD JIT 2D engine + FFmpeg hardware pipe + 100 ms `clang++ -O2 -shared` `.cpp` → `.dylib`/`.so` VFX hot-reload. Handles **every pixel-heavy path**: `render`, `register-preset`, `qa`, `analyze`, `cutout diff|key`, `twin`, and `sheet`.
- **Zero-Dependency Node 24 TypeScript Control Plane (`ts/` + `skill/scripts/*.ts`)**: Runs directly on Node 24 native TypeScript — **0 npm dependencies**, no build step, native `fetch` and `node:test`. Handles CLI routing, YouTube/web research, media scouting, planning, 2D simulation, library staging, and the benchmark harness.
- **Minimal Python Adapters (`py_adapters/`, 67 lines total)**: Used **only** when calling optional Python-exclusive ML libraries (`faster-whisper` ASR and `rembg` neural mattes). Zero Python anywhere in rendering, QA, analysis, scouting, research, planning, or benchmarking.

---

## Measured Speedup — C++20 vs Legacy Python Core

Six paired trials per command (60 runs total, Apple Silicon, 1280×720 @ 30 fps; full details in [`cpp/BENCHMARK.md`](cpp/BENCHMARK.md)):

| Command | Legacy Python (mean) | **Native C++20 `vf-core` (mean)** | Speedup | Peak RAM |
| :--- | ---: | ---: | :---: | :---: |
| `render` (3 s, 720p30) | 1.98 s · 532 MiB | **0.60 s · 206 MiB** | **3.3× faster** | **2.6× less** |
| `qa` (shimmer + defects + sheet) | 0.62 s · 142 MiB | **0.17 s · 41 MiB** | **3.6× faster** | **3.5× less** |
| `analyze cutsheet` | 0.50 s · 103 MiB | **0.13 s · 57 MiB** | **3.9× faster** | **1.8× less** |
| `analyze stutter` | 0.56 s · 113 MiB | **0.13 s · 59 MiB** | **4.3× faster** | **1.9× less** |
| `analyze motion --fit` | 1.38 s · 128 MiB | **0.22 s · 78 MiB** | **6.3× faster** | **1.6× less** |
| `register-preset` (`.cpp` → `.dylib`) | — | **0.08–0.12 s compile · 0.03 s hot** | Native ABI | Zero Python |

---

## The Full Video Tool Belt

| Stage | Command | Engine | What to inspect |
| :--- | :--- | :---: | :--- |
| YouTube & web research | `vf research` (`web`, `yt-transcript`, `yt-clip`, `yt-frames`) | TS | Search results, timed captions, exact clip slices, frame sheets (zero SNS/cookies) |
| Visual media scouting | `vf scout`, `vf library` | TS + C++20 | Numbered thumbnails, attribution, SHA-256 staged files |
| Reference motion | `vf analyze` (`cutsheet`, `stutter`, `motion --fit`) | **C++20** | Shot boundaries, effective fps, trajectories, power/exp easing fits |
| Narration & ASR | `vf tts`, `vf transcribe` | TS (+ opt. Whisper) | `voice.wav`, `words.json`, `lines.json` |
| Transparent assets | `vf cutout` (`diff`, `key`, `rembg`, `generate`) | **C++20** (+ opt. ML) | Diff crops, border/chroma keys, neural mattes, image-gen hook |
| Planning & previews | `vf plan`, `vf sim`, `vf twin` | TS + **C++20** | Timed `project.json`, warnings, cached low-res drafts & keyframes |
| Native C++20 rendering | `vf register-preset`, `vf render` | **C++20 Blend2D** | Verified `.cpp` plugins, deterministic previews, FFmpeg HW/x264 MP4 |
| QA & multimodal eyes | `vf qa`, [`eye.ts`](skill/scripts/eye.ts) | **C++20** + TS | 60 Hz shimmer/defect report, `cutsheet.jpg`, synced audio+frame review |
| RAG-FewShots | [`catalog.json`](skill/references/fewshots/catalog.json) | Context + PNG | Good/Bad frames paired with spoken line, situation, and rationale |
| Eval & benchmark loop | [`runner.ts`](skill/scripts/runner.ts), [`grade_run.ts`](skill/scripts/grade_run.ts), [`benchmark.ts`](skill/scripts/benchmark.ts) | TS | Pass rate, runtime, tokens, shimmer, and blind A/B comparisons |

---

## Quickstart

Requires **Node 24+**, **C++20 compiler + CMake**, and **FFmpeg** (`ffprobe`, `libx264`). Zero npm install, zero external fonts, zero mandatory API keys.

```bash
git clone https://github.com/moneycode11101-svg/video-unleashed.git
cd video-unleashed
cmake -S cpp -B cpp/build -DCMAKE_BUILD_TYPE=Release && cmake --build cpp/build -j
node skill/scripts/doctor.ts
```

Run an offline end-to-end video render + QA check:

```bash
mkdir -p job
printf 'Watch the shapes move.\nFollow the colors.\n' > job/script.txt
./bin/vf tts job/script.txt --engine local --out job
ffmpeg -v error -f lavfi -i 'testsrc2=s=1280x720:r=30:d=6' -c:v libx264 job/motion.mp4
printf 'start\ttype\tsrc\tproject\n0\tvideo\tmotion.mp4\t{"bg_mode":"editorial"}\n' > job/shots.tsv
./bin/vf plan job
./bin/vf sim job/project.json
./bin/vf twin job/project.json --out job/preview --keyframes job/preview.jpg
./bin/vf render --project job/project.json --out job/out --workers 2
./bin/vf qa --video job/out/final.mp4 --project job/project.json --out job/out/qa
```

Point any multimodal agent at [`skill/SKILL.md`](skill/SKILL.md) with a script or `voice.wav`.

---

## Contextual RAG-FewShots

Never hand a model a naked screenshot. Retrieve by tag and situation from [`catalog.json`](skill/references/fewshots/catalog.json) so the image always arrives with its spoken line and rationale:

| Good · One focal point | Good · A ratio at a glance |
| :---: | :---: |
| ![Boxless captions leave space for the hook](skill/references/fewshots/good_boxless_subs.png) | ![Flat bars and ten figures show the comparison](skill/references/fewshots/good_editorial_bars.png) |
| **Bad · Competing panels** | **Bad · Unstable grain** |
| ![Glowing cards compete with narration](skill/references/fewshots/bad_saas_slop.png) | ![Per-frame noise makes the background shimmer](skill/references/fewshots/bad_shimmer_boil.png) |

---

## Eval & Benchmark Loop (Claude `skill-creator` style)

Inspired by [Anthropic’s Claude Code `skill-creator`](https://github.com/anthropics/skills/tree/main/skills/skill-creator). Measure `pass_rate`, latency, tokens, and shimmer — and use blind A/B sheets for visual taste.

```bash
root=runs/iteration-1
for run in "$root"/eval-1/{with_skill,without_skill}/run-*; do
  node skill/scripts/grade_run.ts --run-dir "$run" --eval-id 1 || [ "$?" = 2 ] || exit 1
done
node skill/scripts/benchmark.ts aggregate "$root"
node skill/scripts/benchmark.ts blind "$root"/eval-1/{with_skill,without_skill}/run-1/out/final.mp4 --out "$root/blind"
```

- [`evals.json`](skill/evals/evals.json) defines self-contained prompts and expectations.
- [`runner.ts`](skill/scripts/runner.ts) supports `--timing-out "$run/timing.json"` to capture elapsed time, tokens, and tool calls.
- [`grade_run.ts`](skill/scripts/grade_run.ts) writes per-expectation evidence to `grading.json`; [`benchmark.ts`](skill/scripts/benchmark.ts) writes `benchmark.json`, `benchmark.md`, and shuffled `candidate_A/` vs `candidate_B/` blind review sheets.

<details>
<summary>Optional extras · C++20 presets, media providers, ML adapters, and tests</summary>

- **6 native C++20 starter presets** ([`presets/cpp/index.json`](presets/cpp/index.json)): `tv_open`, `red_label`, `picto`, `headline_x`, `quote_line`, `brush_title`. Custom VFX parts implement `vf_render_frame(BLContext*, const VfFrameCtx*, const char*)` ([`vf_plugin.hpp`](cpp/include/vf_plugin.hpp)) and hot-compile via `vf register-preset`.
- **Media scouting**: Wikimedia Commons (`cc-photo`), Openverse (`sfx-free`), and Iconify (`icon`) work with **no keys**. Export optional keys/paths from [`.env.example`](.env.example).
- **Optional ML adapters (`py_adapters/`)**: Only required if you run `vf transcribe` with `faster-whisper` or `vf cutout rembg` with `rembg`.
- **Run all tests**:
  ```bash
  ctest --test-dir cpp/build --output-on-failure
  npm test
  ```

</details>

---

[MIT License](LICENSE)
