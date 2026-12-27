"""The text half of a search model, made small enough for a phone.

A phone with a copy of the smart search index can rank photos itself, but the words must be converted by the same
model. `prepare_phone_model` writes that model once, at half precision, as four files:

- ``model.data``: the weights, one after another, large ones as float16.
- ``model.onnx``: the graph for ONNX Runtime (Android). Its weights are in ``model.data``.
- ``config.json``: the shape of the network and where each weight is, for an app that runs it itself (iPhone).
- ``tokenizer.json``: how words are split, as published with the model.

Half precision keeps the same nearest photos; 8-bit weights did not (docs/plan/on-phone-search.md in the iPhone app).
"""

from __future__ import annotations

import hashlib
import json
import shutil
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any, BinaryIO

import numpy as np
import onnx
from filelock import FileLock
from onnx import GraphProto, NodeProto, TensorProto, helper, numpy_helper

from frameleaf_ml.config import clean_name, log, settings
from frameleaf_ml.models.base import ModelUnavailableError
from frameleaf_ml.models.clip.textual import OpenClipTextualEncoder

# Small enough for a phone, and checked there against the full-size model. The apps split words themselves, so a model
# with another kind of tokenizer needs work in both apps before it is added.
PHONE_MODELS = frozenset({"ViT-B-32__openai", "ViT-B-16-SigLIP-384__webli"})
PHONE_FILES = ("config.json", "tokenizer.json", "model.onnx", "model.data")
# Part of what is kept, so files written by an older release are made again.
_FORMAT = 1
_LAYER_WEIGHTS = ("attention.in.weight", "mlp.in.weight", "mlp.out.weight")
_RENAMED = {
    "ln_1.weight": "norm1.weight",
    "ln_1.bias": "norm1.bias",
    "attn.in_proj_bias": "attention.in.bias",
    "attn.out_proj.weight": "attention.out.weight",
    "attn.out_proj.bias": "attention.out.bias",
    "ln_2.weight": "norm2.weight",
    "ln_2.bias": "norm2.bias",
    "mlp.c_fc.bias": "mlp.in.bias",
    "mlp.c_proj.bias": "mlp.out.bias",
    "token_embedding.weight": "tokens",
    "ln_final.weight": "norm.weight",
    "ln_final.bias": "norm.bias",
    "text_projection": "projection.weight",
    "text_projection.weight": "projection.weight",
    "text_projection.bias": "projection.bias",
}


class PhoneModelError(ModelUnavailableError):
    """This model has no version for phones."""


def _weight_names(graph: GraphProto) -> dict[str, str]:
    """What each weight of a published text model is. The export names the transposed ones only by number."""
    names: dict[str, str] = {}
    weights = {item.name: list(item.dims) for item in graph.initializer}
    for name in weights:
        plain = name.removeprefix("text.")
        layer = ""
        if plain.startswith("transformer.resblocks."):
            number, plain = plain.removeprefix("transformer.resblocks.").split(".", 1)
            layer = f"{number}."
        if plain in _RENAMED:
            names[name] = layer + _RENAMED[plain]
    # Numbered weights appear in the order they are used: positions, then three per layer.
    numbered = [
        name for node in graph.node for name in node.input if name in weights and name not in names and weights[name]
    ]
    if not numbered or len(set(numbered)) != len(numbered) or (len(numbered) - 1) % len(_LAYER_WEIGHTS):
        raise PhoneModelError("its weights are not laid out as expected")
    names[numbered[0]] = "positions"
    for index, name in enumerate(numbered[1:]):
        names[name] = f"{index // len(_LAYER_WEIGHTS)}.{_LAYER_WEIGHTS[index % len(_LAYER_WEIGHTS)]}"
    return names


def _network(graph: GraphProto, names: dict[str, str], text_cfg: dict[str, Any]) -> dict[str, Any]:
    """The network an app has to run, refused unless its weights have exactly the expected shapes."""
    shapes = {names[item.name]: tuple(item.dims) for item in graph.initializer if item.name in names}
    operations = [node.op_type for node in graph.node]
    context, width = shapes["positions"]
    layers = operations.count("Erf")
    expected: dict[str, tuple[int, ...]] = {
        "positions": (context, width),
        "tokens": (shapes["tokens"][0], width),
        "norm.weight": (width,),
        "norm.bias": (width,),
        "projection.weight": (width, width),
    }
    if "projection.bias" in shapes:
        expected["projection.bias"] = (width,)
    for layer in range(layers):
        hidden = 4 * width
        for name, shape in {
            "norm1.weight": (width,),
            "norm1.bias": (width,),
            "attention.in.weight": (width, 3 * width),
            "attention.in.bias": (3 * width,),
            "attention.out.weight": (width, width),
            "attention.out.bias": (width,),
            "norm2.weight": (width,),
            "norm2.bias": (width,),
            "mlp.in.weight": (width, hidden),
            "mlp.in.bias": (hidden,),
            "mlp.out.weight": (hidden, width),
            "mlp.out.bias": (width,),
        }.items():
            expected[f"{layer}.{name}"] = shape
    if shapes != expected or operations.count("Softmax") != layers:
        raise PhoneModelError("its weights are not laid out as expected")
    epsilon = {
        attribute.f
        for node in graph.node
        if node.op_type == "LayerNormalization"
        for attribute in node.attribute
        if attribute.name == "epsilon"
    }
    if len(epsilon) != 1:
        raise PhoneModelError("its layers are not all alike")
    return {
        "context": context,
        "width": width,
        "heads": int(text_cfg["heads"]),
        "layers": layers,
        "epsilon": epsilon.pop(),
        # Each word sees only the ones before it, and the last word carries the meaning. Else every position is seen
        # and the last one carries it, padding included.
        "causal": not text_cfg.get("no_causal_mask", False),
        # The last step is a linear layer, whose weight is one row per output, or a plain matrix, one row per input.
        "linearProjection": "projection.bias" in shapes,
    }


