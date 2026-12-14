# BGM duration scaling (741431a)

This is a new experiment, not an update of the observed 3 s results in
`../BENCHMARK.md`. The historical reference `9304875` and `741431a` have
other visual/audio changes, so compare the same `741431a` implementation
with and without the optional chunked PCM patch, not two unrelated revisions.
No measurements are claimed by this document.

## Matrix and scope

All cases use 48 kHz stereo f32le output, 1280x720, 30 fps, and a
sample-index-defined stereo PCM16 WAV with 0.125 s source trim.

| Length (s) | Output stereo frames | `music` MiB | `env` MiB | Sum MiB |
|---:|---:|---:|---:|---:|
| 3 | 144000 | 1.099 | 0.549 | 1.648 |
| 60 | 2880000 | 21.973 | 10.986 | 32.959 |
| 300 | 14400000 | 109.863 | 54.932 | 164.795 |
| 737 | 35376000 | 269.897 | 134.949 | 404.846 |

These are logical array sizes, not measured RSS. `samples` may add another
269.897 MiB at 737 s, plus vector capacity/reallocation, fade tables,
allocator overhead, other renderer state and FFmpeg descendants.

* `short-loop`: 2.375 s decoded source, 1 s equal-power overlap
  (`loop_crossfade=30`, units are 30 fps frames), repeated to target length.
* `long-source`: source after trim is exactly the target duration. This
  exercises the large decoded source allocation even without a loop seam.
* Repeated shots exercise `tag=pause`, `beat=twist`, `duck=true`, explicit
  `duck_db`, overlapping ramps and clamped low gain. Main cases use nondefault
  60/120 ms ramps to cross a 65536-frame chunk boundary; edges also check
  no loop (zero pad), zero/one-frame/capped overlap, exact EOF, one frame past
  EOF (retroactive seam), a nonzero track start/clipped ramps, zero gain and
  single-frame outro. Fixtures are synthetic, not perceptual listening tests.

The default `pcm` stage runs the actual `write_music_pcm` via a test-only
`benchmark-bgm` command (BUILD_TESTING=ON), using the real project/track parser.
The optional `--mux` stage uses `mux_video` with a cached silent H.264 video;
encoding that input is excluded. It includes PCM preparation, FFmpeg mix,
loudnorm, limiter, AAC encoding and MP4 output. Optional `--render` also invokes
the production render command with libx264 and two workers. Use `--fonts DIR`
if the normal renderer cannot resolve system fonts. The visual workload is
intentionally simple; it is not representative of complex editorial projects.

## Run from the repository root

```sh
# Apply the benchmark patch on 741431a, then build in Release.
cmake -S cpp -B cpp/build-bgm -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTING=ON
cmake --build cpp/build-bgm -j4
ctest --test-dir cpp/build-bgm --output-on-failure
python3 -m venv .venv-bgm
. .venv-bgm/bin/activate
python -m pip install numpy psutil
# Quick smoke (new output directory each time).
python cpp/tests/benchmark_bgm.py --engine baseline=cpp/build-bgm/vf-core \
  --duration 3 --runs 1 --out /tmp/vf-bgm-smoke
# Full PCM matrix, six measured runs + one excluded warmup per case/engine.
python cpp/tests/benchmark_bgm.py --engine baseline=cpp/build-bgm/vf-core \
  --runs 6 --out /tmp/vf-bgm-baseline
# After building a second binary from the same base with the chunk patch:
python cpp/tests/benchmark_bgm.py \
  --engine baseline=cpp/build-bgm/vf-core \
  --engine chunked=/absolute/path/to/chunk-build/vf-core \
  --runs 6 --require-bitwise --mux --out /tmp/vf-bgm-ab
# Add --render for full 720p rendering, or --duration 3 60 for a smaller run.
```

Use a local disk with several GiB available (at 737 s one PCM output is
269.9 MiB; the chunked approach also temporarily spools up to that much source
PCM). Builds must remain in their own build trees. Use the same host,
compiler/flags and FFmpeg build; run on AC power, with minimal background load.
No simultaneous timed invocations. Record actual compiler/build revision,
thermal state and disk type when publishing results. This is a warm-cache
benchmark, not a cold-storage I/O benchmark.

## Metrics and gates

`trials.json` contains commands, environment, excluded warmups, individual
runs and medians/maxima. Per-run wall time spans spawn to exit; RTF=wall/video
seconds, realtime multiple=video seconds/wall. The 5 ms process-tree RSS
sampler uses psutil and sums the CLI and live descendants; shared pages may
be counted twice and short peaks may be missed. PCM and mux also report
host-only `getrusage(RUSAGE_SELF)` high-water RSS separately. Render telemetry
has its original `peak_rss_mb` scope. Never add these measurements together.
Medians are withheld if any measured trial fails. Output verification, source
creation, Python allocations, and AAC decoding for comparison are not timed.

The independent NumPy oracle maps each global frame to the source frame(s),
then evaluates the original cosine duck ramps and outro with float32
intermediates. For PCM, require exact byte count, all finite values and maximum
absolute error <= 2e-6 full scale. Report RMSE, SNR (null for exact equality or
zero reference power), peak amplitude and SHA-256. For the same compiler and
FFmpeg build, `--require-bitwise` additionally requires identical hashes to
first output. This is deliberately stricter than the numerical oracle, and
may expose FMA/compiler rounding differences. Do not weaken thresholds just
to make a candidate pass. A separate mux/render check validates codec, channel
count, sample rate, stream durations (audio <= one AAC frame; video <= one
video frame) and compares decoded AAC across invocations (same frame count,
max absolute error <= 1e-4). AAC is lossy and loudness-normalized, so it is NOT
compared directly against the raw oracle. Inspect failures/logs rather than
assuming they are audio regressions (e.g. differing FFmpeg builds).

Suggested report: one row per duration x case x stage x engine. Include wall
median/max, tree RSS median/max, host HWM, RTF, max PCM error, RMSE, SHA match,
and pass counts. Derive speedup as baseline median wall / candidate median
wall; RSS reduction as 1 - candidate median tree peak / baseline median tree
peak. Retain raw trials, toolchain and fixture parameters. Add a real production
job with voice/SFX, multiple BGM tracks and compressed 44.1 kHz sources as
follow-up acceptance (this synthetic test isolates BGM and does not establish
perceptual quality or full-project equivalence).
