<script lang="ts" module>
  /**
   * The template library (FL-1970, prototype Automations.jsx `Home`, "Templates"): how many match, a
   * search, the category tabs, and a card per template with its icon, title and description. The first
   * 24 are shown until "Show all"; a search or a category shows every match. Choosing a card hands the
   * template to the page, which asks for its blanks (if any) and opens it unsaved.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import {
    filterTemplates,
    TEMPLATE_CATEGORIES,
    templateText,
    type TemplateCategory,
  } from '$lib/frameleaf/automations';
  import type { PluginTemplateResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAccountBoxOutline,
    mdiAccountCheckOutline,
    mdiAccountGroupOutline,
    mdiAccountMultipleOutline,
    mdiAccountOffOutline,
    mdiAccountQuestionOutline,
    mdiAccountStarOutline,
    mdiAirplane,
    mdiAlertOutline,
    mdiBank,
    mdiBeach,
    mdiBlur,
    mdiBriefcaseOutline,
    mdiBriefcaseVariantOutline,
    mdiCakeVariantOutline,
    mdiCalculatorVariantOutline,
    mdiCalendarHeart,
    mdiCalendarRange,
    mdiCalendarStar,
    mdiCallSplit,
    mdiCameraFrontVariant,
    mdiCameraIris,
    mdiCameraMeteringMatrix,
    mdiCardAccountDetailsOutline,
    mdiCardAccountMailOutline,
    mdiCellphoneArrowDown,
    mdiCellphoneScreenshot,
    mdiCheckCircleOutline,
    mdiChefHat,
    mdiCityVariantOutline,
    mdiClockEditOutline,
    mdiCloudAlertOutline,
    mdiCloudArrowUpOutline,
    mdiCloudCheckOutline,
    mdiCloudCheckVariantOutline,
    mdiCloudUploadOutline,
    mdiCodeBraces,
    mdiCopyright,
    mdiDeleteAlertOutline,
    mdiDogSide,
    mdiDownloadOutline,
    mdiDraw,
    mdiEarth,
    mdiEmoticonOutline,
    mdiFileDocumentAlertOutline,
    mdiFileImageOutline,
    mdiFilmstrip,
    mdiHalloween,
    mdiHeartMultipleOutline,
    mdiHeartOutline,
    mdiHeartPulse,
    mdiHiking,
    mdiHistory,
    mdiHomeHeart,
    mdiHomeOutline,
    mdiHumanCane,
    mdiImageMultipleOutline,
    mdiImageSizeSelectSmall,
    mdiLayersOutline,
    mdiLeaf,
    mdiLockOutline,
    mdiMagnify,
    mdiMapClockOutline,
    mdiMapMarkerOffOutline,
    mdiMapMarkerQuestionOutline,
    mdiMapMarkerRadiusOutline,
    mdiMessageImageOutline,
    mdiMotionPlayOutline,
    mdiMovieOpenCheckOutline,
    mdiPalette,
    mdiPanorama,
    mdiPartyPopper,
    mdiPaw,
    mdiPawOutline,
    mdiPineTree,
    mdiPlayBoxMultipleOutline,
    mdiPlayBoxOutline,
    mdiPlaySpeed,
    mdiQuadcopter,
    mdiReceiptTextOutline,
    mdiRecordRec,
    mdiRing,
    mdiRobotOutline,
    mdiShieldAccountOutline,
    mdiShieldCheckOutline,
    mdiSilverwareForkKnife,
    mdiSnowflake,
    mdiSourceBranch,
    mdiSpeedometerSlow,
    mdiStarCheckOutline,
    mdiStarCircleOutline,
    mdiStarHalfFull,
    mdiStarOutline,
    mdiTagRemoveOutline,
    mdiTextRecognition,
    mdiTimerOutline,
    mdiTimerSandEmpty,
    mdiTruckDeliveryOutline,
    mdiTruckFastOutline,
    mdiVideo4kBox,
    mdiViewDashboardOutline,
    mdiWallpaper,
    mdiWeatherNight,
    mdiWeatherSunset,
    mdiWebhook,
  } from '@mdi/js';
  /** The icons the shipped templates name (their `icon` is an @mdi/js export name); any other gets the automation icon. */
  const ICONS: Record<string, string> = {
    mdiAccountBoxOutline,
    mdiAccountCheckOutline,
    mdiAccountGroupOutline,
    mdiAccountMultipleOutline,
    mdiAccountOffOutline,
    mdiAccountQuestionOutline,
    mdiAccountStarOutline,
    mdiAirplane,
    mdiAlertOutline,
    mdiBank,
    mdiBeach,
    mdiBlur,
    mdiBriefcaseOutline,
    mdiBriefcaseVariantOutline,
    mdiCakeVariantOutline,
    mdiCalculatorVariantOutline,
    mdiCalendarHeart,
    mdiCalendarRange,
    mdiCalendarStar,
    mdiCallSplit,
    mdiCameraFrontVariant,
    mdiCameraIris,
    mdiCameraMeteringMatrix,
    mdiCardAccountDetailsOutline,
    mdiCardAccountMailOutline,
    mdiCellphoneArrowDown,
    mdiCellphoneScreenshot,
    mdiCheckCircleOutline,
    mdiChefHat,
    mdiCityVariantOutline,
    mdiClockEditOutline,
    mdiCloudAlertOutline,
    mdiCloudArrowUpOutline,
    mdiCloudCheckOutline,
    mdiCloudCheckVariantOutline,
    mdiCloudUploadOutline,
    mdiCodeBraces,
    mdiCopyright,
    mdiDeleteAlertOutline,
    mdiDogSide,
    mdiDownloadOutline,
    mdiDraw,
    mdiEarth,
    mdiEmoticonOutline,
    mdiFileDocumentAlertOutline,
    mdiFileImageOutline,
    mdiFilmstrip,
    mdiHalloween,
    mdiHeartMultipleOutline,
    mdiHeartOutline,
    mdiHeartPulse,
    mdiHiking,
    mdiHistory,
    mdiHomeHeart,
    mdiHomeOutline,
    mdiHumanCane,
    mdiImageMultipleOutline,
    mdiImageSizeSelectSmall,
    mdiLayersOutline,
    mdiLeaf,
    mdiLockOutline,
    mdiMapClockOutline,
    mdiMapMarkerOffOutline,
    mdiMapMarkerQuestionOutline,
    mdiMapMarkerRadiusOutline,
    mdiMessageImageOutline,
    mdiMotionPlayOutline,
    mdiMovieOpenCheckOutline,
    mdiPalette,
    mdiPanorama,
    mdiPartyPopper,
    mdiPaw,
    mdiPawOutline,
    mdiPineTree,
    mdiPlayBoxMultipleOutline,
    mdiPlayBoxOutline,
    mdiPlaySpeed,
    mdiQuadcopter,
    mdiReceiptTextOutline,
    mdiRecordRec,
    mdiRing,
    mdiShieldAccountOutline,
    mdiShieldCheckOutline,
    mdiSilverwareForkKnife,
    mdiSnowflake,
    mdiSourceBranch,
    mdiSpeedometerSlow,
    mdiStarCheckOutline,
    mdiStarCircleOutline,
    mdiStarHalfFull,
    mdiStarOutline,
    mdiTagRemoveOutline,
    mdiTextRecognition,
    mdiTimerOutline,
    mdiTimerSandEmpty,
    mdiTruckDeliveryOutline,
    mdiTruckFastOutline,
    mdiVideo4kBox,
    mdiViewDashboardOutline,
    mdiWallpaper,
    mdiWeatherNight,
    mdiWeatherSunset,
    mdiWebhook,
  };
  export const templateIcon = (name: string | undefined) =>
    name && Object.hasOwn(ICONS, name) ? ICONS[name] : mdiRobotOutline;
