# gpu-drop-shadow

| | |
|---|---|
| Category | stylize |
| Temporal | no |
| Pass | 1 fragment pass (offset blurred alpha silhouette behind foreground) |
| HDR | refused [C4] |

## What it does
Draws a soft, offset, tinted drop shadow behind a layer's alpha silhouette and composites the original foreground over it using straight-alpha source-over blending (FL-1619).

## Parameters

| name | type | range | default | unit | meaning |
|---|---|---|---|---|---|
| offsetX | number | −100..100 (step 1, animatable) | 8 | pixels | horizontal shadow offset (positive moves shadow right) |
| offsetY | number | −100..100 (step 1, animatable) | 8 | pixels | vertical shadow offset (positive moves shadow down) |
| blur | number | 0..50 (step 1, animatable) | 10 | pixels | Gaussian blur radius of the shadow silhouette |
| opacity | number | 0..1 (step 0.01, animatable) | 0.6 | fraction | opacity multiplier on the shadow silhouette |
| colorShadow | color | `#rgb`, `#rrggbb` (3/4/6/8 hex) | `#000000` | encoded sRGB | shadow tint colour |

Mapping (after [C9]; missing → default):
- Shadow colour K = parsed hex RGB of `colorShadow` (3/4-digit hex expands each nibble, 6/8-digit hex reads RGB bytes; invalid or missing falls back to (0, 0, 0)).
- B = max(blur, 0); O = clamp(opacity, 0, 1).

## Per-pixel definition
Define the out-of-bounds-zero alpha sampler A_0(q): if q.u < 0 or q.u > 1 or q.v < 0 or q.v > 1, return 0; otherwise return clamp(S(q).a, 0, 1) [C2].

For output pixel (i, j) with texel size Δ = (1/W, 1/H):

1. F = S(uv) [C2] (straight RGBA foreground).
2. Shifted shadow lookup coordinate: uv_s = uv − (offsetX, offsetY) · Δ.
3. Blurred silhouette alpha α_blur:
   - If B < 0.5: α_blur = A_0(uv_s).
   - Otherwise: let R = 4, stepScale = B / 4, σ = max(B / 3, 0.5). For integer offsets dy ∈ [−4, 4], dx ∈ [−4, 4]:
     - δ = (dx, dy) · stepScale.
     - w = exp(−(δ.x² + δ.y²) / (2σ²)).
     - Accumulate sumA += A_0(uv_s + δ · Δ) · w and sumW += w.
     - α_blur = sumA / sumW.
4. Shadow alpha α_s = α_blur · O; foreground alpha α_f = clamp(F.a, 0, 1).
5. Composite foreground over shadow:
   - α_out = α_f + α_s · (1 − α_f).
   - If α_out ≤ 0, output (0, 0, 0, 0).
   - Otherwise, RGB_out = clamp((F.rgb · α_f + K · α_s · (1 − α_f)) / α_out, 0, 1), and output (RGB_out, α_out).

## Edges
Shadow taps outside [0, 1] read alpha 0 rather than clamping to the frame border, preventing opaque border pixels from smearing a solid shadow across the edge.

## Alpha
Produces straight alpha `α_out = α_f + α_s · (1 − α_f)`. Where `α_out = 0`, RGB is cleared to (0, 0, 0).

## SDR and HDR
- SDR: operates on sRGB-encoded values [C3]; output RGB is clamped to [0, 1].
- HDR: refused (`HdrRenderUnavailableError`) [C4].

## Notes
- Because the item's transform precedes the effect stack [C1], the shadow can extend beyond the item's bounding box into transparent composition space, up to the composition frame edges.
