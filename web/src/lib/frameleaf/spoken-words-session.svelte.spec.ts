import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { spokenWordsSession } from '$lib/frameleaf/spoken-words-session.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';

const status = (pending: number) => ({ enabled: true, indexed: 1, pending, failed: 0, error: null }) as never;

describe('the viewer’s own spoken words (FL-2491)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    spokenWordsSession.clear();
    authManager.setUser(userAdminFactory.build({ isAdmin: false }));
    authManager.setPreferences(preferencesFactory.build());
  });
  afterEach(() => vi.useRealTimers());

  it('ignores an answer, or a failure, that comes back after a newer one', async () => {
    const answers: { resolve: (value: never) => void; reject: (error: Error) => void }[] = [];
    sdkMock.getSpeechStatus.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          answers.push({ resolve, reject });
        }) as never,
    );
    const asked = [spokenWordsSession.refresh(), spokenWordsSession.refresh(), spokenWordsSession.refresh()];
    answers[2].resolve(status(3));
    await asked[2];
    answers[0].resolve(status(0));
    answers[1].reject(new Error('offline'));
    await Promise.all(asked);
    expect(spokenWordsSession.own?.waiting).toBe(3);
    expect(spokenWordsSession.unread).toBe(false);
  });

  it('says a failed read was not read, and asks again', async () => {
    sdkMock.getSpeechStatus.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(status(0));
    const stop = spokenWordsSession.watch(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(spokenWordsSession.unread).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(spokenWordsSession.unread).toBe(false);
    expect(spokenWordsSession.own?.waiting).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sdkMock.getSpeechStatus).toHaveBeenCalledTimes(2);
    stop();
  });

  it('keeps one request open however often the index changes, then asks once more', async () => {
    // every uploaded photo changes the index; six slow answers at once left the browser no connection to upload on
    const answers: ((value: never) => void)[] = [];
    sdkMock.getSpeechStatus.mockImplementation(
      () => new Promise((resolve) => void answers.push(resolve as never)) as never,
    );
    const stop = spokenWordsSession.watch();
    for (let i = 0; i < 10; i++) {
      eventManager.emit('SpeechIndexChange');
    }
    expect(answers).toHaveLength(1);
    answers[0](status(5));
    await vi.advanceTimersByTimeAsync(0);
    expect(spokenWordsSession.own?.waiting).toBe(5);
    expect(answers).toHaveLength(2);
    answers[1](status(0));
    await vi.advanceTimersByTimeAsync(0);
    expect(spokenWordsSession.own?.waiting).toBe(0);
    expect(answers).toHaveLength(2);
    stop();
  });
});