</script>

<script lang="ts">
  import { t } from 'svelte-i18n';

  let {
    templates,
    onChoose,
  }: {
    /** The templates this server can run. */
    templates: PluginTemplateResponseDto[];
    onChoose: (template: PluginTemplateResponseDto) => void;
  } = $props();

  /** Cards shown before "Show all", as in the prototype. */
  const PAGE = 24;

  /**
   * FL-1978: a template with blocks only Advanced can show carries them as a `tree`.
   * ponytail: read untyped until the SDK is regenerated with the templates that carry one.
   */
  const isAdvanced = (template: PluginTemplateResponseDto) => {
    const tree = (template as { tree?: unknown }).tree;
    return Array.isArray(tree) && tree.length > 0;
  };

  const id = $props.id();
  let category = $state<TemplateCategory>('all');
  let query = $state('');
  let showAll = $state(false);
  const tabs: HTMLButtonElement[] = $state([]);

  const textOf = $derived((template: PluginTemplateResponseDto) => templateText(template, $t));
  /** A category tab is shown only while some template is in it; All always is. */
  const categories = $derived(
    TEMPLATE_CATEGORIES.filter((item) => item === 'all' || filterTemplates(templates, item, '', textOf).length > 0),
  );
  /** The chosen tab, or All once the chosen one has no templates left. */
  const active = $derived(categories.includes(category) ? category : 'all');
  const shown = $derived(filterTemplates(templates, active, query, textOf));
  const visible = $derived(showAll || query.trim() || active !== 'all' ? shown : shown.slice(0, PAGE));

  /** Arrow keys, Home and End move between the category tabs and choose the one they land on. */
  const onTabKey = (event: KeyboardEvent, index: number) => {
    const count = categories.length;
    const moves: Record<string, number> = {
      ArrowRight: (index + 1) % count,
      ArrowLeft: (index - 1 + count) % count,
      Home: 0,
      End: count - 1,
    };
    if (!Object.hasOwn(moves, event.key)) {
      return;
    }
    const next = moves[event.key];
    event.preventDefault();
    category = categories[next];
    tabs[next]?.focus();
  };
</script>

