# Native preview cache locality — 2026-12-15

Changing a background or grain plate used to invalidate every preview shot.
The renderer already avoided decoding disabled plates, but its cache key still
treated their bytes as a project-wide dependency. The revised key includes
each plate only for shots whose actual compositor uses it, including the
anchor inherited by a hold. It retains content hashes and the extension that
selects still/GIF decoding behavior. Input existence, path checks and explicit
`source_hashes` remain enforced.

This benchmark measures that cached editing loop. It does not measure a
model's reasoning, creative quality, delivery-render speed or sustained video
throughput.

## Results

Median wall-clock seconds across six measured invocations per cell:

| Edit | Before | After | Wall-time reduction | Re-rendered shots |
| --- | ---: | ---: | ---: | --- |
| Change a background used by one shot and its hold | 1.753524 s | 1.055853 s | 39.8% | 6 → 2 |
| Change background and grain when every shot disables them | 1.620080 s | 0.588792 s | 63.7% | 6 → 0 |

The first case preserves the four unrelated shots. In the second case no
frames need rendering. Both still perform input validation, cache integrity
checks, concatenation/muxing and packet verification. The median cache-check
stage remained about 0.16–0.18 seconds in these trials; this change does not
remove that fixed work. Audio was reused in every measured edit.

The complete trials, excluded priming renders, binary hashes, telemetry and
decoded output hashes are in [PLATE_CACHE_BENCHMARK.json](PLATE_CACHE_BENCHMARK.json).

## Protocol and environment

- Baseline: repository revision `e8b15bd9e879c329b0f969b45be1a90f2c8d58ff`.
- Both native executables were built with GCC 14.2.0 in Release mode using
  the same pinned dependencies. The after binary also includes independent
  QA and subtitle-control changes; these fixtures use neither QA nor text.
- Linux x86-64, kernel 6.18.64, Intel Xeon Platinum 8573C, Node 24.24.0,
  FFmpeg 7.1.6. Both revisions use `libx264` and two render workers.
- Each project has six shots, 36 frames and a three-second duration at
  12 fps. The 1280×720 project is previewed at half scale, producing 640×360.
  Media is generated locally by the maintained benchmark script.
- Every trial gets a new project/output/cache directory. An excluded initial
  invocation renders all six shots. The script then changes source bytes
  before timing a second invocation. There are 24 measured invocations and
  24 excluded priming invocations. No cache is shared across revisions or
  trials.
- Before/after order alternates between pairs. Time covers process start to
  exit, including validation, rendering, encoding, muxing and output checks.
  Source creation/copying and independent pixel verification are outside the
  measured interval. No other project builds or tests ran during timing.
- A one-pair smoke run was completed before the measured series. Its timings
  are excluded. This is a short synthetic workload, not a forecast for long
  or complex production projects.

| Binary | SHA-256 |
| --- | --- |
| Before | `9f831fdce4eb031e2d2232b5974c5c4380172f7fb3b8acc3d0bc470f6a638938` |
| After | `f48e4c3fb51d77c730ee8b8780043c6b371004fd5e784f68b57fb0856ab288f3` |

The harness rechecks these hashes after the final trial. Its path-independent
report identifies the actual binaries used for the measurements.

## Correctness checks

All 12 before/after pairs decoded to identical RGB video SHA-256 hashes. Every
measured preview verified all 36 video packets and reused its audio cache.
The expected re-rendered shot identities were checked for every invocation,
not inferred from timing differences.

The native [twin regression](twin.cpp) separately changes background and grain
contents and checks their affected shots and dependent holds against lossless
selected-frame output. It compares cached movies with independently rebuilt
caches, verifies identical-content moves from explicit paths to discovered
fallbacks, and checks that unused-plate changes leave unrelated pixels and
keys unchanged. Missing declared inputs and stale explicit source hashes
still fail without replacing the last preview. This new regression fails
against the baseline at the plate-invalidation check and passes after the
change. Existing preset cache locality, trust checks and scaled keyframe
checks also pass.

## Reproduce

Build the baseline and revised native core in separate worktrees with the
same compiler and dependencies. With Node 24, FFmpeg and a writable temporary
directory, run from the revised repository:

```sh
node cpp/tests/benchmark_plate_cache.ts \
  --before ../before/cpp/build/vf-core --after cpp/build/vf-core \
  --runs 6 --out plate-cache-run
```

The output directory must be new. The script writes `report.json` plus the
generated fixtures and preview packets, and rejects unexpected cache misses,
changed binaries or pixel differences. Repeat on representative projects and
the intended production machine before making broader latency claims.
