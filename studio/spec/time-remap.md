# Studio render spec: time remapping (native-app contract)

**Status: native-app contract.** This page specifies time remapping as a keyframed property (`timeRemap`, FL-1638): how a clip's curve maps clip-local timeline frames to source time in seconds for preview video, sound, export and the bundled worker, including reverse playback, freeze frames, and speeds outside 0.1× to 10×. It belongs to the render spec of [`README.md`](README.md) and follows its terms: it is a clean-room specification holding mathematics and prose only. Rules are tagged R1 to R9.

## The property

**[R1] `timeRemap`.** A scalar built-in keyframed property stored in `timeline.keyframes[]` (and nested composition `keyframes[]`) under `property: "timeRemap"` on a `video`, `audio`, or `composition` item. Each keyframe's `frame` is a clip-local timeline frame and its `value` is a finite source time in seconds (`>= 0`). When an item has no `timeRemap` keyframes (empty or absent), its steady `speed` and `isReversed` fields govern playback unchanged.

**[R2] Precedence.** When an item's `timeRemap` property has at least one keyframe, the curve supersedes the item's `speed` and `isReversed` fields for all source-time evaluation across preview video, preview sound, export video, export sound, and the bundled render worker.

**[R3] Curve evaluation.** At any clip-local frame $f$ (integer for video frames, continuous real number for audio samples), raw source time $s_{\text{raw}}(f)$ is evaluated using the scalar keyframe interpolation rules of [`keyframes.md`](keyframes.md) (rules K1 to K7, including `linear`, `ease-in`, `ease-out`, `ease-in-out`, `hold`, `cubic-bezier`, and `spring`). A single keyframe holds its value for the entire clip; frames before the first or after the last keyframe hold the boundary keyframe value (K2).

## Clamping and snapping

**[R4] Source bounds.** Raw source time is clamped to non-negative values:

  s_0(f) = max(0, s_raw(f))

When the clip declares a positive `sourceDuration` (in frames at `sourceFps` > 0):

- **Video frame lookup:** upper bound is $( \max(0, \text{sourceDuration} - 1) + 10^{-4} ) / \text{sourceFps}$, and if $|s \cdot \text{sourceFps} - \text{round}(s \cdot \text{sourceFps})| < 10^{-6}$, the result snaps to $(\text{round}(s \cdot \text{sourceFps}) + 10^{-4}) / \text{sourceFps}$ so `floor(s * sourceFps)` is stable across binary64 round-trips.
- **Audio sample lookup:** upper bound is $\text{sourceDuration} / \text{sourceFps}$, with no video-frame epsilon snap.
- **Nested composition lookup:** source frame is $\text{round}(s(f) \cdot \text{sourceFps})$ where `sourceFps` falls back to the sub-composition's `fps`.

## Speed, reverse, and freeze

**[R5] Instantaneous speed.** The signed instantaneous speed at clip-local frame $f$ (in source seconds per timeline second) is the derivative $v(f) = \frac{ds}{dt} = \text{fps} \cdot \frac{ds}{df}$. There is no $0.1\times$ lower bound and no $10\times$ upper bound:

- $v(f) > 0$: forward playback at any rate (including $0 < v < 0.1$ and $v > 10$).
- $v(f) = 0$ (flat segment or `hold` easing): freeze frame.
- $v(f) < 0$: reverse playback at any rate (including mid-clip reversals / ping-pong).

## Audio resampling

**[R6] Source decode range.** Before resampling a `timeRemap` audio segment of `durationInFrames` frames, the renderer computes $[s_{\min}, s_{\max}]$ over $[0, \text{durationInFrames}]$ by evaluating all keyframes plus interior samples of every segment (to capture `cubic-bezier` and `spring` overshoots), clamped to R4. Only $[s_{\min}, s_{\max}]$ (plus a small boundary pad for interpolation) is decoded from the source.

**[R7] Sample-level curve resampling.** For an output clip starting at clip-local frame $f_0$ with sample rate $R$ and project cadence $\text{fps}$, output sample $i \in \{0, \dots, N-1\}$ corresponds to clip-local frame $f_i = f_0 + i \cdot \frac{\text{fps}}{R}$. If $|s(f_{i+1}) - s(f_i)| < 10^{-9}$ (freeze region), every output channel emits `0` (silence, preventing DC offset). Otherwise, all channels are linearly interpolated in lockstep at source sample position $(s(f_i) - s_{\text{decodedStart}}) \cdot R$.

**[R8] Order of audio stages.** Per clip: decode, `audioChannelMap` (FL-1561, M7), **`timeRemap` curve resampling** (replaces steady reverse and steady speed), optional pitch shift (at speed 1), clip EQ, track pan, clip volume/fades/ducking, track and master gain. A clip carrying `timeRemap` keyframes is never packet-copied or windowed-streamed in export, and in preview its video audio routes through the external WebAudio path.

## Bundled worker & native contract

**[R9] Admission and Native rule.** The bundled worker validates that every `timeRemap` keyframe has a finite non-negative `value` and that $[s_{\min}, s_{\max}]$ stays within the observed source duration (or target composition duration). **Native rule:** a native client that cannot evaluate `timeRemap` curves must refuse to export a graph containing `timeRemap` keyframes and must preserve them unchanged.
