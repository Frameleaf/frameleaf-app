# gpu-denoise

| | |
|---|---|
| Category | blur |
| Temporal | no |
| Pass | 1 fragment pass (spatial bilateral filter) |
| HDR | refused [C4] |

## What it does
Reduces spatial video noise while preserving sharp edges using an edge-preserving bilateral filter (FL-1619). Neighbouring pixels are averaged with weights that decay by both spatial distance and colour distance from the centre pixel, then blended with the original pixel by `strength`.

## Parameters

| name | type | range | default | unit | meaning |
|---|---|---|---|---|---|
| strength | number | 0..1 (step 0.01, animatable) | 0.5 | fraction | blend between original and denoised RGB |
| radius | number | 1..5 (step 1) | 2 | pixels | half-width of the square sampling neighbourhood |
| edgePreserve | number | 0.01..1 (step 0.01, animatable) | 0.15 | RGB distance | range Gaussian standard deviation; smaller preserves finer detail |

Mapping (after [C9]; missing → default):
- s = clamp(strength, 0, 1).
- r = clamp(round(radius), 1, 5) as an integer.
- σ_s = max(r · 0.6, 0.5); σ_r = max(edgePreserve, 0.01).

## Per-pixel definition
For output pixel (i, j) with texel size Δ = (1/W, 1/H):

1. C = S(uv) [C2] (straight RGBA).
2. If s ≤ 0.001, output C unchanged.
3. For integer offsets dy ∈ [−r, r], dx ∈ [−r, r]:
   - T = S(uv + (dx, dy) · Δ) [C2].
   - d_s² = dx² + dy².
   - d_c² = (T.r − C.r)² + (T.g − C.g)² + (T.b − C.b)².
   - w = exp(−d_s² / (2σ_s²) − d_c² / (2σ_r²)) · clamp(T.a, 0, 1).
   - Accumulate sumRgb += T.rgb · w and sumW += w.
4. denoised = sumRgb / sumW if sumW > 0, else C.rgb.
5. outRgb = clamp(mix(C.rgb, denoised, s), 0, 1).
6. Output (outRgb, C.a).

## Edges
Neighbour taps outside [0, 1] use clamp-to-edge sampling [C2].

## Alpha
Alpha is passed through unchanged from the centre pixel. Neighbour weights are multiplied by clamped neighbour alpha so transparent regions do not bleed hidden RGB into opaque edges.

## SDR and HDR
- SDR: operates on sRGB-encoded values [C3]; output RGB is clamped to [0, 1].
- HDR: refused (`HdrRenderUnavailableError`) [C4].

## Notes
- At `strength = 0`, the effect is an exact passthrough.
