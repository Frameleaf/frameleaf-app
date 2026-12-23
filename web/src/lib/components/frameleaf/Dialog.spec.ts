import { readFileSync } from 'node:fs';

/** The `<style>` rule for `selector` in Dialog.svelte (component styles are not applied under jsdom). */
const rule = (selector: string) => {
  const source = readFileSync('src/lib/components/frameleaf/Dialog.svelte', 'utf8');
  const style = source.slice(source.indexOf('<style>'));
  const match = new RegExp(String.raw`\n  ${selector.replaceAll('.', String.raw`\.`)} \{([^}]*)\}`).exec(style);
  return match?.[1] ?? '';
};

describe('Dialog footer', () => {
  // FL-2357: three buttons that did not fit pushed Cancel out of the sheet, where it could not be pressed
  it('wraps buttons that do not fit on one line instead of pushing them out of the sheet', () => {
    expect(rule('.dialog-actions')).toContain('flex-wrap: wrap;');
  });
});
