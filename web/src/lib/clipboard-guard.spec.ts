import { readdirSync, readFileSync } from 'node:fs';

/** Waits for the Clients work that is changing the file. */
const LATER = new Set(['lib/components/frameleaf/PhotographyWorkflow.svelte']);

it('copies text through writeToClipboard, which also works at a plain http address', () => {
  const direct = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter(
    (file) =>
      /\.(svelte|ts|js)$/.test(file) &&
      !/\.spec\.ts$/.test(file) &&
      file !== 'lib/utils.ts' &&
      !LATER.has(file) &&
      /clipboard\s*\??\.\s*writeText/.test(readFileSync(`src/${file}`, 'utf8')),
  );
  expect(direct).toEqual([]);
});
