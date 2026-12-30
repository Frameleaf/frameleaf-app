import { ToastPanel } from '@frameleaf/ui';
import { render, screen, waitFor } from '@testing-library/svelte';

/** jsdom has no top layer: an open dialog counts as modal here, and the one in the corner is on top. */
describe('messages while a dialog is open (FL-2512)', () => {
  let top: Element | null = null;
  beforeEach(() => {
    const all = document.querySelectorAll.bind(document);
    vi.spyOn(document, 'querySelectorAll').mockImplementation((selector: string) =>
      all(selector.replace('dialog:modal', 'dialog[open]')),
    );
    document.elementFromPoint = () => top && ({ closest: () => top } as unknown as Element);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    top = null;
    for (const dialog of document.querySelectorAll('dialog')) {
      dialog.remove();
    }
  });
  const dialog = () => {
    const element = document.createElement('dialog');
    element.setAttribute('open', '');
    document.body.prepend(element);
    return element;
  };
  const show = () => render(ToastPanel, { items: [{ id: 'one', title: 'It failed', color: 'danger' }] as never });
  const message = () => screen.getByText('It failed');

  it('are in the dialog, where the rest of the page is inert, and in the page again when it closes', async () => {
    const open = dialog();
    show();
    const before = message();
    expect(open).toContainElement(before);
    open.removeAttribute('open');
    await waitFor(() => expect(open).not.toContainElement(message()));
    expect(message()).toBe(before);
  });

  it('go along to a dialog that opens on top, and survive one that is taken away', async () => {
    show();
    const before = message();
    const first = dialog();
    await waitFor(() => expect(first).toContainElement(message()));
    const second = dialog();
    top = second;
    await waitFor(() => expect(second).toContainElement(message()));
    top = first;
    second.remove();
    await waitFor(() => expect(first).toContainElement(message()));
    first.remove();
    await waitFor(() => expect(message()).toBe(before));
  });

  describe('in a dialog that nearly fills the window', () => {
    const box = (element: Element, y: number, height: number) =>
      vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, y, 1000, height));
    /** The messages stand at 700 to 750, in a dialog that ends at 780. */
    const openWith = (html: string, bars: Record<string, [y: number, height: number]>) => {
      const open = dialog();
      open.innerHTML = html;
      box(open, 20, 760);
      for (const [selector, [y, height]] of Object.entries(bars)) {
        for (const bar of open.querySelectorAll(selector)) {
          box(bar, y, height);
        }
      }
      for (const list of open.querySelectorAll<HTMLElement>('.list')) {
        list.style.overflowY = 'auto';
        Object.defineProperty(list, 'scrollHeight', { value: 5000 });
      }
      show();
      const panel = message().closest<HTMLElement>('[popover]')!;
      box(panel, 700, 50);
      return { open, panel, scrolled: () => open.dispatchEvent(new Event('scrollend')) };
    };
    const tiles = '<button>Tile</button>'.repeat(20) + '<div class="actions"><button>Row</button></div>';

    it('they stand above its footer, however many rows of buttons that has', () => {
      const { panel, scrolled } = openWith('<footer><button>Save</button></footer>', { footer: [640, 100] });
      scrolled();
      expect(panel.style.translate).toBe('0 -118px');
    });

    it('they stand above Save at the end of a dialog that scrolls as a whole, once it is in sight', () => {
      const { open, panel, scrolled } = openWith('<div class="buttons"><button>Save</button></div>', {
        '.buttons': [1500, 40],
      });
      scrolled();
      expect(panel.style.translate).toBe('');
      box(open.querySelector('.buttons')!, 720, 40);
      open.dispatchEvent(new Event('scroll'));
      expect(panel.style.translate).toBe('');
      scrolled();
      expect(panel.style.translate).toBe('0 -38px');
    });

    it('they stay where they are over tiles and rows in a scrolling list', () => {
      const { panel, scrolled } = openWith(`<div class="list">${tiles}</div>`, { 'button, .actions': [720, 40] });
      box(panel.firstElementChild!, 700, 50);
      // All of them can be seen.
      document.elementsFromPoint = () => [...document.querySelectorAll('.list button')];
      scrolled();
      panel.closest('dialog')!.dispatchEvent(new Event('animationend'));
      expect(panel.style.translate).toBe('');
    });

    it('they do not move while one of them is pressed', async () => {
      const { panel, scrolled } = openWith('<footer><button>Save</button></footer>', { footer: [720, 40] });
      panel.dispatchEvent(new Event('pointerdown'));
      scrolled();
      expect(panel.style.translate).toBe('');
      dispatchEvent(new Event('pointerup'));
      await waitFor(() => expect(panel.style.translate).toBe('0 -38px'));
    });
  });
});
