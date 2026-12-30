<script lang="ts">
  import { withBase } from '$lib/utils/base-path';
  import { onDestroy, untrack } from 'svelte';
  import { t } from 'svelte-i18n';
  import {
    getMediaCreatorItems,
    getSpeechCapabilities,
    getSpeechStatus,
    searchSpokenWords,
    type MediaCreatorItemResponse,
    type SpeechSearchItem,
  } from '@frameleaf/sdk';
  import { goto } from '$app/navigation';
  import { type DiscoveryQuery } from '$lib/components/discovery/query';
  import { paletteSearchBody } from '$lib/frameleaf/search-palette';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import OnEvents from '$lib/components/OnEvents.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
  import { creatorsHref } from '$lib/frameleaf/creators';
  import { creatorsStore } from '$lib/frameleaf/creators-store.svelte';
  import { formatMomentTime } from '$lib/frameleaf/enrichment';
  import { videoSeek } from '$lib/frameleaf/video-seek.svelte';
  import { navigate } from '$lib/utils/navigation';

  let { query }: { query: DiscoveryQuery } = $props();
  let items = $state<SpeechSearchItem[]>([]);
  let total = $state(0);
  let nextCursor = $state<string | null>(null);
  let loading = $state(false);
  let viewState = $state<'ready' | 'unsupported' | 'invalid' | 'failed'>('ready');
  /** FL-1901: with spoken words off, only the captions saved Creators videos came with are searched. */
  let captionsOnly = $state(false);
  let epoch = 0;
  let controller: AbortController | undefined;
  let validSession = authManager.captureSession();
  const request = () => ({
    query: query.text,
    filter: paletteSearchBody(query, !!authManager.preferences.search?.includeArchived).filter,
    imageEnrichment: query.imageEnrichment,
    size: 25,
  });
  const clear = () => {
    epoch++;
    controller?.abort();
    items = [];
    total = 0;
    nextCursor = null;
    loading = false;
  };
  const load = async (more = false) => {
    if (!authManager.authenticated) {
      clear();
      return;
    }
    if (!more) {
      clear();
      viewState = 'ready';
    }
    const own = epoch,
      session = authManager.captureSession();
    validSession = session;
    controller = new AbortController();
    const signal = controller.signal;
    loading = true;
    const live = () => own === epoch && session() && !signal.aborted;
    try {
      if (!more) {
        let capability;
        try {
          capability = await getSpeechCapabilities({ signal });
        } catch (error) {
          if (live()) {
            viewState = (error as { status?: number }).status === 404 ? 'unsupported' : 'failed';
          }
          return;
        }
        if (!live()) {
          return;
        }
        if (capability.version !== 1) {
          viewState = 'unsupported';
          return;
        }
        const status = await getSpeechStatus({ signal });
        if (!live()) {
          return;
        }
        captionsOnly = !status.enabled;
      }
      const response = await searchSpokenWords(
        { speechSearchDto: { ...request(), ...(more && nextCursor && { cursor: nextCursor }) } },
        { signal },
      );
      if (!live()) {
        return;
      }
      viewState = 'ready';
      items = more ? [...items, ...response.items] : response.items;
      total = response.total;
      nextCursor = response.nextCursor;
    } catch (error) {
      if (live()) {
        clear();
        // The server rejects malformed queries (open quote, too many or too long words); retrying cannot help.
        viewState = (error as { status?: number }).status === 400 ? 'invalid' : 'failed';
      }
    } finally {
      if (live()) {
        loading = false;
      }
    }
  };
  const moreHits = async (item: SpeechSearchItem) => {
    if (!item.nextHitCursor || loading) {
      return;
    }
    const own = epoch,
      session = authManager.captureSession();
    loading = true;
    try {
      const result = await searchSpokenWords({
        speechSearchDto: { ...request(), assetId: item.asset.id, hitCursor: item.nextHitCursor },
      });
      if (own !== epoch || !session()) {
        return;
      }
      const next = result.items[0];
      if (!next || next.transcriptId !== item.transcriptId) {
        invalidate();
        return;
      }
      items = items.map((value) =>
        value.asset.id === item.asset.id ? { ...next, hits: [...value.hits, ...next.hits] } : value,
      );
    } catch {
      if (own === epoch && session()) {
        clear();
        viewState = 'failed';
      }
    } finally {
      if (own === epoch && session()) {
        loading = false;
      }
    }
  };
  const open = async (item: SpeechSearchItem, startMs: number) => {
    const own = epoch,
      session = authManager.captureSession();
    try {
      // Reapply the complete live predicate before handing a cached quote to the viewer.
      const answer = await searchSpokenWords({ speechSearchDto: { ...request(), assetId: item.asset.id } });
      if (own !== epoch || !session()) {
        return;
      }
      if (answer.items.every((value) => value.asset.id !== item.asset.id || value.transcriptId !== item.transcriptId)) {
        invalidate();
        return;
      }
      const creator = item.captions?.creatorId;
      if (creator) {
        // FL-1901: a caption hit plays in the Creators watch view, where those captions are shown.
        // A lookup that fails still plays the video in the Library, as one that finds nothing does.
        let found: MediaCreatorItemResponse[] = [];
        try {
          ({ items: found } = await getMediaCreatorItems({ id: creator, assetId: item.asset.id }));
        } catch {
          // The Library fallback below.
        }
        if (own !== epoch || !session()) {
          return;
        }
        if (found[0]) {
          creatorsStore.opened = found[0];
          videoSeek.request(item.asset.id, startMs);
          await goto(creatorsHref({ creator, item: item.asset.id, watch: true }));
          return;
        }
      }
      videoSeek.request(item.asset.id, startMs, true);
      await navigate({ targetRoute: 'current', assetId: item.asset.id });
    } catch {
      if (own === epoch && session()) {
        clear();
        viewState = 'failed';
      }
    }
  };
  // Quotes leave the screen at once (privacy); a burst of events (ingestion, enrichment) reloads only once.
  let reloadTimer: ReturnType<typeof setTimeout> | undefined;
  const invalidate = () => {
    clear();
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
      if (validSession() && authManager.authenticated) {
        void load();
      }
    }, 300);
  };
  const stop = onLibraryAccessChange(
    (change) => {
      clear();
      if (change !== 'revoked' && authManager.authenticated) {
        void load();
      }
    },
    authManager.authenticated ? authManager.user.id : undefined,
  );
  $effect(() => {
    JSON.stringify(query);
    untrack(() => void load());
    return clear;
  });
  onDestroy(() => {
    clearTimeout(reloadTimer);
    clear();
    stop();
  });
  const escapeRegex = (value: string) => value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

  const highlightParts = (text: string, rawQuery: string): { text: string; match: boolean }[] => {
    const terms = rawQuery
      .trim()
      .split(/\s+/)
      .map((term) => term.replaceAll(/^["']+|["']+$/g, ''))
      .filter((term) => term.length > 0);
    if (terms.length === 0) {
      return [{ text, match: false }];
    }
    const pattern = new RegExp(`(${terms.map(escapeRegex).join('|')})`, 'gi');
    const parts: { text: string; match: boolean }[] = [];
    let last = 0;
    for (const found of text.matchAll(pattern)) {
      const index = found.index ?? 0;
      if (index > last) {
        parts.push({ text: text.slice(last, index), match: false });
      }
      parts.push({ text: found[0], match: true });
      last = index + found[0].length;
    }
    if (last < text.length) {
      parts.push({ text: text.slice(last), match: false });
    }
    return parts.length > 0 ? parts : [{ text, match: false }];
  };
</script>

<OnEvents
  onSpeechIndexChange={invalidate}
  onWebsocketConnect={invalidate}
  onWebsocketDisconnect={() => {
    clearTimeout(reloadTimer);
    clear();
  }}
  onSessionLockedRemote={clear}
  onAssetsDelete={invalidate}
  onAssetUpdate={invalidate}
  onAlbumRemoteUpdate={invalidate}
  onUserPreferencesRemoteUpdate={invalidate}
/>
<section class="speech-results" aria-label={$t('frameleaf_speech_title')} aria-busy={loading}>
  <p>{$t('frameleaf_speech_literal')}</p>
  <p class="muted">{$t('frameleaf_speech_integrations')}</p>
  {#if viewState === 'unsupported'}<p role="status">{$t('frameleaf_speech_unsupported')}</p>
  {:else if viewState === 'invalid'}<p role="alert">{$t('frameleaf_speech_invalid')}</p>
  {:else if viewState === 'failed'}<p role="alert">{$t('frameleaf_speech_failed')}</p>
    <Button onclick={() => void load()}>{$t('retry')}</Button>
  {:else}
    <p role="status">
      {loading && items.length === 0 ? $t('loading') : $t('frameleaf_speech_results', { values: { count: total } })}
    </p>
    {#each items as item (item.asset.id)}
      <article>
        <h2>{item.asset.originalFileName}</h2>
        <p class="muted">
          {$t('frameleaf_speech_hits', { values: { count: item.hitsTotal } })}{#if item.captions}
            · {$t('frameleaf_speech_from_captions')}{#if item.captions.creatorName}
              · {item.captions.creatorName}{/if}{/if}
        </p>
        <ul>
          {#each item.hits as hit (`${hit.startMs}:${hit.endMs}`)}
            <li>
              <button
                type="button"
                onclick={() => void open(item, hit.startMs)}
                aria-label={$t('frameleaf_moments_play_from', { values: { time: formatMomentTime(hit.startMs) } })}
                >{formatMomentTime(hit.startMs)}</button
              ><q
                >{#each highlightParts(hit.text, query.text) as part, index (index)}{#if part.match}<mark
                      >{part.text}</mark
                    >{:else}{part.text}{/if}{/each}</q
              >
            </li>
          {/each}
        </ul>
        {#if item.nextHitCursor}<Button disabled={loading} onclick={() => void moreHits(item)}
            >{$t('frameleaf_speech_more_hits')}</Button
          >{/if}
      </article>
    {/each}
    {#if nextCursor}<Button disabled={loading} onclick={() => void load(true)}
        >{$t('frameleaf_speech_more_videos')}</Button
      >{/if}
    {#if captionsOnly && !loading}
      <p class="muted">
        {$t('frameleaf_speech_captions_only')}
        <a href={withBase('/user-settings?section=feature#spoken-words')}>{$t('frameleaf_speech_settings')}</a>
      </p>
    {/if}
  {/if}
</section>

<style>
  .speech-results {
    max-width: 70rem;
    margin: 1rem auto;
    padding: 1rem;
    color: var(--fl-text);
  }
  article {
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    padding: 1rem;
    margin: 1rem 0;
    background: var(--fl-panel);
  }
  h2 {
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .muted {
    color: var(--fl-muted);
    font-size: 0.875rem;
  }
  ul {
    list-style: none;
    padding: 0;
  }
  li {
    display: flex;
    align-items: baseline;
    gap: 1rem;
    margin: 0.75rem 0;
  }
  q {
    overflow-wrap: anywhere;
  }
  q mark {
    background: color-mix(in srgb, var(--fl-accent) 24%, transparent);
    color: inherit;
    border-radius: 3px;
    padding: 0 2px;
  }
  li button {
    flex-shrink: 0;
    color: var(--fl-accent);
    text-decoration: underline;
    min-height: 2.75rem;
  }
  button:focus-visible,
  a:focus-visible {
    outline: 2px solid var(--fl-accent);
    outline-offset: 3px;
  }
</style>
