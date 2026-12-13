import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { FramesApiError, framesApi } from '$lib/frameleaf/frames-api';
import PairFrame from './PairFrame.svelte';

/** FL-858: a browser becomes a frame with the code Settings shows. */
describe('PairFrame', () => {
  const redeem = vi.spyOn(framesApi, 'redeem');
  const type = (value: string) => fireEvent.input(screen.getByRole('textbox'), { target: { value } });

  afterEach(() => void redeem.mockReset());

  it('pairs with the code that is typed, however it is typed', async () => {
    redeem.mockResolvedValue({ token: 'secret' });
    const onPaired = vi.fn();
    render(PairFrame, { onPaired });
    expect(screen.getByRole('button')).toBeDisabled();
    await type('k7m 2qp');
    await fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(onPaired).toHaveBeenCalledWith('secret'));
    expect(redeem).toHaveBeenCalledWith('K7M2QP', expect.any(String));
  });

  it('tries a scanned code at once, and says when it did not match', async () => {
    redeem.mockRejectedValue(new FramesApiError(400));
    render(PairFrame, { scanned: 'K7M2QP', onPaired: vi.fn() });
    expect(await screen.findByRole('alert')).toHaveTextContent('frameleaf_frame_pair_wrong');
    expect(redeem).toHaveBeenCalledTimes(1);
  });

  it('says it was removed, then takes a new code', async () => {
    render(PairFrame, { removed: true, onPaired: vi.fn() });
    expect(screen.getByText('frameleaf_frame_removed_title')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_frame_removed_action' }));
    expect(screen.getByRole('textbox')).toBeInTheDocument();
    expect(redeem).not.toHaveBeenCalled();
  });
});
