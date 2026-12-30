# Studio render spec: sound effects stack & sample-accurate edges (native-app contract)

**Status: native-app contract (FL-1628).** This page specifies the ordered stack of sound effects on a clip (`audioEffects`) and sample-accurate sound clip edges (`audioSampleRate`, `audioSourceStartSamples`, `audioSourceEndSamples`, `audioStartOffsetSamples`, `audioEndOffsetSamples`). It belongs to the render spec of [`README.md`](README.md) and describes behaviour only as mathematics and prose. Rules are tagged E1 to E12.

## Stack structure and stage order

**[E1] `audioEffects`.** An optional ordered array on a `video` or `audio` item (at most 32 entries). Each entry has `{ id, type, enabled, params, keyframes? }`:

- `id`: non-empty string, 1..128 characters, unique within the clip's stack.
- `type`: one of `compressor`, `limiter`, `gate`, `de-esser`, `reverb`, `noise-reduction`, `parametric-eq`.
- `enabled`: boolean. When `false`, the effect is bypassed and leaves every sample unchanged.
- `params`: typed parameter object for `type` (rules E4 to E10).
- `keyframes`: optional map from parameter key to an array (at most 4096 entries) of `{ frame, value, easing? }` where `frame >= 0` is clip-relative, `value` is finite, and `easing` is `linear` (default), `ease-in`, `ease-out`, or `ease-in-out`.

**[E2] Order of stages.** Per clip: decode, channel map (`sound-channels.md` M7), reverse, speed and pitch, clip EQ, **sound effects stack (`audioEffects` in array order)**, track pan, clip volume, fades, crossfades, ducking, track and master gain. Preview runs the stack in an `AudioWorkletProcessor` using the exact same sample-by-sample DSP kernel as `canvas-audio` export, so streaming 128-sample blocks and offline full-buffer export produce identical output. Active effects disable packet-copy passthrough and windowed mixing.

**[E3] Keyframe evaluation and shared math.** For sample index `n` (0-based from clip start) at sample rate `sr` and project frame rate `fps`, the clip-relative frame is `f = (n / sr) * fps`. Between sorted keyframes `(f_a, v_a)` and `(f_b, v_b)` with progress `t = clamp((f - f_a) / (f_b - f_a), 0, 1)`, easing maps `t` as in `README.md` T1 (`linear`, `ease-in`, `ease-out`, `ease-in-out`), and the parameter value is `v_a + (v_b - v_a) * p`, clamped to the parameter's range. Level conversions use `dbToLinear(db) = 10^(db / 20)` and `linearToDb(x) = 20 * log10(|x|)` (floored at `-120 dB` for `|x| <= 1e-6`). Exponential one-pole smoothing coefficient for time constant `tau_ms` is `c = exp(-1 / (max(0.0001, tau_ms / 1000) * sr))`.

## Effects

**[E4] Compressor (`compressor`).** Feed-forward stereo-linked peak compressor.
- Parameters: `thresholdDb` (−60..0, default −18), `ratio` (1..20, default 4), `attackMs` (0.1..200, default 10), `releaseMs` (10..1000, default 120), `kneeDb` (0..30, default 6), `makeupDb` (−12..24, default 0).
- Keyframable: `thresholdDb`, `ratio`, `makeupDb`.
- At each sample, `peak = max_c |x_c|`, envelope `env = c * env + (1 - c) * peak` using `attackMs` when `peak > env` else `releaseMs`. With `over = linearToDb(env) - thresholdDb`:
  - `over <= -kneeDb / 2`: `grDb = 0`
  - `-kneeDb / 2 < over < kneeDb / 2` (when `kneeDb > 0`): `grDb = ((1/ratio - 1) * (over + kneeDb/2)^2) / (2 * kneeDb)`
  - `over >= kneeDb / 2`: `grDb = (1/ratio - 1) * over`
- Output: `y_c = x_c * dbToLinear(grDb + makeupDb)`.

**[E5] Limiter (`limiter`).** Lookahead brickwall peak limiter.
- Parameters: `ceilingDb` (−24..0, default −1), `releaseMs` (10..500, default 50), `lookaheadMs` (0..10, default 2).
- Keyframable: `ceilingDb`.
- Lookahead circular delay of `L = round((lookaheadMs / 1000) * sr)` samples per channel. With `ceilLin = dbToLinear(ceilingDb)` and `peak = max_c |x_c|`, `target = peak > ceilLin ? ceilLin / (peak + 1e-12) : 1`. Instant attack (`gain = target` when `target < gain`), exponential release (`releaseMs`) otherwise. Delayed sample is multiplied by `gain` and hard-clamped to `[-ceilLin, ceilLin]`.

**[E6] Noise gate (`gate`).** Stereo-linked downward expander/gate with hold timer.
- Parameters: `thresholdDb` (−80..0, default −40), `ratio` (1..20, default 10), `attackMs` (0.1..100, default 5), `holdMs` (0..500, default 40), `releaseMs` (10..1000, default 150), `rangeDb` (−80..0, default −60).
- Keyframable: `thresholdDb`, `rangeDb`.
- Envelope `env` follows `peak` with `attackMs`/`releaseMs`. When `linearToDb(env) >= thresholdDb`, `holdRemaining = round((holdMs / 1000) * sr)` and `targetGain = 1`. While `holdRemaining > 0`, `holdRemaining` decrements and `targetGain = 1`. Otherwise `attDb = max(rangeDb, -(thresholdDb - linearToDb(env)) * (ratio - 1))` and `targetGain = dbToLinear(attDb)`. Gain smooths toward `targetGain` with `attackMs` (opening) / `releaseMs` (closing).

