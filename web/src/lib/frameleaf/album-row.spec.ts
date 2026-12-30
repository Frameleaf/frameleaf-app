import { needsOwnLine, ownLineWhenNarrow } from './album-row';

/** The library's bar with an album's name and buttons at its start, at made-up widths (jsdom has no layout). */
const build = ({ room, tools, name }: { room: number; tools: number; name: number }) => {
  const row = document.createElement('div');
  row.className = 'fl2-library-row';
  row.innerHTML = `
    <div class="fl2-bar-title">
      <div class="fl2-album-row"><div class="fl2-album-name"><h1><span class="label">Italy 2025</span></h1></div><div class="actions"></div></div>
      <span class="fl2-bar-count"></span>
    </div>
    <div class="fl2-layouts"></div>
    <div class="fl2-tools"></div>`;
  const size = (selector: string, key: string, value: number) =>
    Object.defineProperty(row.querySelector(selector) ?? row, key, { value, configurable: true });
  Object.defineProperty(row, 'clientWidth', { value: room, configurable: true });
  size('.fl2-layouts', 'offsetWidth', 150);
  size('.fl2-tools', 'offsetWidth', tools);
  size('.actions', 'offsetWidth', 140);
  size('.label', 'scrollWidth', name);
  return { row, albumRow: row.querySelector<HTMLElement>('.fl2-album-row')! };
};

describe("the album's name beside the library's tools (FL-2499)", () => {
  it.each([
    ['a short name that fits', { room: 700, tools: 300, name: 90 }, false],
    ['the same name with longer words in the tools', { room: 700, tools: 340, name: 90 }, true],
    ['a long name, which may be shortened to a readable part', { room: 740, tools: 300, name: 500 }, false],
    ['a long name that would vanish', { room: 700, tools: 300, name: 500 }, true],
  ])('%s', (_, sizes, own) => {
    const { row, albumRow } = build(sizes);
    expect(needsOwnLine(row, albumRow)).toBe(own);
  });

  it('marks the row, and takes the mark back when the header goes', () => {
    const { row, albumRow } = build({ room: 500, tools: 300, name: 90 });
    const bar = row.querySelector<HTMLElement>('.fl2-bar-title')!;
    const action = ownLineWhenNarrow(albumRow, bar);
    expect(row).toHaveClass('has-own-line');
    action?.destroy();
    expect(row).not.toHaveClass('has-own-line');
    expect(ownLineWhenNarrow(albumRow, undefined)).toBeUndefined();
  });
});
