import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { look } from '$lib/frameleaf/look.svelte';
import NewLookNote from './NewLookNote.svelte';

describe('NewLookNote (FL-2499)', () => {
  const set = vi.spyOn(look, 'set');
  const dismiss = vi.spyOn(look, 'dismissNote');
  let unmount: () => void;

  beforeEach(() => {
    set.mockReset().mockResolvedValue();
    dismiss.mockReset().mockResolvedValue();
    ({ unmount } = render(NewLookNote));
  });

  it('is a named dialog that starts on keeping the new look', () => {
    expect(screen.getByRole('dialog', { name: 'frameleaf_look_note_title' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'frameleaf_look_note_keep' })).toHaveFocus();
    expect(set).not.toHaveBeenCalled();
  });

  it.each([
    ['frameleaf_look_note_keep', 'v2'],
    ['frameleaf_look_use_classic', 'classic'],
  ])('%s saves one choice', async (name, design) => {
    await fireEvent.click(screen.getByRole('button', { name }));
    await waitFor(() => expect(set).toHaveBeenCalledExactlyOnceWith({ design }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('saves nothing when it is taken away without an answer', () => {
    unmount();
    expect(set).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
  });

  it('saves the choice once when it is taken away while it closes', async () => {
    void fireEvent.click(screen.getByRole('button', { name: 'frameleaf_look_use_classic' }));
    unmount();
    expect(set).toHaveBeenCalledExactlyOnceWith({ design: 'classic' });
    expect(dismiss).not.toHaveBeenCalled();
  });

  it.each([
    ['the close button', () => fireEvent.click(screen.getByRole('button', { name: 'close' }))],
    ['Escape', () => fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }))],
  ])('takes %s for a dismissal, not for a choice', async (_, close) => {
    await close();
    await waitFor(() => expect(dismiss).toHaveBeenCalledOnce());
    expect(set).not.toHaveBeenCalled();
  });
});

describe('the view the note names', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    [false, 'frameleaf_look_note_everyday'],
    [true, 'frameleaf_look_note_advanced'],
  ])('advanced: %s', (advanced, words) => {
    vi.spyOn(look, 'isAdvanced', 'get').mockReturnValue(advanced);
    render(NewLookNote);
    expect(screen.getByText(words)).toBeInTheDocument();
  });
});
