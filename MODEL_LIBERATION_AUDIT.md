# Model Liberation: implementation audit

2026-12-15 · Baseline: `e8b15bd` · Work branch: `codex/model-liberation-loop`

## Judgment

The project retains its founding direction: give a capable directing model
expressive tools, useful examples and inexpensive feedback. The five-line
[skill](skill/SKILL.md), [zero-package control plane](package.json), explicit
optional adapters and programmable [native ABI](cpp/include/vf_plugin.hpp)
support that direction. The main model still chooses what to make and which
operation to use. No additional coordinating or reviewer model is required.

The important gaps were in execution and feedback: redundant work on each
edit, a declared control that was ignored, context-sensitive detectors treated
as universal failures, and comparisons that could confuse different tasks or
policies with improvement. This pass fixes those concrete gaps. It does not
establish a measured increase in editorial quality.

The [early premise](https://github.com/moneycode11101-svg/video-unleashed/blob/93048750884fb0c0f0f10f85ba9e5cf7b0565dfb/README.md)
is a hypothesis about enabling existing model ability. An impressive early
result is useful motivation, but neither repository code nor renderer timing
reveals a proprietary model's internal reasoning architecture. This audit
measures the external create/observe/revise loop. It cannot attribute a
creative result to an unobserved internal recursive mechanism.

| Dimension | Assessment after this pass | Concrete basis |
| --- | --- | --- |
| Direction stays with the model | Strong alignment | Optional examples, no shot-duration or SFX-cadence taste score, explicit QA policy |
| The surrounding interface stays small | Strong alignment | One `vf` CLI, five core lines, zero npm packages, optional ML remains explicit |
| Declared decisions execute faithfully | Improved | Exact TTS gaps from the previous pass; project subtitle defaults now work |
| Local edits produce local work | Improved, incomplete | Invocation-local plan hashes and plate-local preview keys; whole-project native preparation remains |
| Feedback is accurate and attributable | Improved, incomplete | Actual PTS inspection; QA input and primary cut-sheet hashes; secondary artifacts and engine revision remain outside that binding |
| The model can express arbitrary video ideas | Partial | Custom native drawing exists; general video textures and isolated composition layers remain missing |
| Creative benefit is demonstrated | Unmeasured | Technical tests and synthetic timings exist; controlled editorial outcomes do not |

These assessments are separate. A single alignment percentage would conceal
the difference between an implemented capability and an untested hypothesis.

## Changes made

### 1. Read narration once during a planning edit

[Planning](ts/src/plan.ts) previously read a TTS-backed narration four times
while building and validating source hashes and voice bindings. A private
per-invocation snapshot now hashes each source once, checks its identity,
size and nanosecond modification/change times on reuse, and checks observed
sources again before returning. Later invocations always hash fresh bytes.
The existing speech binding and explicit `--rebind` contract remain effective.

The [regression](ts/tests/plan-snapshot.test.ts) covers same-size mutation,
late file replacement, a table changed after parsing, fresh hashes between
edits and the actual number of bytes read. It does not test only a mock cache
hit counter.

| Synthetic 300-second mono 48 kHz PCM planning workload | Before | After |
| --- | ---: | ---: |
| Narration bytes read, including small WAV headers | 115,200,264 | 28,800,132 |
| Full narration payload passes | 4 | 1 |
| Median fresh-process compile/validation time | 333.961 ms | 231.602 ms |

The approximately 30.65% median wall-time reduction applies to this workload.
The [raw report](ts/benchmarks/PLAN_SNAPSHOT.json) includes every trial,
including an after-change 498 ms outlier. The [reproduction script](ts/benchmarks/plan.ts)
uses one excluded warmup per module and six alternating pairs, checks exact
parsed-project equality, and records module hashes. Filesystem caches were
warm. Project publication, speech generation, rendering and model quality
are outside the measurement.

### 2. Keep preview invalidation local to the affected shots

[Preview keys](cpp/src/twin.cpp) previously included global background and
grain media in every shot, including shots that did not display those plates.
The key now uses the compositor's actual dependency predicates and the
effective anchor for a held shot. Content and decoder-sensitive file extension
remain part of the key. An identical plate moved between an explicit and a
fallback location can reuse the same rendered shot.

The [native regression](cpp/tests/twin.cpp) changes background and grain
independently, checks dependent holds, compares selected RGB hashes and
compares a cached preview with a fresh cache. It also verifies that a missing
declared input or an invalid explicit source hash still fails. A cache
optimization is not permission to accept stale source evidence.

In the six-shot fixture, a used-plate change needs two rendered shots. A
disabled-plate change needs none. The former implementation invalidated all
six. The [paired preview benchmark](cpp/tests/PLATE_CACHE_BENCHMARK.md)
measured these two cases separately:

| Six-shot, 3-second, 640×360 cached preview edit | Before | After | Less wall time |
| --- | ---: | ---: | ---: |
| Change a used background | 1.753524 s | 1.055853 s | 39.8% |
| Change disabled background/grain | 1.620080 s | 0.588792 s | 63.7% |

Each row uses six alternating before/after pairs and a fresh, separately
primed cache for each revision/trial. All 12 pairs have identical decoded RGB
video hashes. [Raw data](cpp/tests/PLATE_CACHE_BENCHMARK.json) and the
[driver](cpp/tests/benchmark_plate_cache.ts) retain measurements, priming
trials and binary hashes. This is a short synthetic preview measurement,
not a long-video throughput or editorial-quality result.

### 3. Report creative signals without imposing universal taste

[QA](cpp/src/qa.cpp) used to reject an intentional static hold, missing audio,
high temporal differences and some repeated-frame cadences by default. The
editorial background mode even received a special cadence exemption. These
rules conflicted with the model owning pacing and visual direction.

Detectors, thresholds, timings and evidence remain. The following signals
now appear in `review_findings`:

| Finding | Why context is needed |
| --- | --- |
| `static_hold` | A freeze or a still composition may be intentional |
| `repeated_holds` | Stepped animation can be a chosen cadence |
| `shimmer_flicker` | A temporal-change measurement needs interpretation |
| `flash` | A detected flash may be an intentional transition |
| `black_ratio` | Black intervals can be part of the edit |
| `no_audio_stream` | A silent deliverable may be intended |

`--fail-on CODE,CODE` explicitly promotes selected findings to failures.
Declared nonempty `voice_wav`, `bgm` or `sfx` also requires an audio stream.
This declaration policy does not infer audio from every optional video source
or automatically discovered file. Geometry/cadence mismatches, missing
expected frames/samples and processing failures remain technical failures.

`PASS` has the explicit scope `technical_and_explicit_expectations`.
`editorial_review.status` remains `pending`. The generic
[grader](skill/scripts/grade_run.ts) no longer adds an audio requirement or a
shimmer threshold without a declaration/expectation. Named evals retain
their explicitly listed checks. A supplied QA receipt's explicit policy is
preserved and visible in grading; rerun QA to select a different policy.

### 4. Bind feedback to the media actually checked

The grader previously reused a report when its modification time was newer
than the video/project. Replacing a file while preserving an older timestamp
could reuse an unrelated passing report.

Completed native QA reports now contain video/project SHA-256 values. Inputs
are hashed before processing and rehashed before publishing staged evidence;
different bytes abort publication. The primary `cutsheet.jpg` also has a
recorded hash. The grader requires matching input hashes and verifies both
the cut-sheet hash and JPEG decoding. A different valid JPEG cannot satisfy
the visual-evidence check. A legacy report without input binding must be
regenerated; it cannot silently supply a passing grade.

These guarantees concern the recorded bytes, not an authenticated report or
an operating-system snapshot. Secondary strips/pages/WAVs and the QA binary
are not yet part of this binding. Full QA pays two streamed input-hash reads;
`input_hash_sec` exposes that cost separately from the historical `qa_sec`
measurement. The fast preview path does not acquire these extra QA reads.

### 5. Honor the model's subtitle decision

Project `subtitles:false` was accepted by planning but ignored by
[native caption selection](cpp/src/fonts.cpp) and [simulation](ts/src/sim.ts).
It now supplies the per-shot default. A shot can explicitly reenable captions;
`caption:false` still suppresses them. Subtitle arrays remain timed cue data,
and independent headline/title text stays visible.

[Node tests](ts/tests/subtitles.test.ts) cover planning roundtrips and
preflight behavior. The [frame suite](cpp/tests/frames.cpp) compares actual
RGB output for global and per-shot control, timed cues, reenabling, and title
retention. No style score or new directing procedure was added.

### 6. Compare compatible runs and measured pairs

[Aggregation](skill/scripts/benchmark.ts) formerly subtracted configuration
means across every available run. An unequal task mix could reverse the sign
of an apparent improvement. Missing metrics could also compare different
subsets on each side.

Differences now use matching task/run keys with recorded model, effort,
expected geometry and technical-check compatibility. When QA pass/fail is
graded, the effective QA scope, sorted `fail_on` set and audio requirement
must also agree. Each metric uses only pairs measured on both sides. Reports
show paired counts, exclusions and descriptive summaries for all runs.
An aggregate `--model` label does not fill missing per-run model identity.

The [pairing regression](ts/tests/benchmark_pairs.test.ts) reproduces a
synthetic pooled `-50 pp` versus paired `+60 pp` sign reversal, missing-metric
bias and incompatible QA policies. These numbers demonstrate aggregation
bugs; they are not measured model performance.

Pairing alone does not verify identical prompts, assets, budgets or independent
execution. Technical pass rate is not an editorial score. Those limits remain
explicit in every generated benchmark report.

### 7. Keep examples optional and instructions short

The skill still contains five core lines. The instruction to consult
Good/Bad examples is now conditional on helping the current decision. The
existing four stills and three contextual cases remain available. No extra
retrieval service, taste classifier or obligatory review model was added.

## Remaining work, ranked by the constraint it removes

| Priority | Unfinished item | Concrete next acceptance criterion |
| --- | --- | --- |
| P1: cache correctness | Custom preset dependencies cover explicit top-level `src` / `*_src` props, not arbitrary code reads or all helper defaults | Declare dependencies through the same resolver as helpers; changes to default/optional assets invalidate only dependent shots; define an uncached policy for opaque dependencies |
| P1: creative evidence | No controlled fixed-budget editorial improvement experiment | Hold model/effort/brief/assets/budget fixed, repeat fresh runs, record useful revisions and blind preferences including ties; publish failures and uncertainty |
| P1: temporal examples | Four illustrative stills do not teach a complete motion/audio revision | Add replayable same-input variants, a precise changed decision, synchronized audio, project/asset provenance and actual review evidence; avoid inventing an objectively superior style |
| P2: late-frame feedback | Sparse source-video frames can decode intervening frames; ROI crops after full composition | Add indexed deterministic seeking and compare decoded frames against sequential reference across CFR/VFR media; measure late-frame latency separately |
| P2: action space | The preset `film` helper is a short brush-mask operation, not a general video texture sampler | Define explicit source time, seek, color/alpha and memory behavior; test arbitrary clips/rates and deterministic sampling |
| P2: local composition | No isolated-layer observation/recombination contract | Export selected layers that recombine to the full frame; track dependencies and prove reuse matches full rendering |
| P2: native setup | `twin`/selected rendering can repeat whole-project preparation and voice/source hashing; encoder discovery and executable hashing still run | Profile a real warm-preview workload, reuse only invocation-consistent inputs and keep cross-edit invalidation tests |
| P2: concurrent input changes | Native keys and rendering can read separate project versions; a mismatch is a code-identified risk, not a reproduced corruption in this pass | Add a controlled mutation regression and a content-version contract across preparation, key creation and rendering |
| P2: asset feedback | Scout preview failures collapse to absent thumbnails | Preserve a per-item preview state and a concise actionable cause so the directing model can choose another source |
| P2: asset memory | Scout media responses are buffered before staging | Stream bounded downloads into staged files while hashing; preserve attribution, failure cleanup and exact selected-source identity |
| P2: evaluation provenance | QA binary and secondary evidence artifacts are not bound; paired runs lack verified task/asset/budget fingerprints | Add explicit implementation/experiment identity when those comparisons are required, without turning production into a mandatory experiment harness |
| P3: configurable defaults | Default zoom, grade/grain/fallback assets and eager font setup still influence or cost some scenes | Make effective defaults inspectable; change defaults only with compatibility examples and measurements, keeping explicit creative overrides |
| P3: build cache and scale | Plugin keys do not include every transitive SDK header/actual compiler identity; representative long 4K/8K throughput remains unmeasured | Invalidate on effective toolchain inputs; measure full-duration CPU/process-tree memory, encode behavior and output parity on target hardware |

The scout memory concern is a code-derived bound: three concurrent 256 MiB
payloads can retain up to 768 MiB before additional copies. It is not a
measured RSS result. Most remaining items likewise have no claimed speedup.
See [the architecture roadmap](BLUEPRINT.md#next-architectural-stages) for
the general texture/layer contract and [the toolkit](TOOLKIT.md) for current
operation-specific limits.

## Verification and recovery

Focused regressions use generated media and actual FFmpeg/native pixels.
Source mutation, wrong-frame cache reuse, ignored controls, false evidence
reuse and unequal comparison inputs are tested as observable failures.
No live model-quality experiment or external media-provider benchmark was
performed in this pass.

The final suite counts, native timing artifact and publication state are
recorded in [WORK_LOG.md](WORK_LOG.md). Small verified units are committed and
pushed independently, so an interruption does not erase completed work.
