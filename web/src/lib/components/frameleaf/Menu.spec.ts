import { fireEvent, render, screen } from '@testing-library/svelte';
import { createRawSnippet, tick } from 'svelte';
import Menu from '$lib/components/frameleaf/Menu.svelte';

type Where = { top: number; items?: number; direction?: string; tabBar?: number; align?: 'start' | 'end' };

/** jsdom lays nothing out, so the window, the trigger's root and the popup get their sizes here. */
const open = async ({ top, items = 200, direction = 'ltr', tabBar = 0, align = 'start' }: Where) => {
  const rect = { top, bottom: top + 40, left: 100, right: 200, width: 100, height: 40, x: 100, y: top };
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect as DOMRect);
  for (const [name, value] of Object.entries({ offsetWidth: 180, offsetTop: 46, scrollHeight: items })) {
    vi.spyOn(HTMLElement.prototype, name as 'offsetWidth', 'get').mockReturnValue(value);
  }
  vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(1000);
  vi.stubGlobal('innerHeight', 800);
  const computed = getComputedStyle;
  vi.spyOn(globalThis, 'getComputedStyle').mockImplementation((element) => {
    const style = computed(element);
    return element.getAttribute('role') === 'menu'
      ? (new Proxy(style, {
          get: (target, key) =>
            key === 'direction' ? direction : key === 'scrollMarginBottom' ? `${tabBar}px` : Reflect.get(target, key),
        }) as CSSStyleDeclaration)
      : style;
  });
  const children = createRawSnippet(() => ({ render: () => '<button role="menuitem">Rate</button>' }));
  render(Menu, { label: 'Rate', align, children });
  await fireEvent.click(screen.getByRole('button', { name: 'Rate' }));
  await tick();
  return screen.getByRole('menu').style;
};

describe('where a menu opens (FL-2512)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('hangs below its trigger when there is room', async () => {
    const menu = await open({ top: 100 });
    expect(menu.bottom).toBe('');
    expect(menu.maxHeight).toBe('');
  });

  it('opens upward at the bottom of the window, from the corner it hangs from', async () => {
    const menu = await open({ top: 700 });
    expect(menu.top).toBe('auto');
    expect(menu.bottom).toBe('calc(100% + 6px)');
    expect(menu.transformOrigin).toBe('bottom left');
  });

  it('does the same in a right-to-left language, from the other corner', async () => {
    const menu = await open({ top: 700, direction: 'rtl' });
    expect(menu.top).toBe('auto');
    expect(menu.transformOrigin).toBe('bottom right');
  });

  it('stays below, and scrolls, when there is less room above', async () => {
    const menu = await open({ top: 200, items: 2000 });
    expect(menu.bottom).toBe('');
    expect(menu.maxHeight).toBe('546px');
  });

  it('keeps its first items out from under the top bar, which lies over the page', async () => {
    const bar = document.createElement('div');
    bar.className = 'fl-topbar';
    vi.spyOn(bar, 'getBoundingClientRect').mockReturnValue({ bottom: 96 } as DOMRect);
    document.body.append(bar);
    // 500 above the trigger, of which 96 belong to the bar, 6 to the gap and 8 to the margin
    const menu = await open({ top: 500, items: 2000 });
    expect(menu.bottom).toBe('calc(100% + 6px)');
    expect(menu.maxHeight).toBe('390px');
    bar.remove();
  });

  it('keeps clear of a phone’s tab bar, which covers the foot of the window', async () => {
    expect((await open({ top: 540 })).bottom).toBe('');
    vi.restoreAllMocks();
    document.body.replaceChildren();
    expect((await open({ top: 540, tabBar: 96 })).top).toBe('auto');
  });
});
