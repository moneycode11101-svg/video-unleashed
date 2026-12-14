---
name: video-unleashed
description: Research, measure, create, review and benchmark videos from scripts or recordings with the C++20 Blend2D + Node 24 TypeScript Model Liberation Video Toolkit.
---

# video-unleashed

## Core (5 lines)
1. Start at **1280×720 and 30 fps**.
2. Match the spoken line to Good and Bad examples in `references/fewshots/catalog.json`.
3. Measure reference motion and inspect a scout sheet before choosing media.
4. Time each shot to speech and write C++20 Blend2D presets (`part.cpp`) when the idea calls for them.
5. Review `vf qa`, `cutsheet.jpg` and audio together, then fix and rerender.

## Tools & Paths
- `node skill/scripts/doctor.ts` · [.env.example](../.env.example)
- `vf research web|yt-transcript|yt-clip|yt-frames` · `vf analyze cutsheet|stutter|motion`
- `vf scout cc-photo --many "query" --sheet scout.jpg` · `vf library search|stage`
- `vf tts script.txt --out job` · `vf transcribe voice.wav --out job` · `vf cutout diff|key|rembg|generate`
- `vf plan job/shots.tsv` · `vf sim job/project.json` · `vf twin job/project.json --out job/preview`
- `vf register-preset --name NAME --part part.cpp --trust-sha256 SHA` · [starter C++20 presets](../presets/cpp/index.json) · [plugin ABI](../cpp/include/vf_plugin.hpp)
- `vf render --project job/project.json --out job/out` · add `--presets-dir presets/cpp --trust-preset NAME=SHA` for reviewed code
- `vf qa --video job/out/final.mp4 --project job/project.json --out job/out/qa` · [eye.ts](scripts/eye.ts) · [runner.ts](scripts/runner.ts)
- [Good/Bad examples](references/fewshots/catalog.json) · [evals.json](evals/evals.json) · [grade_run.ts](scripts/grade_run.ts) · [benchmark.ts](scripts/benchmark.ts)
