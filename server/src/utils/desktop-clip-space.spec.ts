import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findDesktopClipSpace, parseDesktopClipSpaces } from 'src/utils/desktop-clip-space.js';
import { parseDesktopModelCatalogue } from 'src/utils/desktop-model-catalogue.js';
import { canonicalJson } from 'src/utils/object.js';

const cachedModels = parseDesktopModelCatalogue(
  JSON.parse(readFileSync(join(process.cwd(), 'resources/desktop/model-catalogue.json'), 'utf8')),
);
const cachedRaw = JSON.parse(readFileSync(join(process.cwd(), 'resources/desktop/model-spaces.json'), 'utf8')) as {
  schemaVersion: number;
  epoch: number;
  spaces: { spaceKey: string; visualModelKey: string; textModelKeys: string[] }[];
};
const models = () => cachedModels;
const raw = () => structuredClone(cachedRaw);
const key = (space: { visualModelKey: string; textModelKeys: string[] }) =>
  `clip-space:${createHash('sha256')
    .update(canonicalJson({ visualModelKey: space.visualModelKey, textModelKeys: [...space.textModelKeys].sort() }))
    .digest('hex')}`;
it('preserves all prior spaces when adding the corrected CPU producer group', () => {
  const catalogue = models();
  const spaces = parseDesktopClipSpaces(raw(), catalogue);
  expect(spaces.epoch).toBe(28);
  expect(spaces.spaces).toHaveLength(124);
  expect(
    createHash('sha256')
      .update(canonicalJson(spaces.spaces.slice(0, 5)))
      .digest('hex'),
  ).toBe('26cb31a9eb7563c2193c5a044b378dfded2016735f7497ffce0c6925d1cf536c');
  const current = catalogue.profiles.slice(27, 30);
  for (const profile of current) {
    expect(findDesktopClipSpace(spaces, profile.modelKey)).toEqual(spaces.spaces[5]);
  }
});
it('maps every released exact text/image producer to its explicit space without joining old and new preprocessing', () => {
  const catalogue = models();
  const spaces = parseDesktopClipSpaces(raw(), catalogue);
  expect(spaces.spaces).toHaveLength(124);
  expect(new Set(spaces.spaces.map((space) => space.spaceKey)).size).toBe(124);
  for (const profile of catalogue.profiles) {
    if (profile.workload !== 'clip') {
      expect(findDesktopClipSpace(spaces, profile.modelKey)).toBeUndefined();
      continue;
    }
    const space = findDesktopClipSpace(spaces, profile.modelKey)!;
    expect(space).toBeDefined();
    expect(space.spaceKey).toBe(key(space));
    expect(
      profile.spec.fixtureKind === 'image'
        ? space.visualModelKey === profile.modelKey
        : space.textModelKeys.includes(profile.modelKey),
    ).toBe(true);
  }
  expect(findDesktopClipSpace(spaces, `clip:${'0'.repeat(64)}`)).toBeUndefined();
});
it('refuses unknown producers, wrong roles, changed membership, duplicate spaces and cross-preprocessing pairs', () => {
  const original = raw();
  for (const change of [
    (v: typeof original) => {
      v.spaces[0].spaceKey = `clip-space:${'0'.repeat(64)}`;
    },
    (v: typeof original) => {
      v.spaces[0].visualModelKey = `clip:${'0'.repeat(64)}`;
      v.spaces[0].spaceKey = key(v.spaces[0]);
    },
    (v: typeof original) => {
      v.spaces[0].visualModelKey = v.spaces[0].textModelKeys[0];
      v.spaces[0].spaceKey = key(v.spaces[0]);
    },
    (v: typeof original) => {
      v.spaces[0].textModelKeys = [v.spaces[0].visualModelKey];
      v.spaces[0].spaceKey = key(v.spaces[0]);
    },
    (v: typeof original) => {
      v.spaces[0].textModelKeys.push(v.spaces[0].textModelKeys[0]);
      v.spaces[0].spaceKey = key(v.spaces[0]);
    },
    (v: typeof original) => {
      v.spaces[0].textModelKeys = v.spaces[1].textModelKeys;
      v.spaces[0].spaceKey = key(v.spaces[0]);
    },
    (v: typeof original) => {
      v.spaces.push(v.spaces[0]);
    },
    (v: typeof original) => {
      Object.assign(v.spaces[0], { provider: 'CPUExecutionProvider' });
    },
  ]) {
    const value = structuredClone(original);
    change(value);
    expect(() => parseDesktopClipSpaces(value, models())).toThrow();
  }
  // the whole catalogue is validated again for every change
}, 60_000);
it('keeps logical embedding identity separate from runtime/provider qualification', () => {
  const catalogue = structuredClone(models());
  const variant = structuredClone(catalogue.profiles[0]);
  variant.spec.provider = 'CUDAExecutionProvider';
  catalogue.profiles.push(variant);
  expect(parseDesktopClipSpaces(raw(), parseDesktopModelCatalogue(catalogue))).toEqual(
    parseDesktopClipSpaces(raw(), models()),
  );
});

