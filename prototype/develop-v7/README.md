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

## Save time on a small server (nas/)

2026-12-27, i9-14900K held to its efficiency cores (Gracemont, the N100's design, at 4.4 GHz; an N100 runs at 3.4 GHz or less), inside the
server's own image. Middle of three runs, seconds:

| | Open | Draw | Write HDR | Write copy and preview | Total |
|---|---|---|---|---|---|
| 12 MP, 4 cores | 0.1 | 0.7 | | 0.2 | 0.9 |
| 12 MP, 2 cores | 0.1 | 1.1 | | 0.2 | 1.4 |
| 48 MP HDR, 4 cores | 3.1 | 1.3 | 5.5 | 0.6 | 10.5 |
| 48 MP HDR, 2 cores | 3.9 | 2.4 | 7.5 | 0.6 | 14.4 |

Only three effects and one selection; no HEIC, RAW, database or slow disk. Memory is the problem, not time: the drawing holds 1.1 GB at 48 MP,
opening a 48 MP HDR JPEG needs a budget between 3 and 4 GB, writing one between 2 and 3 GB, and the server's image worker allows 1 GB. With 2 GB
the whole save was killed. The HDR writer also refused an 8,653-pixel-wide picture and accepted 8,064.

## Low version: a 48 MP HDR save inside 1 GB (rust/low.rs, rust/strips.cc)

Reads the photo in strips of 128 rows, twice (measure, then draw), and writes the JPEG and its gain map as it goes. `engine.rs` holds the
drawing, shared with `main.rs`. 2026-12-27, 8,064 x 6,048 HDR JPEG, M2 Max:

| | Time | Most memory | Highlights against the exact picture, 99 % under |
|---|---|---|---|
| Whole photo, the library's reader and writer | 2.6 s | 2,856 MB | 0.071 stops |
| Strips | 3.7 s | 112 MB | 0.051 stops |

Build (macOS): `clang++ -std=c++17 -O2 -I/opt/homebrew/include -c rust/strips.cc -o strips.o`, then `rustc --edition 2021 -O -C target-cpu=native
rust/low.rs -C link-arg=strips.o -L /opt/homebrew/lib -l uhdr -l jpeg -l c++ -o low`. Upright Display P3 JPEGs only: HEIC, rotation and other
colour spaces are not done. Photos wider or taller than 8,192 are refused by libultrahdr itself (a build setting), not for memory.

## High version: drawn on a graphics card (high.mjs)

`low.rs` still reads and writes; a private browser draws each strip with the shaders of `web.mjs`, the way Frameleaf Desktop already runs Studio
exports on Windows, macOS and Linux. The saved files match the low version's: average and 99 % both 0.0000 stops. Same photo, M2 Max:

| | One pass of drawing | Ten passes (nearer a full recipe) |
|---|---|---|
| Low (strips on the processor) | 3.7 s | 7.6 s |
| High (graphics card) | 6.3 s, 0.5 s of it on the card | 6.1 s, 0.5 s of it on the card |

Start the browser directly. Driven through its debugging port the same save took 30 s, because every request is copied.

Chrome's software Vulkan renderer (no graphics card) gives the same file too. Not run on a Windows or Linux PC, or on a real NVIDIA, AMD or Intel card.
`server/src/utils/develop-tier.ts` picks the version and falls back; nothing calls it yet, because the server does not draw version 7 yet.
