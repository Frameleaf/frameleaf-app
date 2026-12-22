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

  it('does not let an outgoing owner clear a layer taken over by a newer owner', () => {
    const ran: string[] = [];
    const outgoing = Symbol('outgoing');
    const incoming = Symbol('incoming');
    viewerKeys.set(
      'video',
      [
        {
          shortcut: { key: ' ' },
          onShortcut: () => {
            ran.push('outgoing');
          },
        },
      ],
      outgoing,
    );
    viewerKeys.set(
      'video',
      [
        {
          shortcut: { key: ' ' },
          onShortcut: () => {
            ran.push('incoming');
          },
        },
      ],
      incoming,
    );
    // Outgoing component finishes its fade-out and cleans up after incoming already registered.
    viewerKeys.clear('video', outgoing);

    const stop = listenToViewerKeys(document);
    flushSync();
    press(' ');
    expect(ran).toEqual(['incoming']);

    viewerKeys.clear('video', incoming);
    flushSync();
    press(' ');
    stop();
    expect(ran).toEqual(['incoming']);
  });
});
