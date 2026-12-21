import { flushSync } from 'svelte';
import { listenToViewerKeys, viewerKeys } from '$lib/frameleaf/viewer/viewer-input.svelte';

const press = (key: string) => document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));

describe('viewerKeys', () => {
  afterEach(() => {
    viewerKeys.clear('video');
    viewerKeys.clear('viewer');
    viewerKeys.clear('slideshow');
  });

  it("lets the video's keys win over the viewer's and the slideshow's", () => {
    const ran: string[] = [];
    viewerKeys.set('slideshow', [
      {
        shortcut: { key: ' ' },
        onShortcut: () => {
          ran.push('slideshow');
        },
      },
    ]);
    viewerKeys.set('viewer', [
      {
        shortcut: { key: 'ArrowRight' },
        onShortcut: () => {
          ran.push('viewer');
        },
      },
    ]);
    viewerKeys.set('video', [
      {
        shortcut: { key: ' ' },
        onShortcut: () => {
          ran.push('video');
        },
      },
    ]);
    const stop = listenToViewerKeys(document);
    flushSync();
    press(' ');
    press('ArrowRight');
    viewerKeys.clear('video');
    flushSync();
    press(' ');
    stop();
    press(' ');
    expect(ran).toEqual(['video', 'viewer', 'slideshow']);
  });
});
