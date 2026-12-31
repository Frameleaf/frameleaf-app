# Grade nodes: serial, parallel and layer mixers (FL-1620)

**Status: native-app contract.** This page specifies how Studio evaluates a visual item's `gradeNodes` list: serial grade nodes, parallel mixers, layer mixers and per-node key/opacity. It is a clean-room specification of behaviour and contains no engine source text.

The companion goldens are `goldens/grade-nodes.json`, generated and checked by `../tools/grade-nodes-goldens.mjs` and `../tools/grade-nodes-goldens.test.mjs`.

## Rules

**[G1] Placement and node kinds.** Any visual item (`video`, `image`, `text`, `shape`, `composition`, `adjustment`) may carry an optional `gradeNodes` array of at most 32 nodes. An item's `gradeNodes` run in array order immediately after the item's `effects` stack and before its masks and layer compositing (`layers.md`, L2). Each node has `id`, `kind` (`serial`, `parallel` or `layer`), `enabled`, optional `label` and optional `key` (a number in 0 .. 1, defaulting to 1).

- A `serial` node carries `effects`, an ordered list of item effect entries.
- A `parallel` or `layer` mixer node carries `branches`, an ordered list of 1 to 8 branches. Each branch has `id`, `enabled`, optional `label`, optional `key` (in 0 .. 1, defaulting to 1), optional `blendMode` (one of the ten modes of G5, defaulting to `normal`; used by `layer` mixers and ignored by `parallel` mixers) and `nodes` (an ordered list of up to 32 grade nodes).
- Nesting depth is bounded to 4 levels (top-level nodes are depth 0; branches of a depth-d mixer hold nodes at depth d + 1; any mixer at depth 4 or deeper passes its input through unchanged).

**[G2] Serial node and per-node key.** Let I be the node's input frame (straight RGBA) and k = clamp(key, 0, 1). If `enabled` is false, k = 0, or `effects` has no enabled entries, the output is I unchanged. Otherwise, the enabled entries of `effects` run in array order on I under the rules of `README.md` [C1]–[C9] to produce O, and the node outputs:

```
out.rgb = RANGE(mix(I.rgb, O.rgb, k))
out.a   = clamp(mix(I.a, O.a, k), 0, 1)
```

When k = 1, the serial node is identical to appending its enabled effects to the item's effect stack.

**[G3] Parallel mixer.** Let I be the mixer's input frame, k = clamp(key, 0, 1), and let B_1, ..., B_N be the enabled branches in array order. If `enabled` is false, N = 0, or k = 0, the output is I unchanged.

Every enabled branch receives the **same** input frame I independently. Branch i evaluates its `nodes` list on I to produce frame O_i, mixes that result with I by its branch key k_i = clamp(branch_i.key, 0, 1):

```
M_i = mix(I, O_i, k_i)
```

and the parallel mixer forms the equal average across all N enabled branches, then applies the mixer's own key k:

```
A   = (1 / N) · Σ_{i=1..N} M_i
out.rgb = RANGE(mix(I.rgb, A.rgb, k))
out.a   = clamp(mix(I.a, A.a, k), 0, 1)
```

Equal branch weights ensure no branch overwrites another, matching DaVinci Resolve's Parallel Mixer semantics. An enabled branch with no enabled nodes produces O_i = I and still counts toward N.

**[G4] Layer mixer.** Let I be the mixer's input frame, k = clamp(key, 0, 1), and let B_1, ..., B_N be the enabled branches in array order. If `enabled` is false, N = 0, or k = 0, the output is I unchanged.

