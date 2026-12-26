# Remove bake-off

Phase 0 of the editor plan: today's LaMa against the two strongest other models, on quality, speed and size. Throwaway.

```
swiftc -O person.swift -o person && ./person <photos> <masks>
uv run --with pillow --with numpy python scenes.py <photos> <masks> <scenes>
uv run --with onnxruntime --with pillow --with numpy python lama.py <scenes> <model.onnx>
uv run --with pillow --with numpy python score.py <scenes> lama [other…]
```

Each scene folder holds `image.png` and `mask.png`; another model writes `<name>.png` beside them. 18 scenes hide background we know, so
the fill can be measured; 12 remove a real subject and are judged by eye.

LaMa, 2026-12-26, M2 Max, processor only: about 1.9 s a scene; it gives back a median 25 % of the hidden detail (8 % to 61 %); it leaves
shadows, and large subjects stay as a ghost.
