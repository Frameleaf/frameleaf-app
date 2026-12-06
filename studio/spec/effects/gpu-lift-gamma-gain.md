# gpu-lift-gamma-gain

| | |
|---|---|
| Category | color |
| Temporal | no |
| Pass | single fragment pass |
| HDR | linear-display-bt709-v1 (grade on the encoding) [C4] |

## What it does
Lift, gamma and gain for each channel separately (FL-1559), the primary grade of colour-wheel panels in other editors: lift moves the blacks while keeping white, gain scales the whole signal, and gamma bends the midtones.

## Parameters
| name | type | range | default | unit | meaning |
|---|---|---|---|---|---|
| liftR, liftG, liftB | number | −1 .. 1 | 0 | signal | raises (or lowers) black, keeping white |
| gammaR, gammaG, gammaB | number | 0.1 .. 4 | 1 | — | midtone power 1/gamma |
| gainR, gainG, gainB | number | 0 .. 4 | 1 | gain | multiplies the lifted signal |

Sanitised per [C9]. Absent keys mean their defaults.

## Per-pixel definition
```
c = S(uv)
y = gain * (c.rgb + lift * (1 - c.rgb))                         (per channel)
x = pow(max(y, 0), 1 / gamma)                                   (per channel)
out.rgb = clamp01(x),  out.a = c.a
```
lift, gamma and gain are the three-component vectors of the per-channel parameters.

## Edges
No neighbourhood access.

## Alpha
Passed through unchanged.

## SDR and HDR
- SDR: as above; negative values before the power become 0 and the result is clamped to [0, 1].
- HDR [C4], GRADE (FL-1556): c.rgb is replaced by E = SRGB of each linear channel (hdr.md H5, odd), the definition above runs on E without its final clamp01, and out.rgb is SRGB⁻¹ of the result, limited to ±65504. Alpha is unchanged. Lift, gamma and gain keep their display-encoded meaning: an SDR source grades as in an SDR project wherever the SDR result lies in [0, 1] (where SDR clips at 1, HDR keeps the light above reference white), and light above reference white (E above 1) is scaled by gain and raised by 1/gamma like any other value; lift then pulls it towards 1 by lift · (1 − E).

## Notes
The defaults are the identity (within GPU `pow` precision at gamma 1). The colour wheels' single lift, gamma and gain (gpu-color-wheels) act on all channels at once with a different formula; this effect is the per-channel form other editors export.
