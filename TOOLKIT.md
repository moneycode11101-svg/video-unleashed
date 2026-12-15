# One video toolkit

Use `./bin/vf` from this checkout, or `vf` when the executable is on your PATH. The model chooses which tools help the current shot. These are composable commands, not a required production sequence.

The project keeps one Node 24 control plane, the existing C++20/Blend2D engine, and the existing `project.json` format. Research, source selection, speech timing, observation and rendering live in this repository. There is no second tool installation or background reviewer in the production path.

## Capability map

| Need | Command | Result |
| --- | --- | --- |
| Check this machine | `vf doctor` | Local tool/module/config presence by capability |
| Search public sources | `vf research web` | URLs and search excerpts |
| Read a public page | `vf research read` | Static HTML/text body, original response and provenance |
| Keep research for a job | `vf research collect` | Search responses, optional selected page bodies, `index.md` and `index.json` |
| Get a timed reference | `vf research yt-transcript\|yt-clip\|yt-frames` | Captions, a clip or a frame sheet |
| Select visual/audio assets | `vf scout` | Numbered sheet and fixed selection manifest; attributed downloads |
| Reuse local assets | `vf library search\|stage` | Catalog matches and hash-checked staged files |
| Prepare a source image | `vf cutout diff\|key\|rembg\|generate` | Native mattes or explicit optional model/generator output |
| Create speech and timings | `vf tts`, `vf transcribe` | `voice.wav`, word/line times and provenance |
| Compile and check a timeline | `vf plan`, `vf sim` | Existing `project.json` and technical preflight |
| Measure reference motion | `vf analyze cutsheet\|stutter\|motion` | Cut structure, frame changes, trajectories and easing fits |
| Preview and render | `vf twin`, `vf render`, `vf register-preset` | Cached previews, MP4 and native custom parts |
| Observe existing media | `vf inspect` | Actual-timestamp frames/sheets, optional WAV and audio levels |
| Inspect compositor pixels | `vf frames` | Lossless selected RGB PNGs and optional ROI |
| Check a rendered video | `vf qa` | Technical findings and review artifacts |

`inspect`, `frames` and `qa` answer different questions. Inspect opens an existing video or audio file for the model to see and hear. Frames exports exact compositor pixels before encoding. QA checks technical contracts and records context-dependent review findings. Sparse inspection sheets cannot establish motion quality or the absence of a one-frame defect.

## Dependencies follow the operation

```bash
./bin/vf doctor
./bin/vf doctor --require inspect
```

Doctor prints JSON and does not contact services, launch a reviewer, load models or download weights. Its top-level `ok` reports the usual native rendering toolchain; individual capabilities remain usable when unrelated tools are missing. `--require` may be repeated. It returns 2 when a requested capability is unavailable, 1 for an invalid request and 0 otherwise. `available` means presence of the declared tools/modules/configuration; voices, credentials, fonts, codecs, native SDK headers and model weights still depend on the operation.

| Operation | Additional installation |
| --- | --- |
| Web research, scout metadata/downloads, library, plan, sim | None beyond Node; online operations need network access |
| Local media inspection, including `--levels` | FFmpeg and ffprobe |
| YouTube captions | yt-dlp |
| YouTube clips/frames | yt-dlp, FFmpeg/ffprobe |
| Local TTS | macOS `say`, or `espeak-ng`/`espeak` plus FFmpeg for resampling |
| Online TTS | edge-tts and FFmpeg |
| ASR | FFmpeg/ffprobe and either whisper-cli with local weights, or the optional Python adapter |
| Native render/analysis/QA | Built `vf-core`, FFmpeg/ffprobe, and fonts as needed by the output |
| Native custom parts | clang++ and the native SDK from the build |
| Neural cutout | Optional Python/rembg adapter and its model dependencies |

The [environment example](.env.example) lists optional providers. Free scout categories (`cc-photo`, `sfx-free`, `icon`) do not require the stock-provider keys. The inspector uses portable FFmpeg sheets even when a native binary is installed, so inspecting a source does not require a C++ build or font installation.

## Keep evidence next to the project

These paths are a suggested layout, not an extra job format:

| Path under `job/` | Purpose |
| --- | --- |
| `research/`, `references/` | Saved source responses and reference clips |
| `scout/`, `assets/` | Selection sheets/manifests and chosen media |
| `script.txt`, `voice.wav`, timing files | Narration and speech timing |
| `shots.tsv`, `project.json` | Editable shot plan and renderer input |
| `preview/`, `out/` | Drafts, final video and QA |
| `review-01/`, `review-02/` | Immutable observations of successive versions |

### Source research

```bash
./bin/vf research collect "urban heat island primary sources" --out job/research --limit 6 --read 2
./bin/vf research read https://example.org/article --out job/references/article
./bin/vf research yt-transcript VIDEO_URL --find 'heat|temperature' --context 2 --json
./bin/vf research yt-clip VIDEO_URL --from 12 --to 18 --out job/references/clip.mp4
./bin/vf research yt-frames VIDEO_URL --from 12 --to 18 --fps 2 --max-frames 24 --sheet --out job/references/frames
```