**[E7] De-esser (`de-esser`).** Split-band dynamic sibilance suppressor.
- Parameters: `frequencyHz` (2000..12000, default 6500), `q` (0.5..10, default 2.5), `thresholdDb` (−60..0, default −24), `maxReductionDb` (0..24, default 9), `attackMs` (0.1..50, default 2), `releaseMs` (10..300, default 60).
- Keyframable: `frequencyHz`, `thresholdDb`, `maxReductionDb`.
- Sidechain RBJ bandpass biquad at `(frequencyHz, q)` extracts sibilant peak across channels; envelope follows with `attackMs`/`releaseMs`. Reduction `redDb = clamp(linearToDb(env) - thresholdDb, 0, maxReductionDb)`, `cut = 1 - dbToLinear(-redDb)`. Each channel subtracts `cut * bandpass(x_c)` from `x_c`.

**[E8] Reverb (`reverb`).** Deterministic Schroeder / Freeverb-style stereo algorithmic reverb.
- Parameters: `roomSize` (0..1, default 0.45), `damping` (0..1, default 0.5), `preDelayMs` (0..120, default 15), `wet` (0..1, default 0.25), `dry` (0..1, default 1).
- Keyframable: `roomSize`, `damping`, `wet`, `dry`.
- Pre-delay of `round((preDelayMs / 1000) * sr)` samples feeds 4 parallel lowpass-damped comb filters with base lengths `[1116, 1188, 1277, 1356]` scaled by `sr / 44100` (plus stereo spread `round(23 * sr / 44100)` on odd channels), feedback `0.28 + 0.68 * roomSize`, damping `0.4 * damping`, summed into 2 series allpass filters of base lengths `[556, 441]` (gain 0.5). Output: `dry * x_c + wet * diffused`.

**[E9] Noise reduction (`noise-reduction`).** Deterministic band-limited adaptive noise suppressor.
- Parameters: `amount` (0..1, default 0.5), `floorDb` (−80..−12, default −48), `highPassHz` (20..500, default 80), `lowPassHz` (4000..20000, default 14000).
- Keyframable: `amount`, `floorDb`, `highPassHz`, `lowPassHz`.
- RBJ high-pass (`highPassHz > 20.5`, Q = 0.707) and low-pass (`lowPassHz < 19950`, Q = 0.707) biquads filter each channel. Stereo-linked envelope (10 ms attack, 80 ms release) drives a quadratic soft-knee attenuator below `floorDb + 12 dB`: `t = clamp((floorDb + 12 - envDb) / 24, 0, 1)`, `gain = dbToLinear(-36 * amount * t^2)`.

**[E10] Parametric EQ (`parametric-eq`).** Multi-band RBJ biquad equalizer.
- Parameters: `outputGainDb` (−24..24, default 0), `bands` (1..8 entries of `{ id?, enabled, type, frequencyHz, gainDb, q }`, where `type` is `peaking`, `low-shelf`, `high-shelf`, `high-pass`, `low-pass`, or `notch`, `frequencyHz` in 20..20000, `gainDb` in −24..24, `q` in 0.1..18).
- Keyframable: `outputGainDb`, `band.<index>.gainDb`, `band.<index>.frequencyHz`.
- Enabled bands run in series in Direct Form II Transposed using standard RBJ Audio EQ Cookbook coefficients, followed by `dbToLinear(outputGainDb)`.

## Sample-accurate sound clip edges

**[E11] Sample-edge fields.** A `video` or `audio` item may carry:
- `audioSampleRate`: integer 8000..384000 (default 48000).
- `audioSourceStartSamples`, `audioSourceEndSamples`: non-negative integers overriding frame-based `sourceStart / sourceFps` and `sourceEnd / sourceFps` as `samples / audioSampleRate`.
- `audioStartOffsetSamples`, `audioEndOffsetSamples`: signed integer sub-frame timeline edge offsets scaled by `outputSampleRate / audioSampleRate` and applied to `round((from / fps) * outputSampleRate)`.

## Worked values

**[E12] Reference checks (48 kHz, 30 fps).**

| Case | Input | Settings | Expected output |
| --- | --- | --- | --- |
| Bypass | 440 Hz sine, amp 0.4 | `compressor` with `enabled: false` | Bit-identical to input |
| Limiter ceiling | 1000 Hz sine, amp 1.5 | `ceilingDb: -3`, `lookaheadMs: 2` | Peak `<= 0.70795` (`10^(-3/20)`) |
| Compressor static gain | Steady envelope at −6 dBFS | `thresholdDb: -18`, `ratio: 4`, `kneeDb: 0`, `makeupDb: 0` | `grDb = (0.25 - 1) * 12 = -9.0 dB` (`gain = 0.35481`) |
| Parametric EQ peak | 1000 Hz sine, amp 0.25 | 1 peaking band at 1000 Hz, `+6 dB`, Q = 1.5 | Steady-state RMS ratio `≈ 1.995` (`+6 dB`) |
| Keyframe midpoint | Linear `wet` 0 at frame 0 → 1 at frame 30 | Sample 24000 (0.5 s = frame 15) | `wet = 0.5` |
| Sample-accurate start | `from: 10`, `audioSampleRate: 48000`, `audioStartOffsetSamples: 120` | 30 fps, 48 kHz output | `startSample = 16000 + 120 = 16120` |
| Sample-accurate source | `audioSampleRate: 48000`, `audioSourceStartSamples: 240`, `audioSourceEndSamples: 48240` | Any `sourceFps` | `sourceStartSec = 0.005`, `sourceEndSec = 1.005` |
