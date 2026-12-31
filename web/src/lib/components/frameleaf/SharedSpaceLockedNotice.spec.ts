import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import en from '../../../../../i18n/en.json';
import SharedSpaceLockedNotice from './SharedSpaceLockedNotice.svelte';

const state = vi.hoisted(() => ({
  isElevated: false,
  ensureLockedPin: vi.fn(),
  askForPin: vi.fn(),
}));

vi.mock('$lib/frameleaf/session-access.svelte', () => ({
  sessionAccess: {
    get isElevated() {
      return state.isElevated;
    },
  },
}));

vi.mock('$lib/frameleaf/locked-access', () => ({
  ensureLockedPin: (...args: unknown[]) => state.ensureLockedPin(...args),
  askForPin: (...args: unknown[]) => state.askForPin(...args),
}));

beforeEach(() => {
  addMessages('dev', en);
  state.isElevated = false;
  state.ensureLockedPin.mockReset().mockResolvedValue(true);
  state.askForPin.mockReset().mockResolvedValue(true);
});

describe('SharedSpaceLockedNotice', () => {
  it('stays hidden when no contributor shares Locked items or the session is already unlocked', async () => {
    const { rerender } = render(SharedSpaceLockedNotice, { lockedItemsShared: false });
    expect(screen.queryByRole('status')).toBeNull();

    state.isElevated = true;
    await rerender({ lockedItemsShared: true });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('prompts the member to enter their own PIN and notifies on unlock', async () => {
    const onUnlocked = vi.fn();
    render(SharedSpaceLockedNotice, { lockedItemsShared: true, onUnlocked });

    expect(screen.getByText(en.frameleaf_spaces_locked_notice)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_spaces_locked_unlock }));

    await waitFor(() => expect(state.ensureLockedPin).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(state.askForPin).toHaveBeenCalledTimes(1));
    expect(onUnlocked).toHaveBeenCalledTimes(1);
  });
});
