<script lang="ts">
  /**
   * FL-2371: on a page where a password is typed before sign-in. Opened at the plain, unencrypted
   * home address, it moves to the server's secure address once that answers from this device; when
   * it does not, it stays and says so in one quiet line.
   *
   * `onPending(true)` is told while the answer is awaited (three seconds at most), so the page keeps
   * its credential fields closed and nothing typed is lost to the move. It is always followed by
   * `onPending(false)`: when the address did not answer, when the check itself failed, and on a
   * timer of its own should the move never happen.
   */
  import {
    LOCAL_HTTPS_GUIDE,
    LOCAL_HTTPS_PROBE_MS,
    localHttpsTarget,
    switchToLocalHttps,
    type LocalHttpsSwitch,
  } from '$lib/frameleaf/local-https';
  import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  let {
    floating = false,
    skip = false,
    onPending,
  }: {
    /** On a page with no card to sit under (first-run setup), the line rests at the foot of the window. */
    floating?: boolean;
    /** Stay on this address whatever answers: the page holds something kept for this address alone. */
    skip?: boolean;
    onPending?: (pending: boolean) => void;
  } = $props();

  let unreachable = $state(false);
  let pending = $state(false);

  onMount(() => {
    if (skip) {
      return;
    }
    const abort = new AbortController();
    const release = () => {
      if (pending) {
        pending = false;
        onPending?.(false);
      }
    };
    // whatever happens below, the fields open again
    const safety = setTimeout(release, LOCAL_HTTPS_PROBE_MS + 2000);
    void (async () => {
      let result: LocalHttpsSwitch = 'stay';
      try {
        const localHttps = serverConfigManager.value.frameleaf.localHttps;
        if (localHttpsTarget(localHttps)) {
          pending = true;
          onPending?.(true);
          result = await switchToLocalHttps(localHttps, { signal: abort.signal });
        }
      } catch {
        // a check that failed is a page that stays: never one that stays closed
        result = 'stay';
      }
      if (result === 'switched') {
        // the page is leaving: the fields stay closed until it has, or until the timer above opens them
        return;
      }
      unreachable = result === 'unreachable';
      clearTimeout(safety);
      release();
    })();
    return () => {
      abort.abort();
      clearTimeout(safety);
      release();
    };
  });
</script>

{#if pending}
  <!-- announced, and takes no room: nothing on the page moves while it is checked -->
  <p class="local-https-checking" role="status">{$t('frameleaf_local_https_checking')}</p>
{/if}
{#if unreachable}
  <p class="auth-note local-https-note" class:is-floating={floating} data-testid="local-https-unreachable">
    {$t('frameleaf_local_https_unreachable')}
    <a class="auth-link" href={LOCAL_HTTPS_GUIDE} target="_blank" rel="noreferrer"
      >{$t('frameleaf_local_https_unreachable_link')}</a
    >
  </p>
{/if}

<style>
  .local-https-checking {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px;
    padding: 0;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }

  .local-https-note {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }

  .local-https-note.is-floating {
    position: fixed;
    inset-inline: var(--fl-space-4);
    bottom: var(--fl-space-3);
    z-index: 1;
    text-align: center;
  }
</style>
