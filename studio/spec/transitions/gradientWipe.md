# gradientWipe

| | |
|---|---|
| Category | wipe |
| Directions | none |
| Duration (frames) | default 30, min 10, max 90 (editor) |
| Route | GPU, single fragment pass |
| HDR | linear [T5] |

## What it does
Reveals the incoming clip in the order of a gradient image's brightness, with an adjustable softness band (FL-1616). Darker pixels of the gradient image reveal the incoming clip first; brighter pixels reveal it last. When no gradient image is named or available, a horizontal ramp from left to right (`u`) drives the wipe. Nothing moves.

## Parameters
| Name | Type | Default | Range | Meaning |
|---|---|---|---|---|
| `softness` | number | 0.15 | [0, 1] | Width of the smooth blend band along the brightness threshold. Non-finite values take the default; values outside [0, 1] clamp. |
| `mediaId` | image | `null` | project or library image id | Image whose brightness drives the wipe. Absent or `null` uses the horizontal ramp `u`. |

## Progress curve
p = clamp(progress, 0, 1), used linearly (no ease).

## Geometry
None: a = S(A, uv), b = S(B, uv), premultiplied [T2].

When a gradient image G is bound, sample g = S(G, uv) as premultiplied sRGB RGBA and compute its Rec.601 brightness:
- L = clamp(0.299 · g.r + 0.587 · g.g + 0.114 · g.b, 0, 1).

When no gradient image is bound:
- L = clamp(u, 0, 1).

## Blend
- For p ≤ 0: output a exactly.
- For p ≥ 1: output b exactly.
- Otherwise, with s = clamp(softness, 0, 1):
  - When s ≤ 10⁻⁵: m = 1 if L ≤ p else 0.
  - When s > 10⁻⁵: with lo = p · (1 + s) − s and hi = p · (1 + s), m = 1 − smoothstep(lo, hi, L), where smoothstep(lo, hi, x) = t² · (3 − 2t) for t = clamp((x − lo) / (hi − lo), 0, 1).
- Output premultiplied RGBA = a · (1 − m) + b · m.

## Edges
At s = 0 the boundary is a hard step at L = p. For s > 0 the blend spans width s in brightness and reaches 0 everywhere at p = 0 and 1 everywhere at p = 1.

## Alpha
Alpha mixes linearly with m alongside premultiplied RGB. The result is converted to straight alpha per [T2].

## HDR
Renders in an HDR project by the linear route, T5: the scalar weight m mixes the premultiplied linear BT.709 clips directly without clamping extended range, and p ≤ 0 and p ≥ 1 draw A and B exactly.

## Notes
- Endpoints (SDR and HDR): p = 0 gives A and p = 1 gives B exactly, regardless of softness or gradient image content.
- Resource admission: `mediaId` is admitted through the project resource closure in preview, export and the bundled render worker.
