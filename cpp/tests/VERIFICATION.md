# Native verification — 2026-12-15

Tested source: `818ae13e559f3720f07162f0a7164cbfe3efa0e3`.
The published Git blob hashes were compared with all twelve changed local
files from the portability and frame-inspection changes; every hash matched.

This records functional verification. It does not replace the historical
performance measurements in `../BENCHMARK.md` or establish a new speedup.

## Environment

- Linux x86-64; GCC 14.2.0, Release configuration, `BUILD_TESTING=ON`.
- CMake 3.31.6; the four dependency archive hashes matched `cpp/CMakeLists.txt`.
- Real Clang 19.1.7 for runtime preset compilation.
- Node.js 24.24.0 and FFmpeg 7.1.6.
- A writable `TMPDIR` was supplied. QA now honors the platform temporary directory.

## Results

| Gate | Observed result |
| --- | --- |
| Native Release build | Passed |
| Existing render, preset, QA, analysis and twin contracts | Passed |
| Complete CTest run | 4/4 suites passed; no failures |
| Blur equivalence | 720 cases passed, byte-identical including padding |
| Node test suite | 54/54 passed; no failures or skipped tests |
| Actual Node CLI to native PNG export | Passed; decoded RGB and manifest SHA-256 verified |
| BGM independent PCM oracle | 26/26 runs passed; maximum absolute error and RMSE both zero |
| BGM actual mux checks | 8/8 runs passed |

`vf-frames` checks known opaque and translucent colors flattened on black,
sorted selection and timestamps, PNG RGB8 format and decoded-pixel hashes,
ROI and scaled ROI, dense-versus-sparse video extraction, immutable repeated
exports, and preservation of prior output after both validation and later
decode failures. Input/output collisions and missing or incorrect preset
trust pins are rejected.

The high-resolution case selects frame 239 of a 3840×2160, 240 fps project.
Requesting 128 workers correctly uses one worker for that one selected frame.
This verifies frame extraction at those project settings; it is not a
measurement of sustained 240 fps rendering. The separate real Node-wrapper
check exported two selected frames and verified every pixel of an 11×13 ROI.

## BGM scope

The existing `benchmark_bgm.py` harness ran unchanged, with 3 s and 60 s
short-loop and long-source cases plus its nine edge cases. Each stage had
one warmup and one repeat: 34 successful runs across 13 cases. All 26 PCM
runs matched the independent NumPy oracle exactly, covering 14,649,600
stereo frames in total, and repeated PCM hashes were identical.

All eight mux runs produced H.264 video and AAC stereo audio at 48 kHz with
the expected stream durations. Repeated decoded audio was byte-identical.
The largest decoded AAC frame-count difference was 512, within the existing
1024-frame allowance. PCM and decoded AAC comparisons are separate checks.

The BGM invocation overlapped other correctness tests and used only one
repeat. Its recorded time and RSS values are not performance results.

## Reproduce

Use the repository's normal build prerequisites, including `clang++` on PATH
and a usable font. The Python dependencies below are for the independent
audio test harness; rendering and frame extraction use the native CLI.

```sh
cmake -S cpp -B cpp/build -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTING=ON
cmake --build cpp/build -j4
ctest --test-dir cpp/build --output-on-failure
npm test

# Requires NumPy and psutil; choose a new output directory on each run.
python3 cpp/tests/benchmark_bgm.py --engine current=cpp/build/vf-core \
  --duration 3 60 --runs 1 --require-bitwise --mux --out bgm-verification
```

No hardware-GPU encoder result, sustained 8K throughput, long-form production
footage comparison, or perceptual creative-quality result is claimed here.
