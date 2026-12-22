import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { SHIPPED_LANGUAGES } from '$lib/utils/i18n';

const flatten = (catalogue: Record<string, unknown>, prefix = ''): Record<string, string> =>
  Object.fromEntries(
    Object.entries(catalogue).flatMap(([key, value]) => {
      const path = prefix ? `${prefix}.${key}` : key;
      return value && typeof value === 'object' && !Array.isArray(value)
        ? Object.entries(flatten(value as Record<string, unknown>, path))
        : [[path, String(value)]];
    }),
  );

const readJson = (relativePath: string): Record<string, string> =>
  flatten(JSON.parse(readFileSync(relativePath, 'utf8')));

const readBaselineEnglish = (): Record<string, string> | null => {
  try {
    const raw = execFileSync('git', ['show', 'origin/main:i18n/en.json'], {
      cwd: '..',
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return flatten(JSON.parse(raw));
  } catch {
    return null;
  }
};

const ALLOWED_UNTRANSLATED_TERMS = [
  'Frameleaf Desktop',
  'Frameleaf Cloud',
  'Frameleaf',
  'VideoToolbox',
  'Quick Sync',
  'VA-API',
  'NVENC',
  'CUDA',
  'CoreML',
  'Metal',
  'Vulkan',
  'ROCm',
  'OpenVINO',
  'DirectML',
  'AMF',
  'Florence-2',
  'Real-ESRGAN',
  'RealBasicVSR',
  'DeepFilterNet3',
  'M2M100',
  'MusicGen',
  'GFPGAN',
  'SeedVR2',
  'SAM 2.1',
  'PP-OCRv6',
  'PP-OCRv5',
  'SigLIP 2',
  'SigLIP2',
  'SigLIP',
  'Parakeet',
  'Whisper',
  'Qwen3.5',
  'Qwen2.5',
  'Qwen3',
  'Qwen',
  'Gemma',
  'CLIP',
  'RIFE',
  'LaMa',
  'DDColor',
  'HAT',
  'ONNX',
  'GPU',
  'VRAM',
  'CPU',
  'HDR',
  'OCR',
  'Pro GPU',
];

const hasTranslatableEnglishProse = (value: string): boolean => {
  let stripped = value.replaceAll(/\{[^}]+\}/g, ' ').replaceAll(/<[^>]+>/g, ' ');
  for (const term of ALLOWED_UNTRANSLATED_TERMS) {
    stripped = stripped.replaceAll(term, ' ');
  }
  const proseWords = stripped.match(/\b[a-z]{2,}\b/g) ?? [];
  return proseWords.length >= 2;
};

describe('Desktop GPU Expansion translations (non-English parity)', () => {
  const english = readJson('../i18n/en.json');
  const baseline = readBaselineEnglish();
  const changedKeys = baseline
    ? Object.keys(english).filter((key) => english[key] !== baseline[key] && hasTranslatableEnglishProse(english[key]))
    : [];

  const nonEnglishLocales = SHIPPED_LANGUAGES.filter(({ code }) => code !== 'en');

  it('checks all 30 non-English shipped locales', () => {
    expect(nonEnglishLocales.map(({ code }) => code).sort()).toEqual([
      'ar',
      'bn',
      'da',
      'de',
      'es',
      'fa',
      'fil',
      'fr',
      'hi',
      'id',
      'it',
      'ja',
      'ko',
      'mr',
      'ms',
      'nb_NO',
      'nl',
      'pl',
      'pt',
      'ru',
      'sv',
      'sw',
      'ta',
      'te',
      'th',
      'tr',
      'ur',
      'vi',
      'zh_Hans',
      'zh_Hant',
    ]);
  });

  for (const { code } of nonEnglishLocales) {
    it(`does not copy English prose verbatim for added/reworded keys in i18n/${code}.json`, () => {
      const catalogue = readJson(`../i18n/${code}.json`);
      const untranslated = changedKeys.filter((key) => catalogue[key] === english[key]);
      expect(untranslated, `i18n/${code}.json copied English verbatim for: ${untranslated.join(', ')}`).toEqual([]);
    });
  }
});
