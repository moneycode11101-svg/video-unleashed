# Blueprint implementation verification — 2026-12-15

This record covers the implementation published with
[BLUEPRINT.md](../../BLUEPRINT.md), based on
`a701c6db8c92e7ead53db99559790b12c305d824`. The earlier
[frame-export verification](VERIFICATION.md) remains a separate record; its
BGM and wrapper measurements are not presented as new runs here.

## Environment and scope

- Linux x86-64; Intel Xeon Platinum 8573C.
- GCC 14.2.0, CMake 3.31.6, Release build with `BUILD_TESTING=ON`.
- Clang 19.1.7 for real native preset registration and probe tests.
- Node.js 24.24.0 and FFmpeg 7.1.6.
- A writable temporary directory was supplied through `TMPDIR`.

The final native binary used by the paired benchmark has SHA-256
`9f831fdce4eb031e2d2232b5974c5c4380172f7fb3b8acc3d0bc470f6a638938`.
The baseline binary and full measurement protocol are recorded in
[ITERATION_BENCHMARK.md](ITERATION_BENCHMARK.md), with all measured rows and
warmups in [ITERATION_BENCHMARK.json](ITERATION_BENCHMARK.json).

## Results

| Gate | Observed result |
| --- | --- |
| Native Release build | Passed |
| Complete CTest run | 6/6 suites passed; zero failures |
| Blur equivalence within CTest | 720 cases passed with exact byte equality |
| Complete Node suite (`npm test`) | 70/70 passed; zero failures or skipped tests |
| Native revision pixel comparison | 54/54 selected frames matched both RGB and PNG SHA-256 across nine cases |
| Paired synthetic renders | 24 measured runs and four excluded warmups completed; expected packet counts verified |
| Warmup video comparison | Decoded video SHA-256 matched across revisions for both workloads |
| Untimed optional-plate decoder trace | Two decoder processes before, zero after, with unchanged selected pixels |
| Independent code review | Initial receipt-evidence and dependency-documentation findings addressed; no remaining blocking finding in the reviewed delta |

Performance measurements finished before the final acceptance suites ran.
Test-suite elapsed times are not performance results. The native benchmark
measures short synthetic workloads, including only four frames in the 4K
case, and its RSS covers the native process rather than the FFmpeg children.

## Behavioral coverage

### Model-directed composition and grading

The simulator tests confirm that long custom scenes, long memes, intentional
silence and low-resolution source diagnostics do not impose an aesthetic
penalty. Invalid geometry, missing assets, gaps/overlaps, malformed timing
and text overflow still produce technical findings. Composition and declared
SFX spans remain available as neutral observations.

The grader tests use actual encoded video to exercise generic project
geometry, independent fixed eval targets, explicit overrides, invalid targets
and legacy expectation labels. A generic portrait/high-frame-rate run can be
graded at its declared format, while a fixed eval cannot lower its target by
changing the produced project's declaration.

Native preset grading checks source and registration-receipt consistency. Its
fixtures cover missing native source, incomplete or malformed receipts,
changed source, invalid probe hashes, and changed/empty/symlink binaries.
Synthetic receipt fixtures are never loaded as code. Evidence explicitly
describes recorded sampled probes; this does not establish determinism over
every possible input.

### Complete-timeline editorial review

A real 60-second fixture changes from red to blue after 50 seconds. The test
checks the color in every one of the 24 sheet tiles against its recorded
timestamp, including the late blue segment. It also checks a short candidate,
a one-frame portrait, letterboxing, exact PTS/time-base correspondence, output
collision protection and absence of source identities in the public review.

`review.json` starts with a pending status and empty verdict. Aggregate reports
retain technical target/provenance and editorial-review status; missing legacy
values remain absent evidence rather than invented judgments. The sampler
decodes sequentially, so decoding cost still grows with candidate length.

### Native iteration and asset handles

The twin regression verifies four initial cache misses, four subsequent hits,
and unchanged keys after registering an unused preset. Editing a used preset
invalidates its own shot and the dependent hold while preserving the other
two shots and audio. An old trust pin still fails before replacing output.

A four-shot 3840×2160 project produces the requested quarter-scale sheet and
the default scaled sheet, with checked image dimensions, frame selection,
tile order and center colors. Sheet mode remains a separate operation from
movie preview generation.

The retained-resource regression loads nine images, 33 color variants and
three film handles, then draws from the retained pointers after the bounded
caches have evicted their entries. It also exercises registration probes,
multiple render workers, nested scopes, exceptions and preservation of an
already published frame manifest after a failed draw.

During test development, the tiny film fixture exposed an unrelated oracle
assumption: FFmpeg 7.1.6's existing 8×8-to-900×300 alpha upscaling changed
uniform alpha 128 to 129. Independent decoding identified that change. The
final lifetime fixture uses the helper's native 900×300 size and retains
exact pixel assertions, isolating handle lifetime from resampling behavior.
No renderer change or benchmark-binary change was made for that fixture fix.

## Boundaries

The current cache tracks explicit supported preset media props, not arbitrary
files read inside custom native code. The blueprint states this limitation
and the explicit job-relative media workaround. General video sampling,
layer isolation, dependency declarations and broader 4K/8K production
performance remain separate architectural work.

No external model-quality uplift, completed blind editorial judgment,
hardware-GPU result or sustained 120/240 fps rendering is claimed by these
tests.

## Reproduce

Use the normal build prerequisites, including Clang on `PATH` for preset
tests, a usable font and a writable temporary directory.

```sh
cmake -S cpp -B cpp/build -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTING=ON
cmake --build cpp/build -j4
ctest --test-dir cpp/build --output-on-failure
npm test
```

The separate native benchmark command and its two-worktree setup are in
[ITERATION_BENCHMARK.md](ITERATION_BENCHMARK.md).
