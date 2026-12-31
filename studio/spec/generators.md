# Studio timeline generators (FL-1621)

Generated clips placed on a Studio timeline are `shape` items (`shapeType: "rectangle"`) carrying `generator`:

| `generator`     | Visual                                                        | Audio (48 kHz stereo)                                           |
| --------------- | ------------------------------------------------------------- | --------------------------------------------------------------- |
| `bars-and-tone` | SMPTE RP 219 / NTSC 75% colour bars                           | Continuous 1 kHz sine wave at −20 dBFS (peak amplitude `0.1`)   |
| `gradient`      | Linear gradient (`fillType: "linear"`, start/end/angle)       | Silence                                                         |
| `countdown`     | Broadcast countdown leader with clock sweep and numeral       | 1-frame 1 kHz sine pip at −20 dBFS on the first frame of each s |
| `slug`          | Solid black (`#000000`)                                       | Silence                                                         |

Generators are stored in the project graph without external media (`mediaId` is absent). Preview, client-side export, and the bundled render worker all render the same geometry and synthesize the same deterministic audio.

---

## G1. SMPTE bars (`bars-and-tone`)

The item's rectangle `[0, 1] × [0, 1]` is partitioned into three horizontal bands:

1. **Top band** `y ∈ [0, 0.67]`: seven equal-width (`1/7`) vertical bars, left to right:
   - 75% Gray `#c0c0c0`
   - 75% Yellow `#c0c000`
   - 75% Cyan `#00c0c0`
   - 75% Green `#00c000`
   - 75% Magenta `#c000c0`
   - 75% Red `#c00000`
   - 75% Blue `#0000c0`
2. **Castellation band** `y ∈ [0.67, 0.75]`: seven equal-width (`1/7`) vertical bars, left to right:
   - `#0000c0`, `#131313`, `#c000c0`, `#131313`, `#00c0c0`, `#131313`, `#c0c0c0`
3. **Bottom PLUGE band** `y ∈ [0.75, 1.00]`:
   - Left `5/7` split into four equal blocks (`5/28` each): `-I` `#00214c`, 100% White `#ffffff`, `+Q` `#32006a`, 7.5% Black `#131313`
   - Next `1/7` split into three equal PLUGE strips (`1/21` each): `-4%` `#090909`, `0%` `#131313`, `+4%` `#1d1d1d`
   - Rightmost `1/7`: 7.5% Black `#131313`

## G2. Colour gradient (`gradient`)

Rendered by the standard `shape` linear-gradient rule (`fillType: "linear"`, `gradientStartColor`, `gradientEndColor`, `gradientAngle`; see `layers.md`).

## G3. Countdown leader (`countdown`)

Given `relativeFrame = max(0, frame - item.from)`, `durationInFrames ≥ 1`, and `fps > 0`:

- `totalSeconds = max(1, ceil(durationInFrames / fps))`
- `elapsedSeconds = floor(relativeFrame / fps)`
- `displayNumber = max(1, totalSeconds - elapsedSeconds)`
- `sweepProgress = (relativeFrame - elapsedSeconds * fps) / fps ∈ [0, 1)`

Visual elements inside `(x, y, width, height)` with centre `(cx, cy)` and `m = min(width, height)`:

- Base fill `#333333`; swept clockwise wedge from `-π/2` to `-π/2 + 2π · sweepProgress` filled `#1f1f1f`, clipped to the item box.
- Horizontal and vertical crosshairs through `(cx, cy)` stroked `#808080`, width `max(1, 0.004 · m)`.
- Concentric rings centred at `(cx, cy)` of radii `0.42 · m` and `0.34 · m`, stroked `#d4d4d4`, width `max(1, 0.006 · m)`.
- Clock sweep arm from `(cx, cy)` to radius `0.42 · m` at angle `-π/2 + 2π · sweepProgress`, stroked `#ffffff`, width `max(1.5, 0.008 · m)`.
- Centred bold numeral `String(displayNumber)` in `#ffffff`, font size `max(12, round(0.42 · m))`.

## G4. Slug (`slug`)

Solid `#000000` filling the item's rectangle, with silence.

## G5. Audio synthesis

Synthesized in stereo (L = R) at `48000` Hz, `f = 1000` Hz, reference amplitude `A = 0.1` (−20 dBFS):

- **`bars-and-tone`**: for every sample index `n ≥ 0`, `s[n] = A · sin(2π · 1000 · n / 48000)`.
- **`countdown`**: `frameAtSample = floor((n / 48000) · fps)`, `fpsInt = max(1, round(fps))`. When `frameAtSample mod fpsInt == 0`, `s[n] = A · sin(2π · 1000 · n / 48000)`; otherwise `0`.
- **`gradient`**, **`slug`**: no audio segment is emitted.

Item volume, mute, fades, pan, EQ, and track/master gain apply identically to audio clips.
