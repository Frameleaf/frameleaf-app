import { readdirSync, readFileSync } from 'node:fs';

it('copies text through writeToClipboard, which also works at a plain http address', () => {
  const direct = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter(
    (file) =>
      /\.(svelte|ts|js)$/.test(file) &&
      !/\.spec\.ts$/.test(file) &&
      file !== 'lib/utils.ts' &&
      /clipboard\s*\??\.\s*writeText/.test(readFileSync(`src/${file}`, 'utf8')),
  );
  expect(direct).toEqual([]);
});