def _write_weights(graph: GraphProto, names: dict[str, str], out: BinaryIO) -> dict[str, Any]:
    """Move every named weight to `out`, the large ones at half precision, and say where each is."""
    kept: dict[str, Any] = {}
    for item in graph.initializer:
        if item.name not in names:
            continue
        values = numpy_helper.to_array(item)
        # Norms and biases are a thousandth of the size and stay as they are.
        half = values.ndim > 1
        if half:
            values = values.astype(np.float16)
            if not np.isfinite(values).all():
                raise PhoneModelError("a weight does not fit in half precision")
            item.name += "/half"
        data = values.astype("<f2" if half else "<f4").tobytes()
        out.write(b"\0" * (-out.tell() % 64))
        offset = out.tell()
        out.write(data)
        kept[names[item.name.removesuffix("/half")]] = {"offset": offset, "shape": list(values.shape), "half": half}
        item.data_type = TensorProto.FLOAT16 if half else TensorProto.FLOAT
        item.ClearField("raw_data")
        item.ClearField("float_data")
        item.data_location = TensorProto.EXTERNAL
        for key, value in (("location", "model.data"), ("offset", offset), ("length", len(data))):
            item.external_data.add(key=key, value=str(value))
    return kept


def _widen(graph: GraphProto) -> None:
    """Turn half precision weights back to full just before each is used, so few are in memory at full size at once."""
    half = {
        item.name.removesuffix("/half")
        for item in graph.initializer
        if item.name.endswith("/half") and item.data_type == TensorProto.FLOAT16
    }
    nodes: list[NodeProto] = []
    widened: set[str] = set()
    for original in graph.node:
        node = NodeProto()
        node.CopyFrom(original)
        if node.op_type == "Gather" and node.input[0] in half:
            # Only the rows of the words, not the whole vocabulary.
            output = node.output[0]
            node.input[0] += "/half"
            node.output[0] = f"{output}/half"
            nodes += [node, helper.make_node("Cast", [f"{output}/half"], [output], to=TensorProto.FLOAT)]
            continue
        for name in node.input:
            if name in half and name not in widened:
                widened.add(name)
                nodes.append(helper.make_node("Cast", [f"{name}/half"], [name], to=TensorProto.FLOAT))
        nodes.append(node)
    del graph.node[:]
    graph.node.extend(nodes)
    del graph.value_info[:]


def _write(source: OpenClipTextualEncoder, folder: Path) -> None:
    model = onnx.load(source.model_path)
    text_cfg = source.text_cfg
    names = _weight_names(model.graph)
    network = _network(model.graph, names, text_cfg)
    with (folder / "model.data").open("wb") as out:
        weights = _write_weights(model.graph, names, out)
    _widen(model.graph)
    (folder / "model.onnx").write_bytes(model.SerializeToString())
    del model
    onnx.checker.check_model(folder / "model.onnx")

    shutil.copyfile(source.tokenizer_file_path, folder / "tokenizer.json")
    tokenizer_kwargs = text_cfg.get("tokenizer_kwargs")
    padding = str(source.tokenizer_cfg["pad_token"])
    (folder / "config.json").write_text(
        json.dumps(
            {
                "format": _FORMAT,
                **network,
                "padding": padding,
                "canonicalize": isinstance(tokenizer_kwargs, dict) and tokenizer_kwargs.get("clean") == "canonicalize",
                "weights": weights,
            }
        ),
        encoding="utf-8",
    )


def phone_model_folder(model_name: str) -> Path:
    return settings.cache_folder / "phone-search" / clean_name(model_name)


def prepare_phone_model(model_name: str) -> list[dict[str, Any]]:
    """Write a model's phone files unless they are there, and list them with their sizes and SHA-256."""
    if model_name not in PHONE_MODELS:
        raise PhoneModelError(f"'{model_name}' has no version for phones")
    source = OpenClipTextualEncoder(model_name)
    source.download()
    info = source.model_path.stat()
    made_from = [_FORMAT, info.st_size, info.st_mtime_ns]
    folder = phone_model_folder(model_name)
    receipt = folder / "files.json"
    folder.parent.mkdir(parents=True, exist_ok=True)
    with FileLock(str(folder.with_name(f".{folder.name}.lock"))):
        try:
            kept = json.loads(receipt.read_text(encoding="utf-8"))
            if kept["from"] == made_from and all(
                (folder / file["name"]).stat().st_size == file["size"] for file in kept["files"]
            ):
                files: list[dict[str, Any]] = kept["files"]
                return files
        except (OSError, ValueError, KeyError, TypeError):
            pass  # not made yet, or not completely
        # Left by a worker that was stopped part-way.
        for left in folder.parent.glob(f".{folder.name}-*"):
            shutil.rmtree(left, ignore_errors=True)
        log.info(f"Preparing search model '{model_name}' for phones")
        with TemporaryDirectory(prefix=f".{folder.name}-", dir=folder.parent) as temporary:
            made = Path(temporary) / "made"
            made.mkdir()
            _write(source, made)
            files = []
            for name in PHONE_FILES:
                with (made / name).open("rb") as stream:
                    digest = hashlib.file_digest(stream, "sha256").hexdigest()
                files.append({"name": name, "size": (made / name).stat().st_size, "sha256": digest})
            (made / "files.json").write_text(json.dumps({"from": made_from, "files": files}), encoding="utf-8")
            if folder.exists():
                shutil.rmtree(folder)
            made.rename(folder)
        return files
