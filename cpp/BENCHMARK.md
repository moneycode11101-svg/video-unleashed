# Native video core: historical benchmark and verification

This is an archived measurement report from the original native migration.
Its Python baseline is `9304875`; the figures below are not measurements of
the current `main`. The current checkout has a native-only render CLI and
does not contain the former Python renderer or its preset tree. Its acceptance
test no longer exposes the obsolete `--benchmark` comparison mode.

For current functional results, see
[blueprint verification](tests/BLUEPRINT_VERIFICATION.md). The earlier
[native verification](tests/VERIFICATION.md) records the portability and
frame-inspection checks.
For the separately measured blueprint iteration changes, see
[native iteration benchmark](tests/ITERATION_BENCHMARK.md).
To run the current native and TypeScript acceptance suites:

```sh
cmake -S cpp -B cpp/build -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTING=ON
cmake --build cpp/build -j4
ctest --test-dir cpp/build --output-on-failure
npm test
```

To compare two native revisions, build each in its own worktree and run the
dependency-free paired harness. Keep both binaries with their generated SDK
headers. Choose a new output directory and avoid other timed workloads.

```sh
node cpp/tests/benchmark_iteration.ts \
  --before ../before/cpp/build/vf-core --after cpp/build/vf-core \
  --runs 6 --out native-iteration
```

It checks exact selected-frame PNG/pixel equality across explicit, procedural,
video, grain and hold backgrounds; counts unused decoder invocations separately
from timing; and records warmups, alternating paired runs, engine hashes and raw
measurements for two small synthetic iteration workloads. Report those results
with their fixture scope; they do not measure creative quality or general 8K
throughput.

Measured 2026-12-15 (KST) on one Apple M1 Pro, 8 logical CPUs, 16 GiB, macOS 26.7.1 arm64. Baseline: `9304875`. Apple clang 21.0.0, CMake 4.4.4, FFmpeg 9.1. The existing CLI used Python 3.13.16, skia-python 144.1, NumPy 2.5.5, Pillow 13.0 and psutil 7.2.2. Native rendering, QA and analysis run without Python.

The 3-second measurements below predate the BGM PCM rewrite in `741431a`;
see [long BGM benchmark](tests/BGM_BENCHMARK.md) for a separate duration matrix,
lossless PCM correctness gates, and optional mux/render measurements. No new
performance numbers are implied until that benchmark has been run.

## Same-input measurements

| CLI | Python wall s | C++20 wall s | Speedup | Python MiB | C++20 MiB | RSS reduction |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `render` | 1.875 | 0.599 | 3.13× | 532.7 | 205.5 | 61.4% |
| `qa` | 0.586 | 0.154 | 3.81× | 141.8 | 41.2 | 71.0% |
| `analyze cutsheet` | 0.503 | 0.120 | 4.18× | 102.7 | 56.9 | 44.6% |
| `analyze stutter` | 0.553 | 0.133 | 4.17× | 112.6 | 59.5 | 47.1% |
| `analyze motion --fit` | 1.392 | 0.209 | 6.68× | 128.9 | 77.6 | 39.8% |

Medians of six measured invocations per engine and command, after one excluded warm-up pair. Each pair alternated which engine ran first. Speedup divides Python median wall time by C++ median wall time. The clock runs from process spawn through exit, including startup, encoding and file output where applicable. Memory is the median of per-run peaks of summed resident bytes for the CLI and its descendants, sampled every 5 ms with libproc. Shared pages can be counted more than once and brief peaks can be missed. The engines' own RSS fields have different scopes and were not used in this table.

- Render input: one generated 3.000 s, 1280×720, 30 fps editorial project with four captions, the same `headline_x` props and a 48 kHz mono sine wave. Both engines used the same system font, two workers, `libx264` veryfast CRF 19, no B-frames and yuv420p. Both verified 90 video packets in every run.
- Render-only telemetry (excludes startup, preparation, mux and verification): Python 1.183 s / 76.1 fps; C++ 0.360 s / 250.3 fps. Median mux: 0.189 s / 0.183 s. Output: 355,105 / 322,290 bytes. All six files matched within each engine. This tests equivalent project inputs, not pixel equivalence between rasterizers.
- Both QA and analysis CLIs read **the same encoded C++ reference MP4**. QA passed for both; maximum shimmer was 0.116% (Python) and 0.137% (C++). The scores are not interchangeable. Cutsheet sampled every 0.5 s; stutter returned three one-second bins; motion fitted luma over frames [0, 90). This short synthetic workload includes startup overhead and is not a long-video throughput forecast.
- SHA-256: project `4813325eb677fd3d320f9b4a14219ad5aa78d6ead54b6294a7e5fbfdcdb7489e`; reference and C++ output `6e1c7a6dc4b6105271c72b2a9c0157903655ed76ddf38258349504c2d6cb2b21`; Python output `4ffaecbe74936fa4933f4ec06975e478b4e3953019471d0b269e95abb1ede8ab`.

## Historical release build and acceptance

An empty out-of-tree configure (including four downloads pinned by SHA-256) took 10.74 s. Release compilation and linking with four build jobs took 43.64 s. No compiler errors or warnings in either log. The requested in-tree commands below also passed. The native executable uses system C++ and system runtime libraries on this Mac. FFmpeg and ffprobe must be on PATH; loading native presets additionally needs clang++ and the generated SDK next to the executable. Do not move the executable out of its build tree without those headers.

```sh
cmake -S cpp -B cpp/build -DCMAKE_BUILD_TYPE=Release
cmake --build cpp/build -j
ctest --test-dir cpp/build --output-on-failure
cpp/build/tests/vf-integration --keep
```

