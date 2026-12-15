# Contextual Good/Bad examples

Select a case for the decision in front of you, then open the referenced images. This guide describes their use and limits; it adds no required editing sequence. The model still directs the scene from the brief.

The [catalog](catalog.json) contains four static illustrations. Its `spoken_line` fields transcribe their printed captions, not supplied audio. GOOD/BAD badges express the illustrations' intent. No playback, matched viewer test or measured improvement accompanies these entries.

| Case | Current decision | Available comparison |
| --- | --- | --- |
| `focus-contrast` | What carries the line's central relationship? | Different-caption illustrations of focused and competing emphasis |
| `quantitative-single` | How are quantities identified and compared? | One layout reference with uncalibrated bar lengths |
| `texture-diagnostic` | What texture behavior needs inspection? | Two regions of one still; no temporal evidence |

## Focus contrast

Open `good_boxless_subs.png` and `bad_saas_slop.png` together.

**Inputs.** The first caption says “Give the model sharp tools, then get out of the way.” A large crossed-out word makes rejection the central relationship. The second is a deliberately generic dashboard with a different caption and three panels of repeated placeholders.

**Useful distinction.** The first composition gives one relationship visual priority. In the second, several groups ask for attention without explaining what those particular bullets contribute to the line. For a new beat, identify the relationship the audience needs to understand and make the relevant subjects and labels findable.

**Where it changes.** A dashboard may be appropriate when simultaneous metrics are the subject. A caption background may improve contrast over moving footage. Multiple panels, bright colors and dense information are choices whose usefulness depends on the brief and viewing conditions.

**Evidence boundary.** The captions, number of elements, colors and composition all differ. This is a contrast between illustrations, not proof that one isolated treatment won an A/B test. The stills do not establish reading time, pacing or speech alignment.

## Quantitative single

Open `good_editorial_bars.png` as a layout reference.

**Visible structure.** The two categories have labels near bars on a shared baseline. A separate group of ten figures presents a percentage. These devices make the identities and kinds of comparison explicit.

**Correction needed before reuse.** The pictured bar lengths are not proportional to their `1.0x` and `3.3x` labels. In this 1280×720 image, the solid bar fills at columns `x=220` and `x=420` occupy rows `376..471` and `220..471`: 96 and 252 pixels, a ratio of 2.625. The [geometry check](../../../ts/tests/fewshots.test.ts) reproduces those source-specific observations; they are not a style rule. The values printed in this demonstration, including `90%+`, are not evidence for a new script or the project's current performance. Obtain the actual values and units, calculate the geometry from them and label the comparison accordingly. Current measured engine results live in the [benchmark record](../../../cpp/BENCHMARK.md).

**Where it changes.** Quantities with different units may need separate scales or a different representation. Uncertainty, ranges and source caveats may matter more than a large headline number. A pictogram can hide small differences that the story needs the audience to distinguish.

**Evidence boundary.** This is a single illustration. It has no matching rejected candidate, measured comprehension time or recorded animation. Do not manufacture a Good/Bad pair by attaching an unrelated failure image.

## Texture diagnostic

Open `bad_shimmer_boil.png`. The filename does not label the entire image: the left region depicts CALM, the right depicts BOIL, and the bottom is a shared caption. The catalog records these pixel regions explicitly.

**Useful distinction.** The still points to a texture treatment worth inspecting. It is not a time sequence. Its `60Hz`, `14.3%` and `0.04%` annotations do not supply sampled frames, timestamps, a measurement method or a measured video result.

**Inspect the behavior.** Use the actual rendered interval with audio and suitable temporal observations. `vf inspect` provides bounded observations; `vf analyze` and `vf qa` provide their specific measurements. The [toolkit guide](../../../TOOLKIT.md) explains their coverage. The current [QA implementation](../../../cpp/src/qa.cpp) defines what its numeric findings mean.

**Where it changes.** Deliberate grain, a moving camera and a scene cut can all change adjacent frames. Compare what the shot intends with what the actual sequence does. A frame difference or a quiet background alone does not establish editorial quality.

**Evidence boundary.** Static texture, layout and printed annotations are visible here. Frequency, continuity, compression behavior and listener/viewer fatigue require other evidence. A low technical defect count is separate from whether the edit communicates the line.

## Adding a useful case

Record the smallest context that lets another model understand the decision:

| Field | What to preserve |
| --- | --- |
| Input and purpose | The line, relevant situation and relationship the audience needs |
| Comparison | Same-input revision, cross-context reference, single candidate, or regions of a mixed artifact |
| Observation | The visible or audible difference, with time/region when it matters |
| Outcome | An attributed preference, rejection, or an explicit absence of evaluation |
| Transfer and exceptions | The decision worth considering and conditions where another choice fits |
| Source and scope | Available images/video/audio, provenance and limits of the evidence |

An authored negative illustration is not a recorded user rejection. Keep an unreviewed revision unreviewed. For a motion or synchronization claim, retain a replayable interval and its timing; a screenshot alone supplies layout evidence. If no existing case fits, direct from the brief rather than forcing a match.

To evaluate a changed example set, hold the task, model, tools and budget fixed and compare actual outputs with configuration identities hidden. Keep technical findings separate from task-specific editorial preference. That is an optional experiment for assessing the example set, not another step required for every video.
