<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import IconButton from '$lib/components/frameleaf/IconButton.svelte';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import type { WorkAnswer } from '$lib/frameleaf/work-answer';
  import { Icon } from '@frameleaf/ui';
  import { mdiCogOutline, mdiPause, mdiPlay } from '@mdi/js';
  import { t } from 'svelte-i18n';

  /** The top of Activity in 2.0 (prototype `ActivityPage`): one answer, and Pause all beside it. */
  let {
    answer,
    settling,
    canManage,
    busy,
    onPauseAll,
  }: {
    /** Nothing is said until the first answers are in. */
    settling: boolean;
    answer: WorkAnswer;
    /** An administrator; pausing stops everybody's work. */
    canManage: boolean;
    busy: boolean;
    onPauseAll: (paused: boolean) => void;
  } = $props();

  const held = $derived(answer.features.some((row) => row.pausedLeft > 0));
</script>

<header class="fl2-ac-head">
  <h1 id="fl-activity-title">{$t('frameleaf_activity_title')}</h1>
  {#if !settling}
    <section class="fl2-ac-answer" data-tone={answer.tone} aria-label={$t('frameleaf_activity_work_status')}>
      <Icon icon={answer.icon} size="30" aria-hidden />
      <div>
        <h2>{answer.title}</h2>
        <p>{answer.body}</p>
      </div>
    </section>
  {/if}
  {#if canManage}
    <div class="fl2-ac-tools">
      {#if answer.status === 'paused' && (answer.work.state === 'all-paused' || held)}
        <Button variant="primary" disabled={busy} onclick={() => onPauseAll(false)}>
          <Icon icon={mdiPlay} size="18" aria-hidden />{$t('resume')}
        </Button>
      {:else if answer.features.some((row) => row.state !== 'idle')}
        <Button disabled={busy} onclick={() => onPauseAll(true)}>
          <Icon icon={mdiPause} size="18" aria-hidden />{$t('frameleaf_activity_work_pause_all')}
        </Button>
      {/if}
      <IconButton href={commandCenterUrl('processing', 'queues')} label={$t('frameleaf_activity_work_settings')}>
        <Icon icon={mdiCogOutline} size="20" />
      </IconButton>
    </div>
  {/if}
</header>
