---
name: video-unleashed
description: Research, measure, create, review and benchmark videos from scripts or recordings with the C++20 Blend2D + Node 24 TypeScript Model Liberation Video Toolkit.
---

# video-unleashed

## Core (5 lines)
1. Choose the canvas and frame rate for the brief; use scaled previews to iterate.
2. Use relevant Good and Bad examples in `references/fewshots/catalog.json` when they help the current decision.
3. Measure reference motion and inspect a scout sheet when they inform the edit.
4. Choose shot timing in context; write C++20 Blend2D presets (`part.cpp`) when the idea calls for them.
5. Inspect frames, motion and audio; enforce the declared requirements and judge visual direction in context.

## Tools & Paths
- `vf doctor` · [.env.example](../.env.example) · [toolkit guide](../TOOLKIT.md)
- `vf research web|read|collect|yt-transcript|yt-clip|yt-frames` · `vf analyze cutsheet|stutter|motion`
- `vf scout cc-photo --many "query" --sheet scout.jpg` · `vf library search|stage`
- `vf tts script.txt --out job` · `vf transcribe voice.wav --out job` · `vf cutout diff|key|rembg|generate`
- `vf plan job/shots.tsv` · `vf sim job/project.json` · `vf twin job/project.json --out job/preview`
- `vf register-preset --name NAME --part part.cpp --trust-sha256 SHA` · [starter C++20 presets](../presets/cpp/index.json) · [plugin ABI](../cpp/include/vf_plugin.hpp)
- `vf render --project job/project.json --out job/out` · add `--presets-dir presets/cpp --trust-preset NAME=SHA` for reviewed code
- `vf frames --project job/project.json --frames 0,30,89 --out job/inspect` · add `--roi X,Y,W,H` or `--scale FACTOR`
- `vf inspect job/out/final.mp4 --out job/review-01 --levels` · `vf qa --video job/out/final.mp4 --project job/project.json --out job/out/qa`
- [Good/Bad cases](references/fewshots/catalog.json) · [case guide](references/fewshots/GUIDE.md) · [evals.json](evals/evals.json) · [grade_run.ts](scripts/grade_run.ts) · [benchmark.ts](scripts/benchmark.ts)
