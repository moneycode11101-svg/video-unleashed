<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/logo-light.svg">
  <img alt="Video Unleashed logo" src="assets/logo-light.svg" width="148">
</picture>

# VIDEO UNLEASHED

### The AI-native video production engine.

**Better tools. Fewer instructions. Greater intelligence.**

Research · Direct · Render · Evaluate · Iterate

[![C++20](https://img.shields.io/badge/C%2B%2B-20-00599C?style=flat-square&logo=cplusplus)](cpp/)
[![Blend2D](https://img.shields.io/badge/Renderer-Blend2D-222222?style=flat-square)](https://blend2d.com/)
[![Node 24](https://img.shields.io/badge/Node.js-24-339933?style=flat-square&logo=nodedotjs)](ts/)
[![npm dependencies](https://img.shields.io/badge/npm%20dependencies-0-2ea44f?style=flat-square)](package.json)
[![MIT](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](LICENSE)

**English** · [한국어](README.ko.md)

[Quickstart](#quickstart) · [Blueprint](BLUEPRINT.md) · [Audit](MODEL_LIBERATION_AUDIT.md) · [Architecture](#architecture) · [Toolkit](TOOLKIT.md) · [Benchmarks](#benchmarks) · [Agent skill](skill/SKILL.md) · [Evaluation](#evaluate-the-harness)

</div>

<table>
<tr>
<td align="center" width="50%"><img src="skill/references/fewshots/good_boxless_subs.png" alt="Editorial hook with boxless captions" width="100%"/><br/><sub>Editorial hook · one focal point</sub></td>
<td align="center" width="50%"><img src="skill/references/fewshots/good_editorial_bars.png" alt="Editorial data comparison with bars and pictograms" width="100%"/><br/><sub>Data storytelling · visual comparison</sub></td>
</tr>
</table>

<div align="center">
<sub>Visual direction examples from the contextual Good/Bad reference library.</sub>
</div>

## Don't teach the model how to edit. Give it an engine.

Most of the work in agent-driven video production happens **before and after rendering**: finding the right footage, measuring a reference, matching motion to narration, inspecting a draft, spotting defects, and trying again.

**video-unleashed** is an open-source production toolkit designed around that loop. It gives a multimodal coding agent native video tools, a programmable VFX engine, contextual visual examples, and measurable feedback.

We call this approach **Model Liberation**: put capabilities into tools, taste into examples, and verification into the harness — rather than burying the model under hundreds of lines of instructions.

The core [agent skill](skill/SKILL.md) is just **five lines of guidance**.

The [implementation audit](MODEL_LIBERATION_AUDIT.md) checks that premise against current behavior: source-hash reuse, local preview invalidation, explicit QA requirements, faithful subtitle controls and compatible evaluation pairs. It separates measured tool improvements from the still-unmeasured creative-quality hypothesis.

| **3.13×** | **6.68×** | **250.3 fps** | **0 npm deps** |
| :---: | :---: | :---: | :---: |
| Faster end-to-end render | Faster motion fitting | Native render-only throughput | Native TypeScript control plane |

<sub>Performance measured against the project's legacy Python engine on Apple M1 Pro, 720p30. See the [full methodology](cpp/BENCHMARK.md).</sub>

## What makes it different?

| Capability | What the agent can do |
| --- | --- |
| **Reference-driven direction** | Inspect YouTube clips, measure cuts, stutter, trajectories and easing curves instead of guessing how an effect works. |
| **Programmable native VFX** | Write a new C++20 effect, compile it into a native plugin, verify it and reuse it. The six starter presets are a starting point, not a fixed menu. |
| **Fast iteration** | Simulate a timeline, generate low-resolution drafts and keyframe sheets, and reuse unchanged shots through the preview cache. |
| **Eyes and ears** | Inspect time-aligned audio and frame sheets; measure holds, shimmer, flashes and black intervals while separating technical failures from contextual review. |
| **Contextual visual taste** | Retrieve both good and bad visual examples with the corresponding narration, situation and design rationale. |
| **Measurable improvement** | Compare skill-on vs. skill-off runs using success rates, runtime, tokens, tool calls, shimmer and blind visual A/B review. |

## Architecture

~~~mermaid
flowchart TD
    A["Multimodal agent"] --> B["Research · scout · measure"]
    B --> C["Narration · visual direction · timeline"]
    C --> D["Plan · sim · twin"]
    D --> E["C++20 / Blend2D render"]
    E --> F["FFmpeg · MP4"]
    E --> K["Lossless frames · ROI"]
    F --> G["QA · frame sheets · audio review"]
    K --> G
    G -->|Revise and rerender| C
    H["Contextual Good / Bad examples"] --> C
    I["Native C++20 VFX plugins"] --> E
    G --> J["Eval · benchmark · blind A/B"]
~~~

The rendering path is browser-free. The control plane stays lightweight.

| Layer | Implementation | Responsibility |
| --- | --- | --- |
| Native core | [C++20 + Blend2D](cpp/) | SIMD/JIT rasterization, rendering, motion analysis, QA, cutouts, sheets and cached previews; FFmpeg hardware or software encoding |
| Control plane | [Node 24 TypeScript](ts/) | CLI, research, scouting, media staging, narration, planning, simulation and evaluation; no npm packages or TypeScript build step |
| Optional ML | [Python adapters](py_adapters/) | Optional faster-whisper speech recognition and rembg neural mattes; Python is not required for the native render/QA/analysis path |

The [blueprint](BLUEPRINT.md) defines three connected loops: create, observe/revise, and evaluate. Delivery geometry follows the brief; scaled previews keep iteration inexpensive. `vf sim` scores technical preflight findings and reports shot composition and declared SFX timing as neutral measurements. Shot duration, scene type and silence do not impose an aesthetic score.

## Native VFX — write the effect, not the workaround

A model can write a custom `part.cpp` when a scene calls for an effect that does not exist yet. The toolkit compiles it, checks the source hash, probes frames in independent forward/reverse runs and registers it for reuse.

| TV opener | Headline | Pictogram |
| :---: | :---: | :---: |
| ![TV opener](presets/cpp/tv_open/preview.jpg) | ![Headline](presets/cpp/headline_x/preview.jpg) | ![Pictogram](presets/cpp/picto/preview.jpg) |
| **Red label** | **Quote line** | **Brush title** |
| ![Red label](presets/cpp/red_label/preview.jpg) | ![Quote line](presets/cpp/quote_line/preview.jpg) | ![Brush title](presets/cpp/brush_title/preview.jpg) |

Measured on the six starter parts:

- **0.077–0.123 s** new compilation.
- **0.028–0.032 s** hot re-registration.
- **0.442–0.499 s** first registration in the reported cold-cache series, including verification and publication.

See the [plugin ABI](cpp/include/vf_plugin.hpp), [starter presets](presets/cpp/index.json) and [registration implementation](cpp/src/presets.cpp).

> Native plugins are executable code, not a sandbox. Review source before trusting its SHA-256 pin. The determinism probes sample frames; they do not prove behavior for every possible input.

## Benchmarks

**Same inputs. Same machine. Native C++20 vs. legacy Python.**

| Operation | Python | C++20 | Speedup | Peak RSS reduction |
| --- | ---: | ---: | ---: | ---: |
| Render (3 s, 720p30) | 1.875 s | **0.599 s** | **3.13×** | 61.4% |
| QA | 0.586 s | **0.154 s** | **3.81×** | 71.0% |
| Cutsheet analysis | 0.503 s | **0.120 s** | **4.18×** | 44.6% |
| Stutter analysis | 0.553 s | **0.133 s** | **4.17×** | 47.1% |
| Motion fitting | 1.392 s | **0.209 s** | **6.68×** | 39.8% |

~~~text
Motion fitting   ████████████████████  6.68×
Cutsheet         █████████████         4.18×
Stutter          ████████████          4.17×
QA               ███████████           3.81×
Render           █████████             3.13×
~~~

Apple M1 Pro / 16 GiB / macOS arm64 · six paired trials per operation (60 measured invocations) · median wall-clock time from process start to exit.

Render-only throughput increased from **76.1 to 250.3 fps**; end-to-end render peak RSS fell from 532.7 to 205.5 MiB.

[**Read the full benchmark, raw trials, acceptance tests and reproduction commands →**](cpp/BENCHMARK.md)

<sub>These are short synthetic workloads, not a long-video throughput forecast. The comparison is against this project's former Python core, not Remotion, HyperFrames or other external engines. Equivalent project inputs do not imply pixel-identical outputs between rasterizers.</sub>

## Quickstart

**Requirements:** Node.js 24+, C++20 compiler, CMake, FFmpeg/ffprobe with libx264, and clang++ for native plugin compilation. The local TTS demo uses macOS `say` or Linux `espeak-ng`/`espeak`.

No npm install. No mandatory API keys for the local workflow. CMake fetches native dependencies on the initial build.

~~~bash
git clone https://github.com/moneycode11101-svg/video-unleashed.git
cd video-unleashed
cmake -S cpp -B cpp/build -DCMAKE_BUILD_TYPE=Release
cmake --build cpp/build -j
./bin/vf doctor
~~~

### Give your agent the toolkit

Point a multimodal coding agent with local tool access at [`skill/SKILL.md`](skill/SKILL.md), along with a script or `voice.wav`. For example:

> Read skill/SKILL.md. Produce a narrated editorial explainer from my script. Scout relevant visual assets, measure reference motion where useful, preview the timeline, render the video, inspect the audio and frames, review QA findings and fix failed delivery requirements before delivery.

### Try a local end-to-end render

~~~bash
mkdir -p job
printf 'Watch the shapes move.\nFollow the colors.\n' > job/script.txt
./bin/vf tts job/script.txt --engine local --out job
ffmpeg -v error -f lavfi -i 'testsrc2=s=1280x720:r=30:d=6' -c:v libx264 job/motion.mp4
printf 'start\ttype\tsrc\tproject\n0\tvideo\tmotion.mp4\t{"bg_mode":"editorial"}\n' > job/shots.tsv

./bin/vf plan job
./bin/vf sim job/project.json
./bin/vf twin job/project.json --out job/preview --scale 0.333
./bin/vf twin job/project.json --out job/preview --scale 0.333 --keyframes job/preview.jpg
./bin/vf render --project job/project.json --out job/out --workers 2
./bin/vf qa --video job/out/final.mp4 --project job/project.json --out job/out/qa
./bin/vf inspect job/out/final.mp4 --out job/review-01 --levels
~~~

Inspect `job/preview/final.mp4`, `job/preview.jpg`, `job/out/final.mp4`, the QA output and `job/review-01/INDEX.md`. `twin --keyframes` produces a sheet at the requested scale; the separate call produces the preview movie. See [`.env.example`](.env.example) for optional providers.

### Inspect selected frames and regions

`vf frames` uses the render compositor to save lossless RGB PNGs before video encoding, with no audio mix. Transparency is flattened on black (`pixel_format: rgb24`, `alpha: flattened_on_black`).

~~~bash
./bin/vf frames --project job/project.json --frames 0,30,89 \
  --roi 100,120,640,360 --out job/inspect
~~~

Frame indices start at zero. Supply up to 4096 distinct comma-separated indices; results are sorted by frame. Omit `--roi` for full frames, or use `--scale` in `(0, 1]` for a smaller canvas. ROI coordinates refer to the scaled canvas. Presets use the same `--presets-dir` and `--trust-preset NAME=SHA256` options as `render`.

Open the PNG paths listed in `job/inspect/frames.json` (`vf-frames@1`); it records canvas dimensions, ROI, timestamps and `rgb_sha256` pixel hashes. Each export has its own `frames-<unique>` directory. The manifest is replaced atomically after the export succeeds, and earlier exports remain available. ROI extraction crops a fully composed frame; source videos may still decode intervening frames.

### Research and observation through the same CLI

```bash
./bin/vf research collect "topic and primary sources" --out job/research --read 2
./bin/vf inspect job/out/final.mp4 --from 3 --to 8 --out job/review-02 --levels
```

Research packets preserve search responses and explicitly requested page bodies with URLs and hashes. Inspection packets contain bounded frame sheets with actual decoded times, optional WAV audio and quantitative audio levels. The current model reads the evidence directly. See [the unified toolkit guide](TOOLKIT.md) for source selection, shared job paths, dependencies and compatibility with older scripts.

## The complete tool belt

| Stage | CLI / Tool | Evidence and outputs |
| --- | --- | --- |
| Research | `vf research web\|read\|collect\|yt-transcript\|yt-clip\|yt-frames` | Search excerpts, saved source bodies, timed captions, clips and frame sheets |
| Scout & stage | `vf scout`, `vf library` | Numbered contact sheets, attribution, SHA-256 staged assets |
| Measure reference | `vf analyze cutsheet\|stutter\|motion` | Shot boundaries, effective fps, motion trajectories and easing fits |
| Voice & timing | `vf tts`, `vf transcribe` | Narration WAV, word and line timestamps |
| Prepare assets | `vf cutout diff\|key\|rembg\|generate` | Transparent crops, chroma keys, optional neural mattes/image generation |
| Plan & preview | `vf plan`, `vf sim`, `vf twin` | Timed project JSON, warnings, cached drafts and keyframes |
| Create & render | `vf register-preset`, `vf render` | Verified native plugins, frame rendering and encoded MP4 |
| Inspect pixels | `vf frames` | Lossless RGB PNGs, ROI crops, timestamps and pixel hashes |
| Observe & verify | `vf inspect`, `vf qa` | Timestamped frames/audio, optional loudness measurements and technical defect reports |
| Check capabilities | `vf doctor` | Local requirements by operation; no service calls |
| Learn | [Few-shot catalog](skill/references/fewshots/catalog.json) | Good/Bad examples with context |
| Evaluate | [Runner](skill/scripts/runner.ts), [Grader](skill/scripts/grade_run.ts), [Benchmark](skill/scripts/benchmark.ts) | Timing, token usage, pass rate and blind A/B review |

## Visual taste is learned from context, not a wall of rules

A screenshot alone is ambiguous. The [few-shot catalog](skill/references/fewshots/catalog.json) links each image to its situation, intended lesson and limits. The [case guide](skill/references/fewshots/GUIDE.md) describes a focus contrast, a quantitative layout reference and a texture diagnostic, including when their lessons do not transfer. The stills are illustrative references; their numeric annotations are not benchmark results or temporal measurements.

| GOOD · one visual idea | BAD · competing panels |
| :---: | :---: |
| ![Good editorial hook](skill/references/fewshots/good_boxless_subs.png) | ![Bad cluttered dashboard](skill/references/fewshots/bad_saas_slop.png) |
| **LAYOUT REFERENCE · bars and pictograms** | **DIAGNOSTIC · labeled GOOD / BAD regions** |
| ![Illustrative bars and pictograms](skill/references/fewshots/good_editorial_bars.png) | ![Static texture diagnostic with distinct good and bad regions](skill/references/fewshots/bad_shimmer_boil.png) |

The agent retrieves examples relevant to the current beat, understands the trade-offs, and directs the scene. Technical QA complements — but does not replace — visual judgment.

## Evaluate the harness

Inspired by Anthropic's [skill-creator](https://github.com/anthropics/skills/tree/main/skills/skill-creator), the included harness makes skill iteration measurable.

- [**Evals**](skill/evals/evals.json): self-contained video tasks and checkable expectations.
- [**Runner**](skill/scripts/runner.ts): execution timing, token and tool-call capture (with `--timing-out`).
- [**Grader**](skill/scripts/grade_run.ts): per-expectation evidence in `grading.json`.
- [**Benchmark**](skill/scripts/benchmark.ts): aggregate results in `benchmark.json` and `benchmark.md`; randomized visual comparison sheets for separate review.

Once both skill-on and skill-off runs exist:

~~~bash
root=runs/iteration-1
for run in "$root"/eval-1/{with_skill,without_skill}/run-*; do
  node skill/scripts/grade_run.ts --run-dir "$run" --eval-id 1 || [ "$?" = 2 ] || exit 1
done

node skill/scripts/benchmark.ts aggregate "$root"
node skill/scripts/benchmark.ts blind "$root"/eval-1/{with_skill,without_skill}/run-1/out/final.mp4 --out "$root/blind"
~~~

The automatic grader measures technical requirements. Blind review is intended to judge visual direction separately. The repository includes the evaluation machinery, not a published external leaderboard or a measured model-quality uplift.

Default QA records holds, cadence, shimmer, flashes, black intervals and missing audio as contextual `review_findings`. Declare stricter requirements with `--fail-on`; nonempty project audio declarations also require audio. `PASS` covers technical and explicit requirements, with editorial review pending. QA binds the input video/project and primary cut sheet by hash, so the grader cannot accept an unrelated cached report or substituted sheet based on file dates.

Aggregation retains all descriptive run summaries, but computes differences only from compatible task/run pairs with matching recorded model, effort, target geometry, checks and effective QA policy. Each metric reports its paired count; incompatible or missing evidence is excluded explicitly. Identical prompts/assets/budgets and a creative benefit still require a controlled experiment. See [the toolkit](TOOLKIT.md#qa-findings-and-explicit-expectations) for the policy and compatibility details.

Grading records the expected geometry and its source: explicit overrides, a fixed eval target, or the declared project for a generic run. Native preset checks validate `part.cpp` and its registration receipt, including recorded probe and hash evidence, without executing the code. Sampled probes do not prove determinism for every input. Task-specific creative criteria remain pending until an actual review supplies evidence.

Blind comparison produces a bounded overview across each video's complete duration and an anonymous `review.json` with sampling metadata and an unfilled verdict. Give reviewers `review.json` and the two candidate folders; keep `blind_key.json` hidden until their judgment is recorded. The contact sheet complements the complete video and audio.

## Tests & optional integrations

~~~bash
ctest --test-dir cpp/build --output-on-failure
npm test
~~~

- Wikimedia Commons (photos), Openverse (sound effects) and Iconify (icons) can be used without API keys; verify asset licenses for your intended use.
- Optional Python adapters: `faster-whisper` for ASR and `rembg` for neural mattes.
- `vf doctor` checks local tooling by capability; [`.env.example`](.env.example) documents optional provider configuration.

---

<div align="center">

**Model Liberation**

Make the tools sharper. Make the feedback clearer. Give the model room to think.

[MIT License](LICENSE) · [Agent skill](skill/SKILL.md) · [Benchmark methodology](cpp/BENCHMARK.md)

</div>