<section class="gallery" aria-labelledby="{id}-heading">
  <div class="gallery-head">
    <h2 id="{id}-heading">
      {$t('automation_templates')}
      <span class="count">{shown.length}</span>
    </h2>
    <label class="search">
      <Icon icon={mdiMagnify} size="18" aria-hidden />
      <input
        type="search"
        aria-label={$t('automation_templates_search')}
        placeholder={$t('automation_templates_search')}
        bind:value={query}
      />
    </label>
  </div>

  <div class="chips" role="tablist" aria-label={$t('automation_template_categories')}>
    {#each categories as item, index (item)}
      <button
        bind:this={tabs[index]}
        type="button"
        role="tab"
        id="{id}-tab-{item}"
        aria-selected={active === item}
        aria-controls="{id}-panel"
        tabindex={active === item ? 0 : -1}
        onclick={() => (category = item)}
        onkeydown={(event) => onTabKey(event, index)}
      >
        {$t(`automation_category_${item}`)}
      </button>
    {/each}
  </div>

  <div role="tabpanel" id="{id}-panel" aria-labelledby="{id}-tab-{active}" tabindex="0">
    {#if visible.length > 0}
      <ul class="grid">
        {#each visible as template (template.key)}
          {@const text = textOf(template)}
          <li>
            <button type="button" class="card" onclick={() => onChoose(template)}>
              <span class="top">
                <span class="icon" aria-hidden="true"><Icon icon={templateIcon(template.icon)} size="22" /></span>
                {#if isAdvanced(template)}<span class="pill">{$t('automation_mode_advanced')}</span>{/if}
              </span>
              <strong>{text.title}</strong>
              <span class="description">{text.description}</span>
            </button>
          </li>
        {/each}
      </ul>
    {:else}
      <p class="empty">
        {query.trim()
          ? $t('automation_templates_none_match', { values: { query: query.trim() } })
          : $t('automation_templates_none')}
      </p>
    {/if}
    {#if visible.length < shown.length}
      <div class="more">
        <Button onclick={() => (showAll = true)}>
          {$t('automation_templates_show_all', { values: { count: shown.length } })}
        </Button>
      </div>
    {/if}
  </div>
</section>

<style>
  /* prototype automations.css `.au-templates-head`, `.au-chips`, `.au-grid` and `.au-template`, on the app's tokens */
  .gallery {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--fl-space-4);
  }
  .gallery-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
  }
  h2 {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    margin: 0;
    font-size: var(--fl-font-headline);
  }
  .count {
    padding: var(--fl-space-half) var(--fl-space-2);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-canvas);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-weight: 600;
  }
  .search {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: var(--fl-control-height);
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-panel);
    color: var(--fl-muted);
  }
  .search:focus-within {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .search input {
    width: 220px;
    min-width: 0;
    min-height: 0;
    padding: 0;
    border: 0;
    background: none;
    color: var(--fl-text);
    font: inherit;
    outline: none;
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
  }
  .chips button {
    min-height: 36px;
    padding: 0 var(--fl-space-4);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-panel);
    color: var(--fl-text);
    font: inherit;
    cursor: pointer;
  }
  .chips button[aria-selected='true'] {
    border-color: var(--fl-accent);
    background: var(--fl-accent);
    color: var(--fl-accent-text);
    font-weight: 600;
  }
  .chips button:focus-visible,
  .card:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(260px, 100%), 1fr));
    gap: var(--fl-space-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .grid li {
    display: grid;
    min-width: 0;
  }
  .card {
    display: grid;
    align-content: start;
    gap: var(--fl-space-3);
    min-width: 0;
    padding: var(--fl-space-4);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
    color: var(--fl-text);
    font: inherit;
    text-align: start;
    cursor: pointer;
  }
  .card:hover {
    border-color: var(--fl-accent);
  }
  .card strong {
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .top {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--fl-space-2);
  }
  /* prototype automations.css `.au-pill.ai`: a template only Advanced can show */
  .pill {
    padding: var(--fl-space-half) var(--fl-space-2);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-ai-soft);
    color: var(--fl-ai);
    font-size: var(--fl-font-micro);
    font-weight: 600;
  }
  .icon {
    display: grid;
    place-items: center;
    width: 44px;
    height: 44px;
    border-radius: var(--fl-radius-control);
    background: var(--fl-accent-soft);
    color: var(--fl-accent);
  }
  .description,
  .empty {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    overflow-wrap: anywhere;
  }
  .empty {
    margin: 0;
  }
  .more {
    display: flex;
    justify-content: center;
    margin-top: var(--fl-space-6);
  }
  @media (max-width: 640px) {
    .gallery-head {
      flex-direction: column;
      align-items: stretch;
    }
    .search input {
      width: 100%;
    }
    /* the tabs scroll sideways on a phone instead of widening the page */
    .chips {
      flex-wrap: nowrap;
      overflow-x: auto;
      padding-bottom: var(--fl-space-1);
    }
    .chips button {
      flex: none;
    }
  }
</style>
