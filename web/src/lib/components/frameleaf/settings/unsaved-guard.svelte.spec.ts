import { flushSync } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ownPreferencesPending } from './own-preferences-pending.svelte';
import { guardUnsavedChanges } from './unsaved-guard.svelte';

const nav = vi.hoisted(() => ({
  guard: undefined as
    | ((event: { cancel: () => void; from: { url: URL } | null; to: { url: URL } | null; type: string }) => void)
    | undefined,
  goto: vi.fn<(url: URL) => Promise<void>>(),
}));

const confirmFrameleaf = vi.hoisted(() => vi.fn<() => Promise<boolean>>());
const serverDraft = vi.hoisted(() => ({ dirty: false }));

vi.mock('$app/navigation', () => ({
  beforeNavigate: (cb: typeof nav.guard) => {
    nav.guard = cb;
  },
  goto: nav.goto,
}));

vi.mock('$lib/frameleaf/confirm', () => ({
  confirmFrameleaf,
}));

vi.mock('$lib/frameleaf/system-config-draft.svelte', () => ({
  getSystemConfigDraft: () => serverDraft,
}));

describe('guardUnsavedChanges (FL-2520)', () => {
  let cleanup: (() => void) | undefined;

  beforeEach(() => {
    nav.guard = undefined;
    nav.goto.mockReset().mockResolvedValue(undefined);
    confirmFrameleaf.mockReset();
    serverDraft.dirty = false;
  });

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
  });

  it('holds ownPreferencesPending and blocks navigation only while dirty', async () => {
    let dirty = $state(false);
    const onDiscard = vi.fn(() => {
      dirty = false;
    });

    cleanup = $effect.root(() => {
      guardUnsavedChanges(() => dirty, { onDiscard });
    });
    flushSync();

    const from = { url: new URL('http://localhost/user-settings?area=preferences&section=user-purchase-settings') };
    const to = { url: new URL('http://localhost/user-settings?area=preferences&section=app-settings') };

    // Clean form: never holds pending and never asks.
    expect(ownPreferencesPending.dirty).toBe(false);
    const cancelClean = vi.fn();
    nav.guard!({ cancel: cancelClean, from, to, type: 'link' });
    expect(cancelClean).not.toHaveBeenCalled();
    expect(confirmFrameleaf).not.toHaveBeenCalled();

    // Dirty form: holds pending and cancels navigation to another page.
    dirty = true;
    flushSync();
    expect(ownPreferencesPending.dirty).toBe(true);

    // Same-page navigation does not ask.
    const cancelSame = vi.fn();
    nav.guard!({ cancel: cancelSame, from, to: { url: new URL(from.url.href) }, type: 'link' });
    expect(cancelSame).not.toHaveBeenCalled();

    // Leaving while dirty asks; choosing Keep Editing stays.
    confirmFrameleaf.mockResolvedValueOnce(false);
    const cancelKeep = vi.fn();
    nav.guard!({ cancel: cancelKeep, from, to, type: 'link' });
    expect(cancelKeep).toHaveBeenCalledOnce();
    await Promise.resolve();
    expect(nav.goto).not.toHaveBeenCalled();
    expect(onDiscard).not.toHaveBeenCalled();
    expect(ownPreferencesPending.dirty).toBe(true);

    // Choosing Discard navigates and calls onDiscard.
    confirmFrameleaf.mockResolvedValueOnce(true);
    const cancelDiscard = vi.fn();
    nav.guard!({ cancel: cancelDiscard, from, to, type: 'link' });
    expect(cancelDiscard).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(nav.goto).toHaveBeenCalledWith(to.url));
    expect(onDiscard).toHaveBeenCalledOnce();
    flushSync();
    expect(ownPreferencesPending.dirty).toBe(false);
  });

  it('defers to SettingsSaveBar when server settings are also dirty and leaving Settings', () => {
    const dirty = $state(true);
    serverDraft.dirty = true;

    cleanup = $effect.root(() => {
      guardUnsavedChanges(() => dirty);
    });
    flushSync();

    const cancel = vi.fn();
    nav.guard!({
      cancel,
      from: { url: new URL('http://localhost/user-settings?area=cloud&section=cloud-license') },
      to: { url: new URL('http://localhost/photos') },
      type: 'link',
    });
    expect(cancel).not.toHaveBeenCalled();
    expect(confirmFrameleaf).not.toHaveBeenCalled();
  });

  it('registers beforeunload only while dirty and releases on cleanup', () => {
    let dirty = $state(false);
    cleanup = $effect.root(() => {
      guardUnsavedChanges(() => dirty);
    });
    flushSync();

    const cleanEvent = new Event('beforeunload', { cancelable: true });
    globalThis.dispatchEvent(cleanEvent);
    expect(cleanEvent.defaultPrevented).toBe(false);

    dirty = true;
    flushSync();
    const dirtyEvent = new Event('beforeunload', { cancelable: true });
    globalThis.dispatchEvent(dirtyEvent);
    expect(dirtyEvent.defaultPrevented).toBe(true);

    dirty = false;
    flushSync();
    const revertedEvent = new Event('beforeunload', { cancelable: true });
    globalThis.dispatchEvent(revertedEvent);
    expect(revertedEvent.defaultPrevented).toBe(false);
  });
});