Every enabled branch receives the **same** input frame I independently. Start with running composite C_0 = I. For i = 1 .. N in array order (so later branches have higher priority, matching DaVinci Resolve's Layer Mixer):

1. Evaluate branch i's `nodes` list on I to produce O_i.
2. Compute the blended RGB colour P_i = BLEND(C_{i-1}.rgb, O_i.rgb, branch_i.blendMode) using G5 and G7.
3. Mix with branch key k_i = clamp(branch_i.key, 0, 1):
   ```
   C_i.rgb = RANGE(mix(C_{i-1}.rgb, P_i, k_i))
   C_i.a   = clamp(mix(C_{i-1}.a, O_i.a, k_i), 0, 1)
   ```

After the last enabled branch, apply the mixer's own key k:

```
out.rgb = RANGE(mix(I.rgb, C_N.rgb, k))
out.a   = clamp(mix(I.a, C_N.a, k), 0, 1)
```

**[G5] Layer blend modes.** For destination channel d and source channel s, `BLEND(d, s, mode)` is evaluated per RGB channel:

| Mode | Channel formula |
| --- | --- |
| `normal` | s |
| `multiply` | d · s |
| `screen` | d + s − d · s |
| `overlay` | 2·d·s if d ≤ 0.5; else 1 − 2(1 − d)(1 − s) |
| `soft-light` | d − (1 − 2s)·d·(1 − d) if s ≤ 0.5; else d + (2s − 1)(√max(d, 0) − d) |
| `hard-light` | 2·d·s if s ≤ 0.5; else 1 − 2(1 − d)(1 − s) |
| `darken` | min(d, s) |
| `lighten` | max(d, s) |
| `difference` | \|d − s\| |
| `add` | d + s |

An absent or unrecognised `blendMode` is treated as `normal`.

**[G6] Alpha.** Grade nodes operate on straight (non-premultiplied) RGBA throughout. Every key mix and parallel average interpolates alpha linearly alongside RGB and clamps alpha to [0, 1]. Opaque frames stay opaque (a = 1); fully transparent pixels stay transparent (a = 0).

**[G7] SDR and linear HDR domains.**

- In an **SDR** project, `RANGE(c)` clamps each RGB channel to [0, 1], and every blend mode in G5 operates directly on the sRGB-encoded values.
- In a **linear HDR** project (`hdr.md`), `RANGE(c)` clamps each RGB channel to [−65504, 65504].
  - Key mixes (G2), parallel averages (G3), and `normal` and `add` layer blends operate directly in linear light.
  - The other eight layer blend modes (`multiply`, `screen`, `overlay`, `soft-light`, `hard-light`, `darken`, `lighten`, `difference`) follow the `GRADE` rule of `README.md` [C4]: encode both inputs with the odd extended sRGB curve `SRGB` (`hdr.md`, H5), evaluate the channel formula of G5, and decode with `SRGB⁻¹`.
  - If any enabled leaf effect anywhere inside an enabled grade node or enabled branch is not among the linear-HDR effects of [C4], the renderer refuses the frame (`HdrRenderUnavailableError`) and a native client must refuse too without substituting an SDR render.

**[G8] Disabled nodes, empty branches and depth bounds.** A disabled node (`enabled: false`) or disabled branch is skipped completely (and its effects are not checked for HDR refusal). A branch with an empty `nodes` list (or only disabled nodes) evaluates to the mixer's input frame I. A mixer nested beyond depth 4 passes its input through unchanged.

**[G9] Goldens.** `goldens/grade-nodes.json` stores an 8 × 6 SDR input and an 8 × 6 linear HDR input (with highlights above reference white and a negative wide-gamut channel) and covers: serial nodes with full/partial/zero/disabled keys; parallel mixers with 2 and 3 branches, asymmetric keys, disabled branches and mixer keys; layer mixers for all ten blend modes, priority order and partial keys; nested parallel-in-layer and layer-in-parallel graphs; and linear HDR cases including an HDR refusal when an unsupported effect sits inside an enabled branch. Outputs are straight-alpha binary16 RGBA buffers compared with the `compareCase` rule of `README.md`.

**[G10] Native rule.** A native client that cannot evaluate `gradeNodes` must refuse to export a graph in which any item carries enabled `gradeNodes`, and must preserve `gradeNodes` unchanged on every edit.
