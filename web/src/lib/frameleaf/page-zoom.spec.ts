import { readFileSync } from 'node:fs';

describe('page zoom (FL-2123)', () => {
  it('lets people pinch to enlarge the page', () => {
    const viewport = /<meta name="viewport" content="([^"]+)"/.exec(readFileSync('src/app.html', 'utf8'))?.[1];
    expect(viewport).toContain('width=device-width');
    expect(viewport).not.toMatch(/maximum-scale|user-scalable/);
  });

  it('keeps text boxes at 16px on iOS, so focusing one does not zoom the page', () => {
    const css = readFileSync('src/app.css', 'utf8');
    const rule = css.slice(css.indexOf('@supports (-webkit-touch-callout: none)'));
    expect(rule.slice(0, rule.indexOf('}'))).toContain('font-size: 16px !important');
    // a title edited in place (a tag, an album, an automation) is larger already and keeps its size
    expect(rule.slice(0, rule.indexOf('{', rule.indexOf('{') + 1))).toContain('.fl-large-input');
  });
});