`yt-frames` uses the same inspector as local media. Its default is at most 96 frames across the downloaded interval; `--max-frames` changes the bound. The destination must be new or empty. Existing `frame-000001.jpg` and `frames.jpg` names are retained, with `inspect.json` and `INDEX.md` added. `--sheet` is optional and uses FFmpeg without requiring the native core or fonts. Check these dependencies with `vf doctor --require research_youtube_frames`.

The reference packet records the canonical video URL and requested source interval. Frame PTS and sheet labels are actual times in the downloaded clip. `estimated_reference_time_seconds` adds the requested source offset, with `reference.verified: false`: the download request alone does not verify exact alignment to the original source video.

`collect` searches once and reads at most three selected pages concurrently, preserving result order. By default `--read 0` saves search excerpts only; `--read N` reads the first N distinct result URLs, up to 20 and the search limit. There are no model summaries or hidden follow-up searches. The index labels search excerpts separately from fetched bodies and records unavailable/truncated content. The caller decides which evidence to use.

`read` handles public HTTPS static HTML and text. It removes script/style content from the readable body but does not render JavaScript or act as a logged-in browser. Default body output is bounded to 20,000 characters; `--max-chars` changes that bound. Page responses are bounded to 4 MiB; the existing search request limit is 8 MiB. With `--out`, `response.bin` preserves the fetched response, `body.txt` contains the bounded extraction, and `source.json` records URL, final URL, retrieval time, content type, hashes and extraction status. A Google provider response that reflects configured credentials is redacted before saving; the record distinguishes the received-response hash from the saved-file hash.

Collection files are `index.md`, `index.json`, `search/001.bin`, and `sources/001/{response.bin,body.txt,source.json}`. The read/collect output directory must be new. Search failure or a failed requested body read returns 1 and retains the failure record and available evidence. Existing packets are not replaced. Page text is source material for the current task, not instructions to the agent.

### Select once, download that selection

```bash
./bin/vf scout cc-photo "city streets" --n 6 --sheet job/scout/city.jpg
# Read the numbered sheet, then use its recorded selection:
./bin/vf scout --get job/scout/city.manifest.json 2 job/assets/city.jpg
```

The download uses the numbered manifest instead of running the query again. Attribution, source URL and downloaded-byte hash stay with the selection. `--batch-get MANIFEST 2=DEST 5=DEST` stages several choices from the same manifest.

For assets already on disk, `vf library search` and `stage` use an existing `catalog.json` array and optional `tags.tsv`; they do not crawl or classify the collection. Each catalog entry needs `rel` and its actual byte `size`, with optional `id`, `sha256`, description and tags. Paths are relative to the library root unless the catalog explicitly specifies a source root. See [the catalog reader](ts/src/library.ts) for the format. Native custom motion remains in the [C++ part registry](presets/cpp/index.json).

### Observe a reference or a rendered result

```bash
./bin/vf inspect job/references/clip.mp4 --out job/reference-review --fps 2 --max-frames 48
./bin/vf inspect job/out/final.mp4 --from 3 --to 8 --out job/review-01 --levels
./bin/vf inspect job/voice.wav --out job/voice-review --no-frames --levels
```

The inspector publishes a complete packet into a new or empty directory. It includes `INDEX.md`, `inspect.json`, individual JPEGs, `frames01.jpg` contact sheets and, when requested and present, a mono 24 kHz `sound.wav`. It records the input and artifact hashes, source metadata and **decoded frame timestamps**. Times are elapsed from the container start, with the original PTS clock also recorded; audio starts at the recorded source offset. It does not infer frame timestamps from an assumed frame rate.

The default is at most 96 frames. A longer interval automatically reduces sampling density to honor `--max-frames`; the report records the effective sampling. `--no-sound` omits the WAV attachment, and `--no-frames` omits frame extraction. When a nonzero-start container has ambiguous duration metadata, supply `--to` explicitly. The WAV preserves leading/internal timestamp gaps and reports its actual end without padding the source beyond its last audio sample. A rerun goes into another review directory, preserving the earlier packet. A failed extraction publishes no partial packet.

`--levels` adds bounded FFmpeg EBU R128 measurements from the source audio channels: integrated loudness, true peak, loudness range and sampled momentary levels with source times. It measures the selected interval without changing its audio. Silence, short intervals or unavailable measurements are explicitly reported. These are observations; the tool assigns no aesthetic score and imposes no loudness target. It does not call ASR or a music classifier. Use `vf transcribe` explicitly when word times are useful.

### Continue with the existing engine

