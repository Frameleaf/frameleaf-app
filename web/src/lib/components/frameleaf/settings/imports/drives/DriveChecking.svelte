<script lang="ts">
  /**
   * The check is running on the server (FL-1016; the approved prototype's `Checking`, state 06). The
   * server reports how many files it has found so far and not folder by folder, so the count is what
   * shows. A check that stopped says why and offers the way on.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import DriveFoot from '$lib/components/frameleaf/settings/imports/drives/DriveFoot.svelte';
  import DriveProgress from '$lib/components/frameleaf/settings/imports/drives/DriveProgress.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import type { DriveSource, RunProblem } from '$lib/frameleaf/cloud-drives';
  import type { TakeoutResponseDto } from '@frameleaf/sdk';
  import { mdiLaptop } from '@mdi/js';
  import { t } from 'svelte-i18n';

  let {
    source,
    run,
    problem,
    busy = false,
    onFix,
    onRetry,
    onBack,
  }: {
    source: DriveSource;
    run: TakeoutResponseDto;
    /** Why the check stopped, when it did. */
    problem?: RunProblem;
    busy?: boolean;
    /** Sign in again, or enter a new app password. */
    onFix: () => void;
    onRetry: () => void;
    onBack: () => void;
  } = $props();

  const name = $derived(source.name);
  const found = $derived(Math.max(run.counts.files, run.total ?? 0, run.processed));
</script>

<Section title={$t('frameleaf_drive_checking_title')} description={$t('frameleaf_drive_checking_description')}>
  <div class="form">
    {#if problem === 'sign-in'}
      <Notice
        tone="warn"
        title={source.signIn
          ? $t('frameleaf_drive_problem_sign_in_title', { values: { name } })
          : source.keyed
            ? $t('frameleaf_smugmug_authorise_title')
            : $t('frameleaf_drive_problem_password_title', { values: { name } })}
      >
        {#snippet action()}
          <Button variant="primary" onclick={onFix}>
            {source.signIn
              ? $t('frameleaf_drive_sign_in_to', { values: { name } })
              : source.keyed
                ? $t('frameleaf_smugmug_authorise_action')
                : $t('frameleaf_drive_new_password')}
          </Button>
        {/snippet}
        {$t('frameleaf_drive_checking_stopped')}
      </Notice>
    {:else if problem}
      <Notice tone="warn" title={$t('frameleaf_drive_problem_source_title', { values: { name } })}>
        {#snippet action()}
          <Button variant="primary" disabled={busy} onclick={onRetry}>{$t('frameleaf_drive_try_again')}</Button>
        {/snippet}
        {$t('frameleaf_drive_checking_stopped')}
      </Notice>
    {:else}
      <DriveProgress
        label={$t('frameleaf_drive_step_check')}
        text={$t('frameleaf_drive_checking_found', { values: { count: found } })}
      />
      <Notice icon={mdiLaptop} title={$t('frameleaf_drive_leave_title')}>{$t('frameleaf_drive_leave_body')}</Notice>
    {/if}
  </div>
  {#if problem}
    <DriveFoot>
      {#snippet back()}
        <Button onclick={onBack}>{$t('frameleaf_drive_other_folders')}</Button>
      {/snippet}
    </DriveFoot>
  {/if}
</Section>

<style>
  .form {
    display: grid;
    gap: var(--fl-space-5);
    max-width: 640px;
    padding-bottom: var(--fl-space-6);
  }
  @container kit (max-width: 620px) {
    .form {
      padding-bottom: var(--fl-space-4);
    }
  }
</style>
