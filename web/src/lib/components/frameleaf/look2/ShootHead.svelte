<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import { shootSteps, stepAt } from '$lib/frameleaf/look2-clients-pages';
  import { menuName } from '$lib/frameleaf/menu-name';
  import type { Shoot } from '$lib/frameleaf/photography/api';
  import type { ClientsSection, NextAction, OrdersPart } from '$lib/frameleaf/photography/pages';
  import { Icon } from '@frameleaf/ui';
  import { mdiArrowLeft, mdiChevronDown, mdiChevronRight, mdiEyeOutline } from '@mdi/js';
  import type { Snippet } from 'svelte';
  import { t } from 'svelte-i18n';

  /** The top of a shoot in 2.0: its name, what it needs next, and its four steps. */
  let {
    shoot,
    shoots,
    about,
    stage,
    section,
    part,
    lead,
    next,
    busy,
    previewing,
    status,
    onBack,
    onChoose,
    onGo,
    onPreview,
  }: {
    shoot: Shoot;
    shoots: Shoot[];
    about: string;
    /** How far the shoot is, in words. */
    stage: string;
    section: ClientsSection;
    part: OrdersPart;
    /** What the open page is for. */
    lead?: string;
    /** None while the shoot's album cannot be read. */
    next: NextAction | null;
    busy: boolean;
    previewing: boolean;
    /** Saving, or what was saved. */
    status: Snippet;
    onBack: () => void;
    onChoose: (id: string) => void;
    onGo: (section: ClientsSection, part?: OrdersPart) => void;
    onPreview: () => void;
  } = $props();

  const step = $derived(stepAt(section, part));
</script>

<header class="fl2-cl-shoot">
  <button type="button" class="fl2-cl-back" disabled={busy} onclick={onBack}
    ><Icon icon={mdiArrowLeft} size="18" aria-hidden />{$t('frameleaf_photography_shoots')}</button
  >
  <div class="fl2-cl-title">
    <div>
      <!-- named by the shoot alone, not also by the names in the picker -->
      <h1 aria-labelledby="fl2-cl-shoot-name">
        <span id="fl2-cl-shoot-name">{shoot.name}</span>{#if shoots.length > 1}<span class="fl2-cl-pick"
            ><Icon icon={mdiChevronDown} size="24" aria-hidden /><select
              aria-label={$t('frameleaf_photography_current_shoot')}
              title={$t('frameleaf_photography_choose_shoot')}
              value={shoot.id}
              disabled={busy}
              onchange={(event) => onChoose(event.currentTarget.value)}
              >{#each shoots as { id, name } (id)}<option value={id}>{name}</option>{/each}</select
            ></span
          >{/if}
      </h1>
      <p>
        {about} · <span title={$t('frameleaf_photography_shoot_progress')}>{stage}</span>
      </p>
    </div>
    <div class="fl2-cl-actions">
      {@render status()}
      <Button disabled={previewing || shoot.unavailable} onclick={onPreview}
        ><Icon icon={mdiEyeOutline} size="18" aria-hidden />{$t('frameleaf_photography_client_preview')}</Button
      >
    </div>
  </div>
  {#if next}
    <button type="button" class="fl2-cl-next" disabled={busy} onclick={() => onGo(next.section, next.part)}
      ><Icon icon={next.icon} size="22" aria-hidden /><span
        ><small>{$t('frameleaf_clients2_next')}</small><strong>{next.label}</strong></span
      ><Icon icon={mdiChevronRight} size="20" aria-hidden /></button
    >
  {/if}
  <nav class="fl2-cl-steps" aria-label={$t('frameleaf_photography_shoot_sections')}>
    {#each shootSteps as { id, name, part: half, pages } (id)}<button
        type="button"
        aria-current={step?.id === id ? 'page' : undefined}
        disabled={busy}
        onclick={() => onGo(pages[0].section, half)}>{$menuName(name)}</button
      >{/each}
  </nav>
  {#if step && step.pages.length > 1}
    <div class="fl2-cl-pages" role="group" aria-label={$menuName(step.name)}>
      {#each step.pages as page (page.section)}<button
          type="button"
          aria-pressed={section === page.section}
          disabled={busy}
          onclick={() => onGo(page.section)}>{$menuName(page.name)}</button
        >{/each}
    </div>
  {/if}
  {#if lead}<p class="fl2-cl-lead">{lead}</p>{/if}
</header>
