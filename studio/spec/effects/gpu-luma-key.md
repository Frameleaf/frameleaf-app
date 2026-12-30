# gpu-luma-key

| | |
|---|---|
| Category | keying |
| Temporal | no |
| Pass | 1 fragment pass (per-pixel, no neighbourhood) |
| HDR | refused [C4] |

## What it does
Keys pixels transparent based on their Rec. 709 luminance (FL-1619), with an optional soft transition edge and invert toggle to key either dark or bright regions.

## Parameters

| name | type | range | default | unit | meaning |
|---|---|---|---|---|---|
| threshold | number | 0..1 (step 0.01, animatable) | 0.2 | luminance | fully keyed cutoff |
| softness | number | 0..0.5 (step 0.01, animatable) | 0.1 | luminance | width of the soft edge beyond the threshold |
| invert | boolean | false, true | false | — | invert the matte (key bright regions instead of dark) |

Mapping (after [C9]; missing → default):
- τ = threshold; τ_out = threshold + softness (computed in 32-bit float).

## Per-pixel definition
For output pixel (i, j):

1. P = S(uv) [C2] (straight RGBA, components R, G, B, A).
2. L = LUMA709(P.rgb) = 0.2126·R + 0.7152·G + 0.0722·B [C7].
3. Key matte m:
   - if τ_out > τ (as 32-bit floats): m = smoothstep(τ, τ_out, L);
   - otherwise (softness = 0, or vanishing in float sum) hard key: m = 1 if L > τ + 2⁻¹⁶, else m = 0.
4. If `invert` is true: m ← 1 − m.
5. Output (R, G, B, A · m).

## Edges
Single tap at the pixel's own texel centre; no edge handling needed.

## Alpha
Output alpha = input alpha × m. RGB is not premultiplied or cleared where transparent.

## SDR and HDR
- SDR: operates on sRGB-encoded values [C3]; no RGB clamp is applied.
- HDR: refused (`HdrRenderUnavailableError`) [C4].

## Notes
- Uses the same hard-key 2⁻¹⁶ margin as `gpu-chroma-key` when `softness = 0`.
