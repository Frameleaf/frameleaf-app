import type { LookView } from '@frameleaf/sdk';
import { MediaQuery } from 'svelte/reactivity';
import { fromStore } from 'svelte/store';
import { look } from '$lib/frameleaf/look.svelte';
import { showFilmstrip } from '$lib/frameleaf/viewer-preferences';
import { PersistedLocalStorage } from '$lib/utils/persisted';

const classic = fromStore(showFilmstrip);
const byView = new PersistedLocalStorage<Partial<Record<LookView, boolean>>>('frameleaf-look2-filmstrip', {});
const roomy = new MediaQuery('(min-width: 701px)');

/**
 * Whether the viewer's filmstrip shows, in this browser. The classic look has one switch, off to start with.
 * Frameleaf 2.0 remembers one for each view: Advanced starts with it (not on a phone), Everyday without.
 */
export const filmstrip = {
  get shown(): boolean {
    return look.isV2 ? (byView.current[look.view] ?? (look.isAdvanced && roomy.current)) : classic.current;
  },
  toggle() {
    if (look.isV2) {
      byView.current = { ...byView.current, [look.view]: !filmstrip.shown };
    } else {
      classic.current = !classic.current;
    }
  },
};
