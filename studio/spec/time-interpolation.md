# Studio render spec: frame blending and optical-flow retiming (native-app contract)

**Status: native-app contract.** This page specifies how slowed or rate-converted video clips synthesize intermediate frames when `timeInterpolation` is active (FL-1639), in preview and in export. It belongs to the render spec of [`README.md`](README.md) and follows its terms: clean-room specification, mathematics and prose only. Rules are tagged T1 to T8.

## The field

**[T1] `timeInterpolation`.** An optional string enum on a `video` item (protocol 2.4): `"off"`, `"frame-blend"`, or `"optical-flow"`. Absent or `"off"` means each output frame shows one decoded source frame (the pre-FL-1639 behaviour). Non-video items must not carry `timeInterpolation`. Writers drop the field when Off is chosen rather than writing `"off"`.

## Fractional source-frame position

**[T2] Exact source frame `s`.** For a `video` clip with `sourceStart`, `sourceFps` (project `fps` when absent), `speed` (`1` when absent), `isReversed`, and render span starting at `span.from` with optional transition ramp offset `r`:

- Forward: `s = adjustedSourceStart + ((frame − span.from) / fps) · speed · sourceFps + r`
- Reversed: `s = reverseSourceEnd − (frame − span.from) · speed · (sourceFps / fps) − 1`

- With `timeRemap` keyframes: `s = curve(frame − span.from) · sourceFps`, where `curve` is the source time of [`time-remap.md`](time-remap.md) before its snap. The curve supersedes `speed` and `isReversed` (R2).

`s` is clamped to `[0, sourceDuration − 1]` when `sourceDuration > 0`, and to `[0, ∞)` otherwise.

**[T3] Bracketing frames and snap tolerance.** Let `floor = ⌊s⌋` and `frac = s − floor`, with snap tolerance `ε = 1e-4`:

- If `frac < ε`, the frame snaps to `f0 = f1 = floor`, `alpha = 0`, and no interpolation runs.
- If `frac > 1 − ε`, the frame snaps to `f0 = f1 = min(floor + 1, maxSourceFrame)`, `alpha = 0`, and no interpolation runs.
- Otherwise `f0 = floor`, `f1 = min(floor + 1, maxSourceFrame)`, and `alpha = frac` when `f1 > f0` (else `0`).
- Interpolation is active iff `timeInterpolation ∈ {"frame-blend", "optical-flow"}` and `f1 > f0` and `0 < alpha < 1`.
- Decode timestamps are `(f0 + 1e-4) / sourceFps` and `(f1 + 1e-4) / sourceFps`.

### Worked values

| Case | `sourceFps` | `fps` | `speed` | `frame` | `s` | `f0` | `f1` | `alpha` | Interpolates? |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 0.5× slow-mo | 30 | 30 | 0.5 | 0 | 0.0 | 0 | 0 | 0 | no |
| 0.5× slow-mo | 30 | 30 | 0.5 | 1 | 0.5 | 0 | 1 | 0.5 | yes |
| 0.5× slow-mo | 30 | 30 | 0.5 | 2 | 1.0 | 1 | 1 | 0 | no |
| 24→60 rate conversion | 24 | 60 | 1.0 | 1 | 0.4 | 0 | 1 | 0.4 | yes |
| 24→60 rate conversion | 24 | 60 | 1.0 | 2 | 0.8 | 0 | 1 | 0.8 | yes |
| 24→60 rate conversion | 24 | 60 | 1.0 | 3 | 1.2 | 1 | 2 | 0.2 | yes |
| 24→60 rate conversion | 24 | 60 | 1.0 | 5 | 2.0 | 2 | 2 | 0 | no |
| Reversed 0.5× (`sourceEnd=10`) | 30 | 30 | 0.5 | 1 | 8.5 | 8 | 9 | 0.5 | yes |
| End clamp (`sourceDuration=10`) | 30 | 30 | 0.5 | 19 | 9.0 | 9 | 9 | 0 | no |

## Synthesis rules

**[T4] Frame blending (`"frame-blend"`).** For bracketing decoded RGBA frames `A = frame(f0)` and `B = frame(f1)` at weight `alpha ∈ (0, 1)`:

`out(x, y, c) = round((1 − alpha) · A(x, y, c) + alpha · B(x, y, c))`

for each pixel `(x, y)` and channel `c`. In the canvas renderer, `A` is drawn first and `B` is composited over `A` with `source-over` and `globalAlpha = alpha`, which matches the linear formula identically for opaque video frames.

On the GPU route (T6) the same weights apply in `rgba16float` and nothing is rounded to 8 bits. The blend runs on the project's working values: encoded values in an SDR project, as above, and linear light in an HDR project, where values below 0 and above 1 are kept. An SDR clip therefore blends in linear light when its project is HDR.

**[T5] Optical flow (`"optical-flow"`).** Bracketing frames `A` and `B` are converted to planar float RGB `[3, H, W]` in `[0, 1]` (clamped to even dimensions within `1920×1088` when larger). If `max |A − B| ≤ 1e-4`, `A` is returned unchanged without model inference. Otherwise the RIFE timestep model (`RifeInterpolator`, shared with Smooth motion) synthesizes the frame at `timestep = alpha`, converted back to 8-bit RGBA with saturation to `[0, 255]`. If optical-flow inference is unavailable in preview, preview falls back to T4 frame blending rather than dropping the frame.

**HDR limit.** The model takes and returns 8-bit SDR pictures, so it never sees an HDR clip. An HDR clip set to `"optical-flow"` is frame blended in float (T4), in preview and in export. An SDR clip in an HDR project still uses optical flow.

## Pipeline placement and export rules

**[T6] Order of stages.** Time interpolation runs immediately after video frame decode, producing the single source picture that feeds transform, crop, crop feather, stabilisation, subject cutout, effects, masks, blend mode, and transitions. This holds on both render routes: the canvas renderer, and the GPU route that draws HDR projects, float captures, clips inside transitions or compounds, and clips with GPU effects. When the GPU route cannot blend, an SDR clip is drawn by the canvas renderer instead. An HDR clip never is.

**[T7] Fast-path and packet-copy exclusion.** A video clip with `timeInterpolation ∈ {"frame-blend", "optical-flow"}` bypasses the single-frame DOM-video zero-copy fast path whenever `needsInterpolation` is true, bypasses the single-frame GPU DOM fast path, and is never packet-copied (smart-copied) during export.

**[T8] Native rule.** A native client must preserve `timeInterpolation` unchanged on every `video` item. A client that cannot render `"frame-blend"` or `"optical-flow"` must refuse to export a graph containing a visible video clip with an active `timeInterpolation` mode it cannot render.
