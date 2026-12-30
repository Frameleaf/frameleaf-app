# gpu-chroma-key

| | |
|---|---|
| Category | keying |
| Temporal | no |
| Pass | 1 fragment pass (per-pixel, no neighbourhood) |
| HDR | linear-display-bt709-v1 (key on the encoding) [C4] |

## What it does
Makes pixels whose chroma is close to pure green, pure blue, or any picked custom colour transparent, with an optional soft edge, and optionally removes key-colour spill from the remaining colours.

## Parameters

| name | type | range | default | unit | meaning |
|---|---|---|---|---|---|
| keyColor | select | green, blue, custom | green | — | key colour preset or custom |
| customColor | color | `#rgb`, `#rrggbb` (3/4/6/8 hex) | `#00ff00` | encoded sRGB | key colour used when `keyColor` is `custom` |
| tolerance | number | 0..1 (step 0.01, animatable) | 0.2 | CbCr distance | fully keyed radius |
| softness | number | 0..0.5 (step 0.01, animatable) | 0.1 | CbCr distance | width of the soft edge beyond the tolerance |
| spillSuppression | number | 0..1 (step 0.01, animatable) | 0.5 | fraction | spill removal strength |

Mapping (after [C9]; missing → default):
- Key colour K (encoded R'G'B'): `green` → (0, 1, 0); `blue` → (0, 0, 1); `custom` → parsed hex RGB of `customColor` (3/4-digit hex expands each nibble, 6/8-digit hex reads RGB bytes; alpha nibble/byte ignored; invalid or missing string falls back to (0, 1, 0)). Any other `keyColor` value gives green.
- τ = tolerance; τ_out = tolerance + softness (computed in 32-bit float); σ = spillSuppression.

## Per-pixel definition
Chroma transform used here (on encoded values, not one of the shared helpers):
- Y = 0.299·R + 0.587·G + 0.114·B
- Cb = 0.564·(B − Y)
- Cr = 0.713·(R − Y)

For output pixel (i, j):

1. P = S(uv) [C2] (the input texel; straight RGBA, components R, G, B, A).
2. Compute (Cb_p, Cr_p) for P.rgb and (Cb_k, Cr_k) for K. Reference key values: green → Cb_k = −0.331068, Cr_k = −0.418531; blue → Cb_k = 0.499704, Cr_k = −0.081282 (computed in 32-bit float in the engine). Y is computed but not used in the distance.
3. d = √((Cb_p − Cb_k)² + (Cr_p − Cr_k)²).
4. Key matte m:
   - if τ_out > τ (as 32-bit floats): m = smoothstep(τ, τ_out, d);
   - otherwise (softness = 0, or so small it vanishes in the float sum) hard key: m = 1 if d > τ + 2⁻¹⁶ (= τ + 0.0000152587890625), else m = 0.
5. Spill suppression, only if σ > 0, applied to P.rgb independently of m:
   - if K.g > K.r and K.g > K.b (green-dominant key): s = max(0, G − max(R, B)) · σ; G' = G − s; R' = R + s/2; B' = B + s/2.
   - else if K.b > K.r and K.b > K.g (blue-dominant key): s = max(0, B − max(R, G)) · σ; B' = B − s; R' = R + s/2; G' = G + s/2.
   - else if K.r > K.g and K.r > K.b (red-dominant key): s = max(0, R − max(G, B)) · σ; R' = R − s; G' = G + s/2; B' = B + s/2.
   - else (tied channels such as yellow, cyan, magenta, or neutral grey): let L_k = √(Cb_k² + Cr_k²). If L_k > 0.0001, proj = max(0, (Cb_p·Cb_k + Cr_p·Cr_k) / L_k²), s = clamp(proj, 0, 1) · σ, and (R', G', B') = mix((R, G, B), (Y_p, Y_p, Y_p), s). Otherwise RGB is unchanged.
   - if σ = 0: RGB unchanged.
6. Output (R', G', B', A · m).

## Edges
Single tap at the pixel's own texel centre; no edge handling needed.

## Alpha
Output alpha = input alpha × m. RGB is NOT premultiplied or cleared where the result is transparent: keyed pixels keep their (spill-suppressed) RGB with alpha 0.

## SDR and HDR
SDR: operates on sRGB-encoded values [C3]; the YCbCr coefficients are applied to encoded values. No output clamp is applied; for inputs in 0..1 the spill step keeps RGB within 0..1 (R + s/2 ≤ (R+G)/2).

HDR [C4], GRADE: the pixel is first encoded, E = SRGB of each linear channel (hdr.md H5, odd). The key distance, both tolerances, the hard-edge threshold and the spill all act on E exactly as in SDR; the spilled E is decoded with SRGB⁻¹ and limited to ±65504; alpha is input alpha × the matte. The key colour is unchanged (pure green or blue encode to themselves). So the matte of an SDR source in an HDR project is the SDR matte, and a grey or white highlight above reference white has zero chroma distance from grey and stays opaque and unchanged.

## Notes
- Frameleaf deviation from the upstream Freecut shader (engine patches 0021 and 0026): upstream evaluated smoothstep(τ, τ+softness, d) unconditionally, which is undefined when softness = 0. The engine instead (a) uses a hard step when the soft band has zero width, and (b) widens that hard step by 2⁻¹⁶ so that a pixel exactly equal to the key colour, whose computed distance can come out at ~1e‑8 instead of 0 when a GPU fuses multiply-adds differently for pixel and key, is still keyed. The margin applies only to the hard-key branch; with any softness > 0 the smoothstep branch is used and no margin is added.
- At τ = 0 with softness > 0, smoothstep(0, softness, d) is used, so an exact key pixel (d = 0) gets m = 0 (or a negligible value if the GPU measures d ≈ 1e‑8).
- The hard-key comparison at d ≈ τ is sensitive to float rounding by design; values within 2⁻¹⁶ of τ are keyed.
- When `keyColor` is `custom`, any picked sRGB hex colour can be keyed (FL-1619).
