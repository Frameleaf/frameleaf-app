/** A name this wide says enough; a shorter one needs only its own width. */
const ENOUGH_NAME = 140;

const width = (element: Element | null | undefined) => (element instanceof HTMLElement ? element.offsetWidth : 0);
const space = (style: CSSStyleDeclaration, ...sides: ('columnGap' | 'paddingLeft' | 'paddingRight')[]) =>
  sides.reduce((sum, side) => sum + (Number(style[side].replace('px', '')) || 0), 0);

/** Whether the library's row is too narrow for the album's name and buttons beside its own tools. */
export const needsOwnLine = (libraryRow: HTMLElement, albumRow: HTMLElement) => {
  const name = albumRow.querySelector<HTMLElement>('.fl2-album-name');
  const bar = [...libraryRow.children].find((child) => child.contains(albumRow));
  if (!name || !bar) {
    return false;
  }
  const text = name.querySelector('.label') ?? name.querySelector('h1') ?? name;
  const count = bar.querySelector('.fl2-bar-count');
  const parts = [
    ...[...libraryRow.children].filter((child) => child !== bar).map((child) => width(child)),
    ...[...albumRow.children].filter((child) => child !== name).map((child) => width(child)),
    width(count),
    Math.min(text.scrollWidth, ENOUGH_NAME),
  ].filter((part) => part > 0);
  const rowStyle = getComputedStyle(libraryRow);
  const gap = Math.max(space(rowStyle, 'columnGap'), space(getComputedStyle(albumRow), 'columnGap'));
  const needed = parts.reduce((sum, part) => sum + part, 0) + gap * parts.length;
  return needed > libraryRow.clientWidth - space(rowStyle, 'paddingLeft', 'paddingRight');
};

/**
 * Gives the album's name and buttons their own line above the library's tools while the two do not fit side by
 * side (FL-2499). It is measured because the tools' words are of every length in 31 languages.
 */
export const ownLineWhenNarrow = (albumRow: HTMLElement, bar: HTMLElement | undefined) => {
  // The row is moved into the bar only after this runs, so the bar says which row it is.
  const libraryRow = bar?.closest<HTMLElement>('.fl2-library-row');
  if (!libraryRow) {
    return;
  }
  const measure = () => libraryRow.classList.toggle('has-own-line', needsOwnLine(libraryRow, albumRow));
  const sizes = new ResizeObserver(measure);
  const watch = () => {
    sizes.disconnect();
    for (const element of [libraryRow, ...libraryRow.children, ...albumRow.children]) {
      sizes.observe(element);
    }
  };
  // Tools and marks come and go with the layout, filters and what the album says.
  const parts = new MutationObserver(() => {
    watch();
    measure();
  });
  parts.observe(libraryRow, { childList: true });
  parts.observe(albumRow, { childList: true, subtree: true, characterData: true });
  watch();
  measure();
  return {
    destroy: () => {
      sizes.disconnect();
      parts.disconnect();
      libraryRow.classList.remove('has-own-line');
    },
  };
};
