import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { look } from '$lib/frameleaf/look.svelte';
import NewLookNote from './NewLookNote.svelte';

describe('NewLookNote (FL-2499)', () => {
  const set = vi.spyOn(look, 'set');

  beforeEach(() => {
    set.mockReset().mockResolvedValue();
    render(NewLookNote);
  });

  it('is a named dialog that starts on keeping the new look', () => {
    expect(screen.getByRole('dialog', { name: 'frameleaf_look_note_title' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'frameleaf_look_note_keep' })).toHaveFocus();
    expect(set).not.toHaveBeenCalled();
  });

  it.each([
    ['frameleaf_look_note_keep', 'v2'],
    ['close', 'v2'],
    ['frameleaf_look_use_classic', 'classic'],
  ])('%s saves one choice', async (name, design) => {
    await fireEvent.click(screen.getByRole('button', { name }));
    await waitFor(() => expect(set).toHaveBeenCalledExactlyOnceWith({ design }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps the new look on Escape', async () => {
    await fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    await waitFor(() => expect(set).toHaveBeenCalledExactlyOnceWith({ design: 'v2' }));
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
