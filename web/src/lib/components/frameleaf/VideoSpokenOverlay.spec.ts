import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import VideoSpokenOverlay from './VideoSpokenOverlay.svelte';

const sdk = vi.hoisted(() => ({
  getVideoMoments: vi.fn(),
}));

vi.mock('@frameleaf/sdk', async (original) => ({
  ...(await original<object>()),
  getVideoMoments: sdk.getVideoMoments,
}));

describe('VideoSpokenOverlay', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.setItem('frameleaf.video.spokenOverlay', 'on');
    authManager.setUser(userAdminFactory.build({ id: 'user-1' }));
    authManager.setPreferences(preferencesFactory.build());
    sdk.getVideoMoments.mockResolvedValue({
      moments: [
        { id: 'm1', timestampMs: 0, transcript: 'First line' },
        { id: 'm2', timestampMs: 10_000, transcript: 'Second line' },
        { id: 'm3', timestampMs: 20_000, transcript: 'Third line' },
      ],
    });
  });

  afterEach(() => {
    authManager.reset();
    localStorage.clear();
  });

  it('tracks reactive currentTime and releases clicked cue lock as playback advances', async () => {
    const onSeek = vi.fn();
    const { rerender } = render(VideoSpokenOverlay, {
      slot: 'strip',
      assetId: 'video-1',
      currentTime: 1,
      onSeek,
    });

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('First line'));

    // Advancing playback updates the displayed cue reactively.
    await rerender({ slot: 'strip', assetId: 'video-1', currentTime: 11, onSeek });
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Second line'));

    // Clicking a chip seeks and highlights it immediately, then yields once playback progresses past it.
    await fireEvent.click(screen.getByRole('button', { name: /0:00/ }));
    expect(onSeek).toHaveBeenCalledWith(0);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('First line'));

    await rerender({ slot: 'strip', assetId: 'video-1', currentTime: 0, onSeek });
    await rerender({ slot: 'strip', assetId: 'video-1', currentTime: 21, onSeek });
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Third line'));
  });
});
