import { ToastPanel } from '@frameleaf/ui';
import { render } from '@testing-library/svelte';

/** jsdom has neither popovers nor the top layer, so both stand in here. */
describe('messages while a dialog is open (FL-2512)', () => {
  const show = vi.fn();
  const hide = vi.fn();
  let modal: Element | null = null;
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(HTMLElement.prototype, { showPopover: show, hidePopover: hide });
    const find = document.querySelector.bind(document);
    vi.spyOn(document, 'querySelector').mockImplementation((selector: string) =>
      selector === 'dialog:modal' ? modal : find(selector),
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
    const prototype = HTMLElement.prototype as Partial<HTMLElement>;
    delete prototype.showPopover;
    delete prototype.hidePopover;
  });
  const message = (id: string) => ({ id, description: id, color: 'danger' as const });

  it('raises a new message above the dialog, each time one arrives', async () => {
    modal = document.createElement('dialog');
    const { rerender } = render(ToastPanel, { items: [message('one')] as never });
    expect(show).toHaveBeenCalledTimes(1);
    await rerender({ items: [message('one'), message('two')] as never });
    expect(show).toHaveBeenCalledTimes(2);
    expect(hide.mock.invocationCallOrder[1]).toBeLessThan(show.mock.invocationCallOrder[1]);
    await rerender({ items: [message('two')] as never });
    expect(show).toHaveBeenCalledTimes(2);
  });

  it('stays in the page when no dialog is open', () => {
    modal = null;
    render(ToastPanel, { items: [message('one')] as never });
    expect(show).not.toHaveBeenCalled();
  });
});
