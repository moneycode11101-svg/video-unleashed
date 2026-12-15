# Model Liberation: engine and feedback blueprint

## Purpose

Give a capable model more useful things it can create, inspect, compare and
revise within a fixed budget of time, context and compute. The model chooses
the visual idea, pacing and treatment from the brief and relevant examples.
The toolkit supplies expressive operations, reliable execution and evidence.

This follows the project's original [Model Liberation premise](https://github.com/moneycode11101-svg/video-unleashed/blob/93048750884fb0c0f0f10f85ba9e5cf7b0565dfb/README.md).
That premise is broader than a rasterizer choice or a fast synthetic render.
The working hypothesis is that an open action space, contextual references
and inexpensive feedback let the model's existing editing ability emerge.
Attributing that ability to Blend2D, a prompt, or an individual patch requires
controlled creative comparisons; engine timing alone cannot establish it.

## Three connected loops

```mermaid
flowchart TD
    B["Brief and reference context"] --> D["Model directs the scene"]
    D --> P["Timeline, assets and native effects"]
    P --> E["Shared native compositor"]
    E --> O["Preview, exact frames, motion and audio"]
    O --> D
    E --> T["Technical verification"]
    O --> J["Independent editorial review"]
    T --> L["Compare changes and retain evidence"]
    J --> L
    L --> B
```

| Loop | What improves | Evidence |
| --- | --- | --- |
| Create | Range of ideas the agent can implement | Custom native effects, appropriate media, requested format and timing |
| Observe and revise | Ability to locate and correct a specific problem | Pixel hashes, selected frames/ROI, motion measurements, audio and complete-timeline overviews |
| Evaluate | Ability to distinguish a useful improvement from a regression | Technical gates, iteration cost and independent task-specific editorial judgments |

## Responsibilities

**The model owns direction.** A long take, quiet sequence, dense montage,
custom animated diagram, portrait canvas or unusual frame rate may all be
appropriate. Examples supply context and tradeoffs. Shot type, a fixed
maximum meme duration or a universal SFX cadence cannot determine quality.

**The engine owns execution.** It must apply the declared timing and geometry,
protect inputs, enforce explicit native-code trust, report failures and
produce reproducible outputs. Memory limits and deterministic probes serve
that contract. They are not aesthetic constraints to remove for a higher score.

**The harness owns measurement.** Preflight and QA describe technical findings.
A valid file, low shimmer or a verified preset does not prove that a story is
clear, a spoken claim is illustrated, or a cut lands at the right moment.
Editorial quality stays unreviewed until an actual review records evidence.

## Architecture to retain

| Component | Contract |
| --- | --- |
| C++20 / Blend2D core | Programmable raster composition, native analysis, deterministic selected frames, preview and final output through the same compositor |
| Native preset ABI | Raw drawing access with time, dimensions and props; starter presets remain examples rather than a closed scene menu |
| Node 24 control plane | Planning, media acquisition, orchestration and evaluation with zero npm runtime dependencies |
| Optional ML adapters | ASR and neural mattes as separate capabilities; no Python renderer or implicit legacy render fallback |
| Contextual examples | Image, spoken line, situation and rationale, including failures; retrieve the examples relevant to the current decision |
| Explicit trust and output protection | Source hash pins, deterministic probes, safe input/output handling and clear failure reports |

The five-line agent guide remains a compact entry point. Capability details
belong in command help, schemas, focused references and executable examples.
Design plans do not become additional mandatory editing instructions.

The [implementation audit](MODEL_LIBERATION_AUDIT.md) checks these boundaries
against the current code. It records local source-hash reuse, plate-dependent
preview invalidation, explicit QA expectations, byte-bound feedback and
compatible paired evaluation. Technical measurements remain separate from
the unmeasured hypothesis of improved editorial quality.

## Format and inspection policy

Choose the delivery format from the brief. The current project contract
accepts even dimensions from 16 to 16384, at most 67,108,864 pixels, and frame
rates above zero through 240 fps. These are accepted settings, not measured
real-time performance guarantees. Preserve resource limits until a measured
workload justifies changing their implementation.

Use different observations for different questions:

| Question | Tool and scale |
| --- | --- |
| Does the sequence and timing work? | `vf twin` at an inexpensive preview scale, with audio |
| Is the scene layout coherent? | A scaled `vf twin --keyframes` overview |
| What exactly happened at this frame or in this region? | `vf frames` at the required scale/ROI, with lossless RGB and pixel hashes |
| How does the motion behave? | `vf analyze motion` / `stutter`, including an appropriate ROI |
| Are there detectable delivery defects? | `vf qa`, with its evidence inspected in context |
| Does the edit communicate the intended idea? | The complete video and audio, sampled overview and an independent task-specific review |

