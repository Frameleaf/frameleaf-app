<script lang="ts">
  import ActivityNotice from '$lib/components/frameleaf/ActivityNotice.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import { spokenWordsSession } from '$lib/frameleaf/spoken-words-session.svelte';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Route } from '$lib/route';
  import { withBase } from '$lib/utils/base-path';
  import { handleError } from '$lib/utils/handle-error';
  import { mdiAccountVoice, mdiLanDisconnect } from '@mdi/js';
  import { t } from '$lib/frameleaf/american';

  /**
   * The viewer's own videos Frameleaf could not listen to (FL-2491): which ones and why, never what was said. The
   * server leaves out what the session may not show now.
   */
  const failures = $derived(spokenWordsSession.failures);
  const asleep = $derived(spokenWordsSession.asleep);
  const settings = withBase('/user-settings?section=feature#spoken-words');
  const retry = () =>
    spokenWordsSession.retry().catch((error: unknown) => handleError(error, $t('frameleaf_speech_failed')));
</script>

{#if asleep}
  <ActivityNotice icon={mdiLanDisconnect} title={$t('frameleaf_work_feature_spoken')}>
    <p>{$t('frameleaf_speech_unavailable')}</p>
    {#snippet actions()}
      {#if authManager.authenticated && authManager.user.isAdmin}
        <a class="fl-control button" href={commandCenterUrl('processing', 'computers')}
          >{$t('frameleaf_spoken_open_computers')}</a
        >
      {/if}
      <a class="fl-control button" href={settings}>{$t('frameleaf_speech_settings')}</a>
    {/snippet}
  </ActivityNotice>
{/if}
{#if failures.length > 0}
  <ActivityNotice icon={mdiAccountVoice} title={$t('frameleaf_spoken_failed', { values: { count: failures.length } })}>
    <p>{$t('frameleaf_spoken_failed_body')}</p>
    <details>
      <summary>{$t('frameleaf_spoken_which')}</summary>
      <ul>
        {#each failures as { assetId, fileName, reason } (assetId)}
          <li>
            <a href={Route.viewAsset({ id: assetId })}>{fileName}</a>
            {$t(
              reason === 'unavailable' ? 'frameleaf_spoken_reason_unavailable' : 'frameleaf_spoken_reason_unreadable',
            )}
          </li>
        {/each}
      </ul>
    </details>
    {#snippet actions()}
      <Button disabled={spokenWordsSession.retrying} onclick={() => void retry()}>{$t('frameleaf_speech_retry')}</Button
      >
      <a class="fl-control button" href={settings}>{$t('frameleaf_speech_settings')}</a>
    {/snippet}
  </ActivityNotice>
{/if}
