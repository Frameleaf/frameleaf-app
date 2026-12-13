import { fireEvent, render, screen } from '@testing-library/svelte';
import InlineError from './InlineError.svelte';

describe('InlineError', () => {
  // FL-1906: `.button` is styled under `.frameleaf` or `.fl-scope` only; the photo viewer has neither.
  it('carries the class scope so Try again is drawn as a button outside .frameleaf', () => {
    render(InlineError, { message: 'Could not load', onRetry: vi.fn() });
    const button = screen.getByRole('button');
    expect(button).toHaveClass('button');
    expect(button.closest('.fl-scope')).toBe(screen.getByTestId('frameleaf-inline-error'));
  });

  it('retries from the button and holds it while retrying', async () => {
    const onRetry = vi.fn();
    const { rerender } = render(InlineError, { message: 'Could not load', onRetry });
    await fireEvent.click(screen.getByRole('button'));
    expect(onRetry).toHaveBeenCalledOnce();
    await rerender({ message: 'Could not load', onRetry, retrying: true });
    expect(screen.getByRole('button')).toBeDisabled();
  });
});
