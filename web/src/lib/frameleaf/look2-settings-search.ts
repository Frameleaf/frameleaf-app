/**
 * Puts the settings search in the top bar's empty search place, where 2.0 searches from on every page. A phone has
 * no room there, so it stays above the page.
 */
export const inTopBar = (field: HTMLElement) => {
  const home = field.parentElement;
  const wide = globalThis.matchMedia?.('(min-width: 701px)');
  const place = () => {
    const slot = wide?.matches ? document.querySelector('.fl-topbar-search') : undefined;
    const target = slot ?? home;
    if (target && field.parentElement !== target) {
      target.append(field);
    }
  };
  place();
  wide?.addEventListener('change', place);
  return () => {
    wide?.removeEventListener('change', place);
    if (home?.isConnected) {
      home.append(field);
    } else {
      field.remove();
    }
  };
};
