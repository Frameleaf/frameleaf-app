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
});
