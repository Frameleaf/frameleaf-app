import { beforeNavigate } from '$app/navigation';
import { guardUnsavedDraft } from '$lib/frameleaf/prints/leave-guard';

vi.mock('$app/navigation', () => ({ beforeNavigate: vi.fn(), goto: vi.fn() }));
vi.mock('svelte', async (original) => ({ ...(await original<typeof import('svelte')>()), onMount: vi.fn() }));
vi.mock('$lib/frameleaf/confirm', () => ({ confirmFrameleaf: vi.fn(() => Promise.resolve(false)) }));

describe('guardUnsavedDraft', () => {
  const leave = (from: string, to: string) => {
    guardUnsavedDraft(() => ({ unsaved: true, status: 'failed', discard: vi.fn() }));
    const cancel = vi.fn();
    const url = (path: string) => ({ url: new URL(path, 'http://localhost') });
    vi.mocked(beforeNavigate).mock.lastCall![0]({ cancel, from: url(from), to: url(to), type: 'goto' } as never);
    return cancel;
  };

  it('asks before leaving a new design that could not be stored', () => {
    expect(leave('/prints?view=design&product=mug', '/prints?view=basket')).toHaveBeenCalled();
  });

  it('does not ask between the steps of one draft', () => {
    expect(leave('/prints?view=design&project=a', '/prints?view=design&project=a&step=check')).not.toHaveBeenCalled();
  });
});