The keyframe-sheet mode produces a sheet; use a separate `vf twin` call when
both a movie and a sheet are needed. Exact PNG inspection is black-matted
8-bit RGB. ROI extraction currently follows full-frame composition, and
sparse source-video requests may still decode intervening frames.

## Implemented in this revision

The corresponding correctness gates and measured scope are recorded in
[blueprint verification](cpp/tests/BLUEPRINT_VERIFICATION.md).

1. **Remove hidden aesthetic scoring.** Keep technical diagnostics in `vf sim`;
   expose shot durations and declared SFX timing as neutral measurements.
2. **Grade the requested format.** Explicit options and eval targets govern
   geometry; generic grading can use the declared project. Never infer a
   supposedly independent target from the produced video. Native preset
   checks require native source and a consistent native registration receipt;
   a recorded probe result is not a proof for every possible input.
3. **Keep iteration local.** Registering an unused preset must not invalidate
   unchanged shots. Keep invalidation for used preset source/metadata, props,
   tracked media, fonts and the engine. Preset media tracking currently covers
   explicit top-level `src` / `*_src` props; it does not discover arbitrary
   dependencies read inside native code. Default/helper-resolved assets need
   an explicit dependency contract before cache correctness can be claimed
   for every custom preset. For the bundled `headline_x` and `brush_title`
   presets, stage the media inside the job and provide `props.x_src` or
   `props.brush_src`; relying on helper defaults or `VU_ASSETS_DIR` alone does
   not give the preview cache a tracked dependency.
4. **Spend preview resources deliberately.** Honor the requested sheet scale
   and avoid synthesizing or decoding backgrounds that no effective shot uses.
   Compare pixels before claiming a reduction in work.
5. **Review the complete timeline.** A bounded overview must sample across the
   video's duration. Keep sampling metadata and a pending review record separate
   from the hidden A/B identity key. The current overview selects at most 24
   frames into 320×180 tiles and records their actual decoded timestamps. It
   decodes each candidate sequentially, so the bounded sheet does not imply
   constant-time inspection of a long video.
6. **Remove obsolete execution paths.** Preserve historical Python comparisons
   with their provenance, while removing a current-tree benchmark mode that
   assumes the removed renderer and preset layout still exist.
7. **Keep asset handles alive during a draw.** Image, tint and film handles
   remain valid for the current native preset invocation even when their
   bounded reuse caches evict entries. Shared image data avoids a pixel copy
   for each retained handle; the draw scope releases ownership on normal
   return or exception, without changing the plugin ABI layout.

## Evaluation contract

Keep three kinds of evidence distinct:

- **Technical validity:** input/source integrity, timing, geometry, pixel and
  audio correctness, preset trust, output publication and regression tests.
- **Iteration cost:** wall time, native and process-tree memory with named
  scopes, cache hits/misses, rerendered shots, tokens and tool calls. Record
  workload, toolchain, warm/cold state and repetitions.
- **Editorial outcome:** fidelity to the brief, communication of the intended
  meaning, temporal/audio alignment and visual direction. Record concrete
  observations and an A/B preference, including ties or inconclusive results.

For a creative A/B experiment, hold the model, effort, task, source assets and
budget fixed. Change one tool or example set, repeat fresh runs and hide the
configuration identity from reviewers. Do not substitute technical pass rate
for the editorial result, and do not manufacture a review when none exists.

The original short 720p benchmark remains historical evidence. Current
correctness records and any new performance measurements state their own
tested revision and scope. Neither implies a production-quality advantage.

## Next architectural stages

| Stage | Concrete deliverable | Acceptance before claiming completion |
| --- | --- | --- |
| Declared preset dependencies | Media dependencies resolved by the same rules as native helpers | Changes to explicit, default and optional assets invalidate affected shots; opaque code dependencies have a defined cache policy |
| General video textures | A media sampler with explicit source time, dimensions, color/alpha and seek behavior | Arbitrary clips and rates, variable-rate media, deterministic frame selection, bounded memory and documented decode cost |
| Layer inspection and composition | Explicit inspectable composition layers and dependency tracking | Isolated layers recombine to the full frame, dependencies invalidate correctly and reused work matches a full rerender |
| Larger-workload execution | Representative 4K/8K projects with real assets and controlled experiments | Full-duration throughput/RSS, visual/audio comparisons, cache behavior and failures measured on the target machine |
| Additional color/GPU backends | A workload-driven extension when precision or composition cost requires it | Declared color/alpha semantics, reference comparisons, portability and measured benefit over the existing path |

The current preset `film` helper is a specialized short brush-mask operation;
it is not the general video-texture sampler in this table. Likewise, selected
frame export is not layer isolation, and scaled previews are not regional
rendering. These distinctions keep the roadmap actionable and its claims testable.
