import { readFileSync } from 'node:fs';

/**
 * FL-2310: Duplicate review kept its desktop width (~985 px) on a 390 px phone, clipping the filter, the
 * second copy and Stack / Not duplicates / Skip. happy-dom does not lay pages out, so the CSS contract is
 * read from the component sources.
 */
const styles = (file: string) => {
  const source = readFileSync(`src/lib/components/frameleaf/${file}`, 'utf8');
  return source.slice(source.indexOf('<style>'));
};
const phone = (css: string) => css.slice(css.lastIndexOf('@media (max-width: 700px)'));

describe('Duplicate review at phone width', () => {
  it('never lets a child widen the page past the window', () => {
    const css = styles('DuplicateReview.svelte');
    // An `auto` or `1fr` track grows to its widest child's min-content (the one-line intro, the decision bar).
    expect(css).toMatch(/\.fl-duplicate-review {[^}]*grid-template-columns: minmax\(0, 1fr\);/);
    expect(css).toMatch(
      /@media \(max-width: 1100px\) {\s*\.fl-dr-workspace {\s*grid-template-columns: minmax\(0, 1fr\);/,
    );
  });

  it('stacks the toolbar, wraps the intro and puts the four actions in two rows', () => {
    const css = phone(styles('DuplicateReview.svelte'));
    expect(css).toMatch(/\.fl-dr-progress-block {[^}]*min-width: 0;/);
    expect(css).toMatch(/\.fl-dr-intro p {[^}]*white-space: normal;/);
    expect(css).toMatch(/\.fl-dr-dock-actions {[^}]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
  });

  it('fits two copies side by side in the comparison', () => {
    const css = phone(styles('DuplicateCompare.svelte'));
    const [, label, copy] = css.match(
      /grid-template-columns: (\d+)px repeat\(var\(--copies\), minmax\((\d+)px, 1fr\)\)/,
    )!;
    // 390 px window less the page's side padding leaves about 350 px.
    expect(Number(label) + 2 * Number(copy) + 2 * 8).toBeLessThanOrEqual(350);
  });
});
