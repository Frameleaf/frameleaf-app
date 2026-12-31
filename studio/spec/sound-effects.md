# Studio render spec: clip sound effects stack and sample-accurate edits (FL-1628)

**Status: native-app contract.** This page specifies the ordered per-clip sound effects stack (`item.audioEffects`) and sample-accurate clip edge offsets (`sourceStartSamples`, `sourceEndSamples`, `timelineOffsetSamples`, `sampleRate`). It extends [`sound.md`](sound.md) and [`sound-channels.md`](sound-channels.md).

## Stage order on a clip's sound

1. Sample-accurate source slice (`resolveSampleAccurateSourceRange`: `sourceStartSamples`, `sourceEndSamples`, `timelineOffsetSamples` at `sampleRate`, falling back to integer frame boundaries when absent).
2. Channel mapping (`audioChannelMap`, `sound-channels.md`).
3. Legacy 6-band EQ (`audioEq`, if enabled).
4. **Ordered clip effects stack (`audioEffects`)** — each entry with `enabled: true` runs in array order; `enabled: false` is bypassed bit-for-bit.
5. Clip volume, keyframed volume, clip fades, transition crossfade curve (`sound.md`), pan, and track/master gain.

## Effects in `audioEffects`

Each entry is `{ id, kind, enabled, params }`:

1. **`compressor`**: Linked-channel peak envelope follower (`alpha_a = exp(-1 / (attackMs * 0.001 * fs))`, `alpha_r = exp(-1 / (releaseMs * 0.001 * fs))`). For input level `L_dB = 20 log10(env)`, soft-knee gain reduction with knee width `W = kneeDb`, ratio `R`, threshold `T`:
   - `L_dB <= T - W/2`: `GR = 0`
   - `|L_dB - T| < W/2`: `GR = ((1/R - 1) * (L_dB - T + W/2)^2) / (2W)`
   - `L_dB >= T + W/2`: `GR = (T + (L_dB - T)/R) - L_dB`
   - Worked value (`T = -18 dB`, `R = 4`, `W = 0`, `makeup = 0`, steady `0 dBFS` tone): `GR = -13.5 dB` (`output = -4.5 dBFS`, linear `~0.5957`).
2. **`limiter`**: Instantaneous/fast-attack peak detector clamped so output never exceeds `ceilingDb` (`10^(ceilingDb / 20)`), with exponential release `releaseMs`.
   - Worked value (`ceilingDb = -1 dB`, `0 dBFS` input): peak output `<= 0.8913`.
3. **`noise-gate`**: Linked envelope with `attackMs`, `holdMs`, `releaseMs`. Below `thresholdDb`, attenuates with ratio `ratio` clamped to floor `rangeDb`.
   - Worked value (`thresholdDb = -45 dB`, `rangeDb = -60 dB`, `-60 dBFS` input): attenuated toward `-60 dB` floor; `-12 dBFS` input passes at `0 dB` gain reduction.
4. **`de-esser`**: RBJ bandpass sidechain filter centred at `frequencyHz` with quality `bandwidthQ`; excess sidechain energy above `thresholdDb` drives gain reduction up to `maxReductionDb` on the high-frequency band (leaving low-frequency fundamentals untouched).
5. **`reverb`**: Deterministic stereo Schroeder/Freeverb network (4 parallel feedback comb filters + 2 series allpass filters per channel with stereo spread), preceded by `preDelayMs` delay line, one-pole lowpass feedback damping at `dampingHz`, feedback gain derived from `decaySeconds` (RT60), blended with dry signal by `mix` (`(1 - mix) * dry + mix * wet`).
6. **`noise-reduction`**: 2nd-order RBJ high-pass filter at `highPassHz` followed by smooth downward expansion below `floorDb` scaled by `amount` (`0..1`).
7. **`parametric-eq`**: Series cascade of 2nd-order RBJ Audio EQ Cookbook biquad filters for each enabled band (`peaking`, `low-shelf`, `high-shelf`, `high-pass`, `low-pass`, `notch`).

## Sample-accurate sound edits

Optional non-negative integer fields on an audio-capable clip:
- `sourceStartSamples`: exact start sample in the source file (overrides frame-derived `sourceStart`).
- `sourceEndSamples`: exact exclusive end sample in the source file (overrides frame-derived `sourceEnd`).
- `timelineOffsetSamples`: sub-frame offset in samples relative to `from` (at the clip's `sampleRate` or project mix rate 48 kHz).
- `sampleRate`: nominal sample rate (Hz) of the sample counts (defaults to 48000).
