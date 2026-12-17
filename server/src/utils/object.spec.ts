import { createHash } from 'node:crypto';
import { canonicalJson } from 'src/utils/object.js';

const sha256Hex = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

/**
 * Golden parity vectors shared with `frameleaf-desktop` (`serde_json_canonicalizer::to_string`).
 * Keep these payloads and expected canonical JSON / SHA-256 digests identical across TS and Rust.
 */
const GOLDEN_VECTORS: Array<{
  name: string;
  input: unknown;
  expectedJson: string;
  expectedSha256: string;
}> = [
  {
    name: 'sorted nested keys, primitives, arrays, and undefined omission',
    input: {
      z: true,
      a: 1,
      m: [null, false, 0, -0, 0.5, { d: 'text', b: 'line\n"quoted"' }],
      omit: undefined,
      nested: { b: 'café 日本語', a: 1280 },
    },
    expectedJson: String.raw`{"a":1,"m":[null,false,0,0,0.5,{"b":"line\n\"quoted\"","d":"text"}],"nested":{"a":1280,"b":"café 日本語"},"z":true}`,
    expectedSha256: '2c8ed27dec85443ca020c0cc7c09716559489eb164f7d0696e360d3f54535a98',
  },
  {
    name: 'v1 model identity payload',
    input: {
      protocolVersion: 1,
      entries: {
        ocr: {
          detection: { modelName: 'PP-OCRv6_small', options: { maxResolution: 1280, minScore: 0.5 } },
          recognition: { modelName: 'PP-OCRv6_small', options: { minScore: 0.8 } },
        },
      },
      models: [
        {
          name: 'PP-OCRv6_small',
          task: 'ocr',
          type: 'detection',
          artifacts: { 'detection/model.onnx': 'a'.repeat(64) },
        },
      ],
      preprocessingSha256: 'b'.repeat(64),
    },
    expectedJson:
      '{"entries":{"ocr":{"detection":{"modelName":"PP-OCRv6_small","options":{"maxResolution":1280,"minScore":0.5}},"recognition":{"modelName":"PP-OCRv6_small","options":{"minScore":0.8}}}},"models":[{"artifacts":{"detection/model.onnx":"' +
      'a'.repeat(64) +
      '"},"name":"PP-OCRv6_small","task":"ocr","type":"detection"}],"preprocessingSha256":"' +
      'b'.repeat(64) +
      '","protocolVersion":1}',
    expectedSha256: '630940e01f7e4104c20dadf74f0fa1e3b64d17508f0641d82e6a3bed49f05111',
  },
  {
    name: 'v3 decoupled model identity payload',
    input: {
      protocolVersion: 3,
      workload: 'description',
      models: [
        {
          name: 'Qwen3.5-4B',
          task: 'image-enrichment',
          type: 'visual',
          artifacts: {
            'visual/mmproj.gguf': 'c'.repeat(64),
            'visual/model.gguf': 'd'.repeat(64),
          },
        },
      ],
      preprocessingSha256: 'e'.repeat(64),
    },
    expectedJson:
      '{"models":[{"artifacts":{"visual/mmproj.gguf":"' +
      'c'.repeat(64) +
      '","visual/model.gguf":"' +
      'd'.repeat(64) +
      '"},"name":"Qwen3.5-4B","task":"image-enrichment","type":"visual"}],"preprocessingSha256":"' +
      'e'.repeat(64) +
      '","protocolVersion":3,"workload":"description"}',
    expectedSha256: '979bd9c7961fc775f8e0ff029ab97e87e8a9b751c99a7a66d8682758b50fa22e',
  },
];

describe('canonicalJson (TS <-> Rust parity)', () => {
  it.each(GOLDEN_VECTORS)(
    'matches golden RFC 8785 canonical JSON and SHA-256 for $name',
    ({ input, expectedJson, expectedSha256 }) => {
      const actualJson = canonicalJson(input);
      expect(actualJson).toBe(expectedJson);
      expect(sha256Hex(actualJson)).toBe(expectedSha256);
    },
  );

  it('produces identical output regardless of property insertion order', () => {
    const first = canonicalJson({
      protocolVersion: 3,
      models: [{ type: 'visual', name: 'ViT-L-16-SigLIP2-384__webli', task: 'clip', artifacts: { b: '2', a: '1' } }],
      entries: { clip: { visual: { modelName: 'ViT-L-16-SigLIP2-384__webli', options: { b: 2, a: 1 } } } },
      preprocessingSha256: 'f'.repeat(64),
    });
    const second = canonicalJson({
      preprocessingSha256: 'f'.repeat(64),
      entries: { clip: { visual: { options: { a: 1, b: 2 }, modelName: 'ViT-L-16-SigLIP2-384__webli' } } },
      models: [{ artifacts: { a: '1', b: '2' }, task: 'clip', name: 'ViT-L-16-SigLIP2-384__webli', type: 'visual' }],
      protocolVersion: 3,
    });
    expect(first).toBe(second);
    expect(sha256Hex(first)).toBe(sha256Hex(second));
  });
});
