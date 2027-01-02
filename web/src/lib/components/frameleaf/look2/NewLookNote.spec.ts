import { LookView } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { librarySession } from '$lib/frameleaf/library-session.svelte';
import { ADVANCED_OPENED_KEY, look } from '$lib/frameleaf/look.svelte';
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

  const pick = (name: string) => fireEvent.click(screen.getByRole('radio', { name: new RegExp(`^${name}`) }));
  const proceed = () => fireEvent.click(screen.getByRole('button', { name: 'continue' }));

  it('is a named dialog that starts on the view the account has', () => {
    expect(screen.getByRole('dialog', { name: 'frameleaf_look_note_title' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /^frameleaf_look_everyday/ })).toBeChecked();
    expect(screen.getByRole('button', { name: 'continue' })).toHaveFocus();
    expect(set).not.toHaveBeenCalled();
  });

  it.each([
    ['frameleaf_look_everyday', { design: 'v2', view: 'everyday' }, 'browse'],
    ['frameleaf_look_advanced', { design: 'v2', view: 'advanced' }, 'timeline'],
    ['frameleaf_look_classic', { design: 'classic' }, 'browse'],
  ])('%s saves one choice', async (name, saved, layout) => {
    localStorage.clear();
    librarySession.setLayout('browse');
    librarySession.patchView({ grouping: 'all' });
    await pick(name);
    expect(set).not.toHaveBeenCalled();
    await proceed();
    await waitFor(() => expect(set).toHaveBeenCalledExactlyOnceWith(saved));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(librarySession.layout).toBe(layout);
    // Otherwise the Library opens Advanced in Work the first time.
    expect(localStorage.getItem(ADVANCED_OPENED_KEY)).toBe(layout === 'timeline' ? 'true' : null);
    expect(librarySession.state.grouping).toBe(layout === 'timeline' ? 'days' : 'all');
  });

  it('saves nothing when it is taken away without an answer', () => {
    unmount();
    expect(set).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
  });

  it('saves the choice once when it is taken away while it closes', async () => {
    await pick('frameleaf_look_classic');
    void proceed();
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

it('starts on Advanced for an account already in it', () => {
  vi.spyOn(look, 'view', 'get').mockReturnValue(LookView.Advanced);
  render(NewLookNote);
  expect(screen.getByRole('radio', { name: /^frameleaf_look_advanced/ })).toBeChecked();
  vi.restoreAllMocks();
});