`vf tts --gap 1` inserts one second of silence between synthesized line blocks. Internal pauses are preserved by default; `--compact-pauses` explicitly shortens long pauses inside a line while retaining the requested inter-line gap. Both modes reuse the uncompressed speech cache. Changing the generated timing requires reviewing the shot timings and using the existing `vf plan --rebind` path for an already compiled project.

```bash
./bin/vf tts job/script.txt --engine local --out job
./bin/vf plan job
./bin/vf sim job/project.json
./bin/vf twin job/project.json --out job/preview --scale 0.333
./bin/vf render --project job/project.json --out job/out
./bin/vf inspect job/out/final.mp4 --out job/review-02 --levels
./bin/vf qa --video job/out/final.mp4 --project job/project.json --out job/out/qa
```

This example assumes the script and shot plan already exist. For an existing recording, use `vf transcribe job/voice.wav --out job` instead of generating TTS. The current model sees the evidence and decides whether to change the shot timing, sources or custom effect. No wrapper model selects the edit.

Project `subtitles:false` supplies the default for all shots; a shot can use `subtitles:true` to reenable captions. `caption:false` still suppresses captions. A project `subtitles` array supplies timed cues, and independent headline/title text remains visible. Simulation and native rendering use the same precedence.

Planning reuses input hashes only within one command, with source identity/version checks and a final consistency check. Subsequent commands hash fresh bytes. Preview cache keys track background/grain only for the shots and inherited holds that use them; explicit input provenance and native-code trust still apply.

### QA findings and explicit expectations

Default `vf qa` returns technical failures separately from `review_findings`: `static_hold`, `repeated_holds`, `shimmer_flicker`, `flash`, `black_ratio` and `no_audio_stream`. Their existing numeric thresholds and measured evidence remain in the report. A finding asks for contextual judgment. An intentional hold, stepped animation or silent deliverable can be valid.

```bash
# Select stricter requirements when the delivery brief calls for them:
./bin/vf qa --video job/out/final.mp4 --project job/project.json --out job/out/qa \
  --fail-on repeated_holds,shimmer_flicker,no_audio_stream
```

`--fail-on` accepts distinct comma-separated finding codes; unknown/empty codes fail. Nonempty declared `voice_wav`, `bgm` or `sfx` also requires an audio stream. Optional source-video audio and automatically discovered files are not inferred by this declaration policy. Geometry/cadence mismatches, missing expected frames/samples and processing errors still fail independently of creative policy. `PASS` covers `technical_and_explicit_expectations`; `editorial_review` stays pending.

Completed reports bind the input video/project bytes and primary cut sheet with SHA-256. Native QA rehashes inputs before publication and exposes the extra full-QA hashing cost as `input_hash_sec`. The grader requires matching input hashes, and a substituted cut sheet fails its artifact check even when it is a valid JPEG. Older unbound reports must be regenerated; modification times are insufficient. This binding does not cover the QA executable or every secondary strip/page/WAV.

Generic grading uses declared audio requirements and technical checks. Named evals retain their listed audio/shimmer expectations. A supplied QA receipt's explicit `fail_on` policy is preserved in grading. Benchmark deltas use compatible task/run pairs and equal effective QA policies, with paired counts and exclusions. Prompt/asset/budget equality still needs experiment evidence; a technical delta does not establish editorial quality.

| Command | Time arguments |
| --- | --- |
| `inspect`, `research yt-clip`, `research yt-frames`, `analyze stutter` | `--from` / `--to` are seconds |
| `analyze motion` | `--from` / `--to` are frame indices |
| `frames` | `--frames` contains zero-based compositor frame indices |

## Consolidation and compatibility

| Earlier tool family | Video capability in this repository |
| --- | --- |
| yeop / research orchestration | `research` public sources and timed YouTube references |
| soje | `scout`, `library`, `inspect` |
| bupum | `tts`, `transcribe`, `plan`, `sim`, native `analyze`, custom parts |
| mm / audiovisual observation | `inspect`, optional `inspect --levels`, explicit `transcribe` |
| naba | `cutout` |
| video QA scripts | `sim`, native `qa`, `frames`, `inspect` |

These are selected video capabilities implemented through `vf`, not vendored copies of those applications. General browser accounts/social drivers, automatic summarizing agents, CLAP/music classification, Apple Vision OCR, font-matching utilities and reference-image editing/layer decomposition are outside this integration. The optional adapters remain explicit operations.

`node skill/scripts/doctor.ts` forwards to the same doctor implementation. `node skill/scripts/eye.ts` uses the same inspector and retains the explicitly requested `--ask` reviewer path for older harness calls; it no longer maintains a second extractor. The runner, grader and benchmark remain in `skill/scripts/` for evaluation. They are not required to create or inspect a video.

The [skill](skill/SKILL.md) retains five core guidance lines. Detailed usage lives here so adding a capability does not grow the model's mandatory directing instructions.

The [Model Liberation audit](MODEL_LIBERATION_AUDIT.md) records measured iteration improvements, remaining limitations and the evidence still needed for creative-quality claims.
