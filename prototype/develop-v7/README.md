# Develop v7 prototype

Throwaway code for the stop-or-go test in the editor plan (phase 0). Nothing in the product uses it.
It draws exposure, local tone, one selection with its own curve, and halation, on four platforms, from one definition.

- `reference.mjs` is the definition in JavaScript. `rust/main.rs` is the same maths, to compare speed and memory.
- `shaders/*.frag` are GLSL ES 3.00, used unchanged by the web (`web.mjs`) and Android (`android/Bench.java`).
- `pipeline.metal` is the same maths for iPhone (`metal.swift` runs it on a Mac or in the simulator).
- `fixtures.mjs` writes the ten inputs; `compare.mjs` measures every output against the reference.

## Definition

Pixels are linear light, Display P3, 1.0 is SDR white; HDR goes above. `Y` uses the P3 weights.

1. **Grid.** An exact area average of the photo, 512 cells on the longer side. Everything that looks at a neighbourhood
   works on this grid, so a preview and a full-size save read the same values, and a save can run in strips.
2. **Base.** `L = log2(max(Y, 2^-12))` on the grid. Self-guided filter, box radius 16 cells (only cells inside the photo count),
   `eps = 0.16`: `a = var / (var + eps)`, `b = mean (1 - a)`, both box-averaged again. It doesn't depend on exposure.
3. **Exposure** `ev`, then **local tone** `s` (-1 to 1): `l = log2(max(Y, 2^-12))`, `B = a l + b` with `a`, `b` read bilinearly from the
   grid; `out = pivot + (B + ev - pivot)(1 - 0.5 s) + (l - B)(1 + 0.3 s)`, `pivot = log2(0.18)`. All channels are multiplied by `2^(out - l)`.
4. **Selection.** Channels are encoded with the sRGB curve, put through a 1,024-entry table up to 1.0 (what is above 1.0 is added back),
   and mixed by the selection's weight and mask (bilinear), still encoded.
5. **Halation** `h` (0 to 1): `s(Y) = smoothstep(0.6, 1, Y) min(Y, 4)` after exposure. On the grid, a Gaussian of `s`, 6 cells, cut at 18, read
   bilinearly. Only what spills past the light itself is added, in linear light: `max(0, blurred - s(pixel)) h (1, 0.25, 0.05)`. Without the
   subtraction a bright sky turns pink all over.
6. **Output.** SDR is clipped to 0 to 1 and encoded; HDR stays linear.
