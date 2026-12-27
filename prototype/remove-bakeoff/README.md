# Remove bake-off

Phase 0 of the editor plan: today's LaMa against the two strongest other models, on quality, speed and size. Throwaway.

```
swiftc -O person.swift -o person && ./person <photos> <masks>
uv run --with pillow --with numpy python scenes.py <photos> <masks> <scenes>
uv run --with pillow --with numpy python cover.py <photos> <masks> <scenes>
uv run --with onnxruntime --with pillow --with numpy python lama.py <scenes> <model.onnx>
python diffusion.py <objectclear|rorem> <scenes> <weights> <code>
uv run --with pillow --with numpy python score.py <scenes> lama [other…]
```

Each scene folder holds `image.png` and `mask.png`; a model writes `<name>.png` beside them. 18 scenes hide background we know behind a
pasted subject (`covered.png`); 12 remove a real subject and are judged by eye. The pasted subject matters: ObjectClear is shown the
whole photo, so without it the model could copy the answer.

2026-12-26, M2 Max, one run each:

| | LaMa (today) | ObjectClear | RORem |
|---|---|---|---|
| Detail given back, full size | 25 % | 24 % | 22 % |
| Detail given back, at 512 px | 53 % | 58 % | 48 % |
| Average distance from the hidden background (ΔE) | 7.6 | 8.7 | 9.4 |
| Seconds a scene | 2 (processor) | about 20 to 30 (graphics) | about 31 (graphics) |
| Memory held | not measured | 11 to 15 GB half precision, 18 GB full | up to 12 GB |

The numbers do not separate them: a believable fill need not match what was hidden. By eye, on the 12 real removals, ObjectClear is best:
no ghosts, and the only one that takes the shadow too. It invented a plant (24) and took a towel (18). RORem leaves shadows and smears
buildings. LaMa is fine on trees and water, and leaves ghosts and dark patches where a large subject stood.

ObjectClear at half precision overflowed in the last step of scene 09 and gave a black picture; `--full` fixed it. Check for that.