it('does not pair matching names and dimensions when their approved artifact bytes differ', () => {
  const catalogue = structuredClone(models());
  const spaces = raw();
  const visual = catalogue.profiles.find((p) => p.modelKey === spaces.spaces[0].visualModelKey)!;
  visual.spec.models[0].artifacts['visual/model.onnx'] = '0'.repeat(64);
  visual.modelKey = visual.spec.modelKey = `clip:${createHash('sha256')
    .update(
      canonicalJson({
        protocolVersion: 1,
        entries: visual.spec.entries,
        models: visual.spec.models,
        preprocessingSha256: visual.spec.preprocessingSha256,
      }),
    )
    .digest('hex')}`;
  spaces.spaces[0].visualModelKey = visual.modelKey;
  spaces.spaces[0].spaceKey = key(spaces.spaces[0]);
  expect(() => parseDesktopModelCatalogue(catalogue)).not.toThrow();
  expect(() => parseDesktopClipSpaces(spaces, catalogue)).toThrow('desktop_clip_space_invalid');
});

it('binds all new CPU and CoreML roles to a distinct space while preserving historical pairs', () => {
  const catalogue = models();
  const spaces = parseDesktopClipSpaces(raw(), catalogue);
  expect(
    createHash('sha256')
      .update(canonicalJson(spaces.spaces.slice(0, 6)))
      .digest('hex'),
  ).toBe('f55e21472d358013b69b60350b0a8187b2850898cae155ab0f32a3f9195e6af8');
  const current = catalogue.profiles.filter(
    (p) =>
      p.runtimeSourceRevision === 'f2c451a6bf71ca3f3aec986e07f0852937268e2f' &&
      p.modelName === 'ViT-B-16-SigLIP-384__webli',
  );
  for (const profile of current) {
    expect(findDesktopClipSpace(spaces, profile.modelKey)).toEqual(spaces.spaces[6]);
  }
});

it('epoch 7 gives each newly qualified model and runtime its own space and keeps every prior space', () => {
  const catalogue = models();
  const spaces = parseDesktopClipSpaces(raw(), catalogue);
  expect(
    createHash('sha256')
      .update(canonicalJson(spaces.spaces.slice(0, 7)))
      .digest('hex'),
  ).toBe('ef20d7087b1a5f05aa1f91de6913a25a07573377bfc605697ce52c152ecd0f0d');
  const added = [
    ['ViT-B-32__openai', '25b22c16e47a27a2eb50017d838497abce850d11'],
    ['ViT-SO400M-16-SigLIP2-384__webli', '25b22c16e47a27a2eb50017d838497abce850d11'],
    ['ViT-B-32__openai', 'f2c451a6bf71ca3f3aec986e07f0852937268e2f'],
    ['ViT-SO400M-16-SigLIP2-384__webli', 'f2c451a6bf71ca3f3aec986e07f0852937268e2f'],
  ];
  for (const [index, [modelName, source]] of added.entries()) {
    const group = catalogue.profiles.filter(
      (p) =>
        p.modelName === modelName && p.runtimeSourceRevision === source && p.spec.provider === 'CPUExecutionProvider',
    );
    expect(group).toHaveLength(3);
    for (const profile of group)
      expect(findDesktopClipSpace(spaces, profile.modelKey)).toEqual(spaces.spaces[7 + index]);
  }
});

it('parses one catalogue object once, however many spaces are checked against it (FL-2365)', () => {
  let reads = 0;
  const counted = new Proxy(structuredClone(models()), {
    get(target, property, receiver) {
      reads++;
      return Reflect.get(target, property, receiver);
    },
  });
  const first = parseDesktopClipSpaces(raw(), counted);
  const afterFirst = reads;
  expect(afterFirst).toBeGreaterThan(0);
  expect(parseDesktopClipSpaces(raw(), counted)).toEqual(first);
  expect(reads).toBe(afterFirst);
});
