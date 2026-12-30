# Studio render spec: per-clip input colour space and project colour settings (FL-1618)

**Status: native-app contract.** This page specifies per-clip input colour space and camera log decode (`item.inputColorSpace`) and project colour settings (`metadata.colorManagement.workingSpace` and `outputColorSpace`). It extends [`hdr.md`](hdr.md) and follows the clean-room conventions of [`README.md`](README.md).

## Per-clip `inputColorSpace`

An optional object on a `video` or `image` timeline item:

```json
{ "transfer": "arri-logc3", "gamut": "awg3", "range": "tv" }
```

- `transfer`: required. Either `"auto"` (no-op), a display/HDR transfer (`"rec709"`, `"srgb"`, `"display-p3"`, `"rec2020-sdr"`, `"rec2020-pq"`, `"rec2020-hlg"`), or one of the 15 camera log curves below.
- `gamut`: optional. When absent, defaults to the transfer's standard camera gamut.
- `range`: optional (`"tv"` or `"pc"`). Applies to code-value log curves (`s-log3`, `v-log`, `f-log`, `f-log2`, `n-log`, `d-log`): when `"tv"`, the input value `v` is mapped back to 10-bit code fraction `(v * 876 + 64) / 1023` before curve decode. Defaults to `"tv"` for video clips and `"pc"` for stills.

## Stage order

When a clip declares an active `inputColorSpace` (not `"auto"` and not identity Rec.709/sRGB in an SDR project), the decode stage runs **before** all clip grading and stylised effects:

1. **Signal range undo** (code-value log curves on `"tv"` range): `s = (v * 876 + 64) / 1023`; otherwise `s = v`.
2. **Transfer decode** (`s -> scene-linear` per channel):
   - `apple-log`, `s-log3`, `v-log`, `canon-log`, `canon-log2`, `canon-log3`, `f-log`, `f-log2`, `n-log`, `d-log`: exact published curves shared with `server/src/utils/log-video.ts`.
   - `arri-logc3` (EI 800): `cut = 5.367655 * 0.010591 + 0.092809`; for `y > cut`, `(10^((y - 0.385537) / 0.247190) - 0.052272) / 5.555556`; else `(y - 0.092809) / 5.367655`.
   - `arri-logc4`: `a = (2^18 - 16) / 117.45`, `b = 928 / 1023`, `c = 95 / 1023`, `s = (7 * ln(2) * 2^(7 - 14c/b)) / (a * b)`, `t = (2^(14(-c/b) + 6) - 64) / a`; for `y >= 0`, `(2^(14((y - c)/b) + 6) - 64) / a`; else `y * s + t`.
   - `red-log3g10`: `a = 0.224282`, `b = 155.975327`, `c = 0.01`, `g = 15.1927`; for `y < 0`, `y / g - c`; else `(10^(y / a) - 1) / b - c`.
   - `bmd-film-gen5`: `a = 0.08692876065491224`, `b = 0.005494072432257808`, `c = 0.5300133392291939`, `d = 8.283605932402494`, `e = 0.09246575342465753`, `cut = d * 0.005 + e`; for `y < cut`, `(y - e) / d`; else `exp((y - c) / a) - b`.
   - `davinci-intermediate`: `a = 0.0075`, `b = 7.0`, `c = 0.07329248`, `m = 10.44426855`, `logCut = 0.02740668`; for `y <= logCut`, `y / m`; else `2^(y / c - b) - a`.
   - `rec709` / `rec2020-sdr`: BT.709 inverse OETF (`y < 0.081 ? y / 4.5 : ((y + 0.099) / 1.099)^(1/0.45)`).
   - `srgb` / `display-p3`: extended sRGB inverse (`hdr.md` H5).
   - `rec2020-pq`: `PQ⁻¹(y) / W` (`hdr.md` H6, with `W = referenceWhiteNits`, default 203). Skipped when the clip is already decoded by the HDR video/raster ingest path.
   - `rec2020-hlg`: `HLG_OOTF(HLG⁻¹(y)) / W` (`hdr.md` H7). Skipped when the clip is already decoded by the HDR video/raster ingest path.
3. **Gamut matrix (SMPTE RP 177, D65 -> BT.709)**: 3×3 primary conversion from the clip's gamut (`rec709`, `display-p3`, `rec2020`, `s-gamut3`, `s-gamut3-cine`, `v-gamut`, `cinema-gamut`, `d-gamut`, `awg3`, `awg4`, `red-wide-gamut`, `bmd-wide-gamut`, `davinci-wide-gamut`) to linear BT.709.
4. **Working-space output**:
   - **HDR working space:** pass linear BT.709 values directly (preserving highlights > 1 and wide-gamut negative components).
   - **SDR working space:** for camera log, PQ, and HLG inputs, apply the filmic highlight shoulder (`knee = 0.6`, `x <= 0.6 ? max(0, x) : 0.6 + (x - 0.6) / (1 + (x - 0.6) / 0.4)`); for all other active inputs (such as `display-p3` and `rec2020-sdr`), clamp linear BT.709 directly to `[0, 1]` so neutral white stays at `1.0`. Then encode with sRGB (`hdr.md` H5) and clamp to `[0, 1]`.

## Project colour settings (`metadata.colorManagement`)

Extends `hdr.md` H1/H2:

| Field | Values | Meaning |
| --- | --- | --- |
| `workingSpace` | `"srgb-bt709"`, `"linear-bt709"`, `"davinci-wide-gamut"` | Project working colour space. `"linear-bt709"` and `"davinci-wide-gamut"` select the linear HDR working range. Default `"linear-bt709"` when HDR, else `"srgb-bt709"`. |
| `outputColorSpace` | `"rec709"`, `"display-p3"`, `"rec2020-pq"`, `"rec2020-hlg"` | Advisory project target colour space metadata (used by clients/UI for preset selection). Consistent with `hdr.md` H14, each export or signal request still explicitly names its delivery target rather than inheriting it from the project record. Default `"rec2020-pq"` when HDR, else `"rec709"`. |

## Host rendition note

The engine decode pass assumes the incoming texture carries the signal declared by `item.inputColorSpace`. When a host serves a library playback rendition that already baked a Log-to-Rec.709 LUT (for example, a transcoded `/video/playback` copy of a detected Log original), preview parity requires either serving an un-baked rendition or skipping the log decode pass on that pre-converted rendition; export reads the original file directly.
