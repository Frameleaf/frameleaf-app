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
    document.elementsFromPoint = () => [];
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
    const box = (element: Element, left: number, y: number, width: number, height: number) =>
      vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(left, y, width, height));
    /** The messages stand at 700 to 750, in the middle of a window 1000 wide. */
    const openWith = async (...buttons: [left: number, y: number][]) => {
      const open = dialog();
      const placed = buttons.map(([left, y]) => {
        const button = document.createElement('button');
        box(button, left, y, 100, 40);
        open.append(button);
        return button;
      });
      document.elementsFromPoint = (x, y) =>
        placed.filter((button) => {
          const rect = button.getBoundingClientRect();
          return x > rect.left && x < rect.right && y > rect.top && y < rect.bottom;
        });
      show();
      const panel = message().closest<HTMLElement>('[popover]')!;
      box(panel, 0, 700, 1000, 50);
      box(panel.firstElementChild!, 300, 700, 400, 50);
      open.dispatchEvent(new Event('animationend'));
      await Promise.resolve();
      return panel.style.translate;
    };

    it('they stand above its buttons, not over them', async () => {
      expect(await openWith([600, 720], [450, 720])).toBe('0 -38px');
    });
    it('they go on past the next row when that is in the way too', async () => {
      expect(await openWith([600, 720], [500, 640])).toBe('0 -118px');
    });
    it('they stay where they are when no button is under them', async () => {
      expect(await openWith([800, 720], [500, 200])).toBe('');
    });
    it('they keep the lowest buttons clear when there is no free place', async () => {
      const rows = [660, 600, 540, 480, 420, 360, 300, 240, 180, 120, 60, 0].map((y): [number, number] => [500, y]);
      expect(await openWith([600, 720], ...rows)).toBe('0 -38px');
    });
  });
});
