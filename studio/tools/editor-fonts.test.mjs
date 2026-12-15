// FL-2118: an editor build whose font files were missing shipped, and the app answered their dead
// paths with a page. `verifyEditorStyles` refuses such a build, in the server image too.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { verifyEditorStyles } from './adapter.mjs';

const classes = ['flex-col', 'h-full', 'min-h-0', 'absolute', 'inset-0', 'overflow-hidden', 'items-center']
  .map((name) => `.${name}{top:0}`)
  .join('');
const face = (url) => `@font-face{font-family:Inter;src:url(${url}) format("woff2")}`;

test('an editor build ships every font its styles name', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'studio-editor-fonts-'));
  const check = async (css) => {
    await writeFile(path.join(root, 'assets/editor.css'), classes + css);
    await verifyEditorStyles(root);
  };
  try {
    await mkdir(path.join(root, 'assets'));
    await writeFile(path.join(root, 'editor.html'), '<link rel="stylesheet" crossorigin href="./assets/editor.css">');
    await writeFile(path.join(root, 'assets/inter.woff2'), 'wOF2 font');
    await writeFile(path.join(root, 'assets/page.woff2'), '<!doctype html>');

    await check(face('./inter.woff2') + face(`data:font/woff2;base64,${Buffer.from('wOF2 font').toString('base64')}`));
    await assert.rejects(check(''), /no font/);
    await assert.rejects(check(face('./page.woff2')), /font is missing: \.\/page\.woff2/);
    await assert.rejects(
      check(face('./inter.woff2') + face('../../../../web/src/lib/assets/fonts/Inter/inter-latin-400-normal.woff2')),
      /font is missing: .*inter-latin-400-normal/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
