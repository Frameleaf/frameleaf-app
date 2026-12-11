<script lang="ts">
  /**
   * An import at work, paused or stopped (FL-1016; the approved prototype's `Importing`, states 08a
   * to 08f). The server names three reasons an import stops: the drive wants a new sign-in, the
   * library is out of room, or the drive could not be read. It does not tell a drive's download
   * limit from a lost connection, gives no time for another try and no estimate, so none is shown.
   */
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import ConfirmDialog from '$lib/components/frameleaf/ConfirmDialog.svelte';
  import DriveFoot from '$lib/components/frameleaf/settings/imports/drives/DriveFoot.svelte';
  import DriveProgress from '$lib/components/frameleaf/settings/imports/drives/DriveProgress.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import { driveIdentity, runProblem, runProgress, type DriveSource } from '$lib/frameleaf/cloud-drives';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { TakeoutState, type ImportConnectionResponseDto, type TakeoutResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAccountAlertOutline,
    mdiCloudOffOutline,
    mdiHarddisk,
    mdiKeyVariant,
    mdiPause,
    mdiPlay,
    mdiSync,
  } from '@mdi/js';
  import { t } from 'svelte-i18n';

  let {
    source,
    connection,
    run,
    busy = false,
    onPause,
    onResume,
    onCancel,
    onFix,
    onRetry,
  }: {
    source: DriveSource;
    connection: ImportConnectionResponseDto;
    run: TakeoutResponseDto;
    busy?: boolean;
    onPause: () => void;
    onResume: () => void;
    onCancel: () => Promise<void> | void;
    /** Sign in again, or enter a new app password. */
    onFix: () => void;
    /** Carry on from where the import stopped. */
    onRetry: () => void;
  } = $props();

  let asking = $state(false);

  const name = $derived(source.name);
  const progress = $derived(runProgress(run));
  const problem = $derived(runProblem(run, connection));
  const paused = $derived(run.state === TakeoutState.Paused);
  const stopping = $derived(run.state === TakeoutState.Cancelling);
  const stopped = $derived($t('frameleaf_drive_stopped_at', { values: progress }));
  const server = $derived(driveIdentity(connection).nextcloud ? 'Nextcloud' : $t('frameleaf_drive_your_server'));

  const text = $derived($t('frameleaf_drive_progress', { values: progress }));
  const label = $derived($t('frameleaf_drive_step_import'));
</script>

{#if problem === 'sign-in'}
  <Hero
    {label}
    tone="warn"
    icon={source.signIn ? mdiAccountAlertOutline : mdiKeyVariant}
    title={source.signIn
      ? $t('frameleaf_drive_problem_sign_in_title', { values: { name } })
      : source.keyed
        ? $t('frameleaf_smugmug_authorise_title')
        : $t('frameleaf_drive_problem_password_title', { values: { name: server } })}
    body="{stopped} {source.signIn
      ? $t('frameleaf_drive_problem_sign_in_body')
      : source.keyed
        ? $t('frameleaf_smugmug_authorise_body')
        : $t('frameleaf_drive_problem_password_body')}"
  >
    {#snippet actions()}
      <Button variant="primary" onclick={onFix}>
        {source.signIn
          ? $t('frameleaf_drive_sign_in_to', { values: { name } })
          : source.keyed
            ? $t('frameleaf_smugmug_authorise_action')
            : $t('frameleaf_drive_new_password')}
      </Button>
    {/snippet}
    <div class="extra">
      <DriveProgress {label} {text} note={$t('frameleaf_drive_note_stopped')} {...progress} />
    </div>
  </Hero>
{:else if problem === 'space'}
  <Hero
    {label}
    tone="bad"
    icon={mdiHarddisk}
    title={$t('frameleaf_drive_problem_space_title')}
    body="{stopped} {$t('frameleaf_drive_problem_space_body')}"
  >
    {#snippet actions()}
      {#if authManager.user.isAdmin}
        <Button variant="primary" onclick={() => goto(commandCenterUrl('storage'))}
          >{$t('frameleaf_drive_open_storage')}</Button
        >
      {/if}
      <Button disabled={busy} onclick={onRetry}>{$t('frameleaf_drive_carry_on')}</Button>
    {/snippet}
    <div class="extra">
      <DriveProgress {label} {text} note={$t('frameleaf_drive_note_stopped')} {...progress} />
    </div>
  </Hero>
{:else if problem}
  <Hero
    {label}
    tone="warn"
    icon={mdiCloudOffOutline}
    title={$t('frameleaf_drive_problem_source_title', { values: { name } })}
    body={$t('frameleaf_drive_problem_source_body', { values: { name, count: progress.done } })}
  >
    {#snippet actions()}
      <Button disabled={busy} onclick={onRetry}>{$t('frameleaf_drive_try_now')}</Button>
    {/snippet}
    <div class="extra">
      <DriveProgress {label} {text} note={$t('frameleaf_drive_note_stopped')} {...progress} />
    </div>
  </Hero>
{:else}
  <Hero
    {label}
    icon={mdiSync}
    title={$t('frameleaf_drive_importing_title', { values: { name } })}
    body={$t('frameleaf_drive_importing_body')}
  >
    {#snippet actions()}
      <Button disabled={busy || stopping} onclick={paused ? onResume : onPause}>
        <Icon icon={paused ? mdiPlay : mdiPause} size="18" aria-hidden />
        {paused ? $t('frameleaf_drive_carry_on') : $t('frameleaf_drive_pause')}
      </Button>
    {/snippet}
    <div class="extra">
      <DriveProgress
        {label}
        {text}
        note={stopping ? $t('frameleaf_drive_note_stopping') : paused ? $t('frameleaf_drive_note_paused') : undefined}
        {...progress}
      />
    </div>
  </Hero>
{/if}

<div class="foot">
  <DriveFoot>
    {#snippet back()}
      <Button disabled={stopping} onclick={() => (asking = true)}>{$t('frameleaf_drive_cancel_import')}</Button>
    {/snippet}
    <span class="note">{$t('frameleaf_drive_kept')}</span>
  </DriveFoot>
</div>

<ConfirmDialog
  bind:open={asking}
  title={$t('frameleaf_drive_cancel_title')}
  prompt={$t('frameleaf_drive_cancel_body')}
  confirmText={$t('frameleaf_drive_cancel_import')}
  cancelText={$t('frameleaf_drive_cancel_keep')}
  onConfirm={onCancel}
/>

<style>
  .extra {
    padding: 0 var(--fl-space-6) var(--fl-space-6);
  }
  .foot {
    padding: 0 var(--fl-space-2);
  }
</style>