Both CTest targets present at the time passed. The retained smoke test prints its fixture directory. The historical CLI paths were exercised as follows:

| Path | Observed result |
| --- | --- |
| `register-preset` | Six starters registered. Independent forward/reverse processes agreed on all 18 frame hashes. Wrong pins and a stateful test part were rejected without publishing a changed registry. |
| `render` | Auto selected `h264_videotoolbox`: H.264 + AAC, 90/90 packets, 3.000 s, 3,002,853 bytes, 0.472 s rendering, 0.182 s mux, 0.895 s total on one smoke run. An independent Korean-caption run also verified 90 packets and 3.000 s in both streams. |
| `qa` | PASS, exit 0, empty defects, maximum shimmer 0.137% (threshold 3.5%). A 60 fps alternating fixture returned 2; corrupt input returned 1. The Korean sample passed with 0.165%. |
| `analyze cutsheet` | Three known cuts and six samples; verified JPEGs and TSV boundaries 0, 1, 2, 3 s. |
| `analyze stutter` | Duplicate-frame and full-rate intervals distinguished at 60 fps; invalid ROI rejected. |
| `analyze motion --fit` | Luma, color and edge modes; cubic and exponential curves, overshoot, missing targets, VFR timestamps and rotation exercised. |
| `cutout diff` / `cutout key` | Pixel masks, empty matte, crop, color tolerance, partial alpha and bad-input rejection. |
| `sheet` | Numbered JPEG tiles from a relative manifest including a filename with a space. |
| `twin` | 426×240 draft at scale 0.333, 90/90 packets. Second run: 1/1 shot and audio cache hits, zero render time. A wrong pin was refused on a hot cache. Full-size keyframe JPEG also decoded. |

## Native preset latency

Times in seconds from `register-preset` on an initially empty private library cache. The Release build precompiled the ABI header. Full registration includes compilation when needed, library loading, two independent probes at first/middle/last frame, thumbnail generation and registry publication.

| Starter | New compile | First registration | Hot re-registration |
| --- | ---: | ---: | ---: |
| `tv_open` | 0.0955 | 0.4859 | 0.0277 |
| `red_label` | 0.0786 | 0.4562 | 0.0288 |
| `picto` | 0.1016 | 0.4793 | 0.0294 |
| `headline_x` | 0.0807 | 0.4589 | 0.0286 |
| `quote_line` | 0.0768 | 0.4418 | 0.0288 |
| `brush_title` | 0.1231 | 0.4993 | 0.0320 |

The 0.3 s goal held for compilation and hot re-registration. **Cold end-to-end registration is not guaranteed below 0.3 s.** In a separate process-level measurement, first library load took 0.368 s and later loads took under 0.001 s. A second run with a different empty library cache on the same machine registered the same six parts in 0.264–0.291 s each. Never infer trust from the registry alone: use a reviewed SHA-256 from an independent source. Native parts are executable code, not a sandbox. Determinism probes sample three frames, not every possible input.

## Historical comparison provenance

The raw measurements below are retained as the original report. Repeating that
comparison requires the matching archived legacy and native worktrees, their
toolchains, and the described fixtures. Running today's `bin/vf` twice would
run the same native engine and cannot reproduce a Python-versus-native test.
Use a new, explicitly paired benchmark when comparing current native revisions;
keep its environment and raw trials separate from this historical table.

<details>
<summary>All 60 measurements (wall seconds / sampled peak MiB)</summary>

| Command | Engine | Run 1 | Run 2 | Run 3 | Run 4 | Run 5 | Run 6 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| render | Python | 1.98831 / 532.81 | 1.86924 / 532.94 | 1.84773 / 531.77 | 2.48391 / 527.72 | 1.88084 / 532.55 | 1.82390 / 534.95 |
| render | C++ | 0.66832 / 205.58 | 0.57764 / 205.48 | 0.59384 / 205.30 | 0.60487 / 208.97 | 0.62158 / 205.56 | 0.53827 / 205.45 |
| qa | Python | 0.58921 / 142.20 | 0.54163 / 141.44 | 0.58311 / 141.67 | 0.76420 / 142.03 | 0.66140 / 141.92 | 0.55753 / 141.66 |
| qa | C++ | 0.16680 / 41.03 | 0.15298 / 41.03 | 0.15487 / 41.27 | 0.26639 / 41.33 | 0.14994 / 41.11 | 0.14821 / 41.28 |
| cutsheet | Python | 0.49211 / 102.67 | 0.45702 / 102.63 | 0.51346 / 102.89 | 0.53397 / 102.78 | 0.51877 / 102.67 | 0.47133 / 101.67 |
| cutsheet | C++ | 0.13250 / 56.59 | 0.11889 / 57.03 | 0.12060 / 57.20 | 0.15251 / 57.78 | 0.11472 / 56.45 | 0.12018 / 56.78 |
| stutter | Python | 0.55227 / 111.80 | 0.52608 / 112.31 | 0.55188 / 112.88 | 0.59935 / 114.88 | 0.55281 / 112.95 | 0.58213 / 110.78 |
| stutter | C++ | 0.13623 / 60.50 | 0.12504 / 58.08 | 0.12880 / 60.11 | 0.13696 / 59.63 | 0.12140 / 59.45 | 0.13937 / 57.52 |
| motion | Python | 1.50818 / 128.97 | 1.34422 / 125.89 | 1.37063 / 128.84 | 1.44944 / 129.06 | 1.21200 / 131.56 | 1.41416 / 125.91 |
| motion | C++ | 0.25322 / 77.72 | 0.19915 / 77.58 | 0.24017 / 77.75 | 0.21112 / 77.55 | 0.20600 / 77.72 | 0.20299 / 77.53 |

</details>
