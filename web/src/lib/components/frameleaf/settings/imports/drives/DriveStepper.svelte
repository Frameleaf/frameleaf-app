<script lang="ts">
  /**
   * Where the person is in Connect, Choose folders, Check, Import (the mock's `Stepper`). `at` is the
   * step being done, counted from zero; four means every step is finished.
   */
  import { Icon } from '@frameleaf/ui';
  import { mdiCheck } from '@mdi/js';
  import { t } from 'svelte-i18n';

  /** `names` replaces the four steps: an uploaded export has three (FL-1045). */
  let { at, names }: { at: number; names?: string[] } = $props();

  const steps = $derived(
    names ?? [
      $t('frameleaf_drive_step_connect'),
      $t('frameleaf_drive_step_folders'),
      $t('frameleaf_drive_step_check'),
      $t('frameleaf_drive_step_import'),
    ],
  );
</script>

<ol class="drive-stepper" aria-label={$t('frameleaf_drive_steps')}>
  {#each steps as name, index (index)}
    <li class:is-done={index < at} aria-current={index === at ? 'step' : undefined}>
      <span class="number" aria-hidden="true">
        {#if index < at}<Icon icon={mdiCheck} size="14" />{:else}{index + 1}{/if}
      </span>
      {name}
      {#if index < at}<span class="sr-only">{$t('frameleaf_drive_step_done')}</span>{/if}
    </li>
  {/each}
</ol>

<style>
  .drive-stepper {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-3) var(--fl-space-5);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  li {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }
  li[aria-current='step'] {
    color: var(--fl-text);
    font-weight: 600;
  }
  .number {
    display: grid;
    place-items: center;
    width: 22px;
    height: 22px;
    font-size: var(--fl-font-micro);
    font-weight: 600;
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: 50%;
  }
  li[aria-current='step'] .number {
    color: var(--fl-accent-text);
    background: var(--fl-accent);
    border-color: var(--fl-accent);
  }
  li.is-done .number {
    color: var(--fl-accent);
    border-color: var(--fl-accent);
  }
  /* One line on a phone, as in the mock. */
  @container kit (max-width: 620px) {
    .drive-stepper {
      column-gap: var(--fl-space-3);
    }
    li {
      gap: var(--fl-space-1);
      font-size: var(--fl-font-small);
    }
  }
</style>
