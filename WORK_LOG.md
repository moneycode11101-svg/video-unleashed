# Video toolkit integration work log

## Resume point — 2026-12-15, Asia/Seoul

The active integration branch is `codex/video-toolkit-integration` and its
review is [PR #1](https://github.com/moneycode11101-svg/video-unleashed/pull/1).
The user requested continued integration and frequent remote checkpoints so
an interrupted session does not lose completed work.

### Saved and verified

- `be56b3c`: public source read/collect, local media inspection, optional audio
  levels, capability checks and shared legacy entry points are implemented.
- The integration retains the existing `vf` CLI, `project.json`, native core,
  optional adapters, zero npm dependencies and five core skill lines.
- The complete Node test run at that revision passed **104/104**, with no
  skipped tests. Real FFmpeg fixtures exercise video/audio behavior; network
  providers are tested with offline responses.
- On resume, remote `main` was still `bfc0749` and the PR head was `be56b3c`.
  The PR was open and mergeable. The working tree started clean.
- `a501c28`: pushed the resume checkpoint and recovery instructions.
- `78170ae` preserves explicit TTS gaps and makes internal pause
  compaction opt-in with `--compact-pauses`. Exact PCM, word/line timings,
  plan end, cache reuse and reversible option changes passed **11/11 targeted
  tests** (two new tests and nine existing workflow tests). The complete suite
  will run again after the remaining integration changes.
- This checkpoint adds three contextual fewshot cases and a 64-line guide,
  with explicit mixed-image regions and limits on static-image claims. All
  four original PNG files are unchanged. **3/3 targeted tests** passed for
  image/region references, guide links and the illustrated bar geometry.

### Current work

1. Consolidate `research yt-frames` with `inspect`. Its older extractor still
   has separate sampling, timestamps and output publication. Retain actual
   downloaded-clip timestamps and distinguish them from a requested source
   interval; bound frame output and protect previous observations.
2. Recheck cross-command artifact compatibility, run the relevant regressions
   and then the complete suite, and update the same PR with verified changes.

The voice review also identified a separate potential extension: explicitly
replacing TTS timing with ASR inside the same job. The existing voice binding
correctly rejects a silent metadata replacement. This checkpoint fixes pause
control only and does not weaken that binding or add an implicit ASR pass.

### Checkpoint practice

Commit and push each small completed unit. During longer units, keep an
explicitly described checkpoint about every 5–10 minutes rather than waiting
for the whole task. Record the latest verification and remaining work here.
Do not describe a work-in-progress checkpoint as a validated result.

### Recover after interruption

Fetch the integration branch, inspect its latest commit and this log, and
check `git status` before editing. Preserve any uncommitted work. Compare
with current `origin/main` because another session may update the project.
Continue the first unfinished item above rather than repeating the completed
integration. The normal regression command is `npm test`; FFmpeg and ffprobe
must be available. If the host has no writable default temporary directory,
set `TMPDIR` to an existing writable directory for the test run.

Public repository changes must follow `AGENTS.md`. Keep private media,
account configuration and local machine paths out of this repository.
