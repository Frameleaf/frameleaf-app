<script lang="ts">
  import { getMemoryOccasions, listPushDevices, runAutoStack, type SidebarSection } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAccountGroupOutline,
    mdiArrowDown,
    mdiArrowUp,
    mdiFolderOutline,
    mdiHistory,
    mdiPinOutline,
    mdiRestore,
  } from '@mdi/js';
  import { isEqual } from 'lodash-es';
  import { onMount } from 'svelte';
  import type { Translations } from 'svelte-i18n';
  import { isChildAccount } from '$lib/frameleaf/child-account';
  import { earlierLinks } from '$lib/frameleaf/earlier-links.svelte';
  import { t } from '$lib/frameleaf/american';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import OwnPreferencesForm from '$lib/components/frameleaf/settings/OwnPreferencesForm.svelte';
  import MySmartAlbums from '$lib/components/frameleaf/settings/intelligence/MySmartAlbums.svelte';
  import SpokenWordsSettings from '$lib/components/frameleaf/settings/intelligence/SpokenWordsSettings.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Select from '$lib/components/frameleaf/settings/kit/Select.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import Tell, { type TellRow } from '$lib/components/frameleaf/settings/kit/Tell.svelte';
  import { isDraftDirty, type AccountPreferenceKey } from '$lib/frameleaf/account-preferences';
  import {
    buildPrimaryDestinations,
    buildRailSections,
    defaultRailCapabilities,
    hiddenRailDestinations,
    SETTINGS_PLACES,
    SIDEBAR_ALL,
    SIDEBAR_PLACES,
    TOP_NAV_DESTINATIONS,
    USUAL_SIDEBAR,
    type RailDestinationId,
  } from '$lib/frameleaf/navigation';
  import {
    OCCASION_REGIONS,
    occasionRegionHelp,
    occasionRegionLabel,
    resolveOccasionRegion,
  } from '$lib/frameleaf/occasions';
  import { look } from '$lib/frameleaf/look.svelte';
  import { createOwnPreferencesDraft } from '$lib/frameleaf/own-preferences-draft';
  import { browserTimeZone } from '$lib/frameleaf/time-zones';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';

  type ToolSwitchKey =
    | 'clients.enabled'
    | 'folders.enabled'
    | 'folders.sidebarWeb'
    | 'memories.enabled'
    | 'memories.sidebarWeb'
    | 'people.enabled'
    | 'people.sidebarWeb'
    | 'ratings.enabled'
    | 'autoStack.enabled'
    | 'sharedLinks.enabled'
    | 'sharedLinks.sidebarWeb'
    | 'tags.enabled'
    | 'tags.sidebarWeb'
    | 'cast.gCastEnabled'
    | 'recentlyAdded.sidebarWeb'
    | 'pets.sidebarWeb'
    | 'bestPhotos.enabled'
    | 'bestPhotos.sidebarWeb';

  interface ToolDescriptor {
    id: string;
    useKey?: ToolSwitchKey;
    sidebarKey?: ToolSwitchKey;
    railId?: RailDestinationId;
  }

  interface SidebarPreviewEntry {
    id: string;
    icon: string;
    label: string;
    fixed?: boolean;
  }

  const ALL_TOOLS: ToolDescriptor[] = [
    { id: 'folders', useKey: 'folders.enabled', sidebarKey: 'folders.sidebarWeb', railId: 'folders' },
    { id: 'memories', useKey: 'memories.enabled', sidebarKey: 'memories.sidebarWeb', railId: 'memories' },
    { id: 'people', useKey: 'people.enabled', sidebarKey: 'people.sidebarWeb', railId: 'people' },
    { id: 'pets', sidebarKey: 'pets.sidebarWeb', railId: 'people' },
    { id: 'shared_links', useKey: 'sharedLinks.enabled', sidebarKey: 'sharedLinks.sidebarWeb', railId: 'sharedLinks' },
    { id: 'tags', useKey: 'tags.enabled', sidebarKey: 'tags.sidebarWeb', railId: 'tags' },
    { id: 'ratings', useKey: 'ratings.enabled' },
    { id: 'autostack', useKey: 'autoStack.enabled' },
    { id: 'cast', useKey: 'cast.gCastEnabled' },
    { id: 'clients', useKey: 'clients.enabled' },
    { id: 'recent', sidebarKey: 'recentlyAdded.sidebarWeb', railId: 'recentlyAdded' },
    { id: 'best', useKey: 'bestPhotos.enabled', sidebarKey: 'bestPhotos.sidebarWeb', railId: 'bestPhotos' },
  ];
  // A child account can't make public links, so it has no Shared Links to turn on, unless some are left from before.
  const TOOL_CATALOG = $derived(
    ALL_TOOLS.filter(({ id }) => id !== 'shared_links' || !isChildAccount() || earlierLinks.any),
  );

  const TOP_BAR_KEYS = TOP_NAV_DESTINATIONS.map(({ key }) => `topNav.${key}` as const);
  const SIDEBAR_PLACE_KEYS = SIDEBAR_PLACES.map((id) => `sidebar.${id}` as const);
  const SIDEBAR_GROUP_KEYS = [
    'sidebar.recentAlbums',
    'sidebar.allAlbums',
    'sidebar.allShared',
    'sidebar.sharedSpaces',
    'sidebar.feed',
  ] as const;
  const SIDEBAR_LAYOUT_KEYS = [
    'sidebar.recentAlbumsCount',
    'sidebar.albumsCount',
    'sidebar.spacesCount',
    'sidebar.sectionOrder',
  ] as const;

  const AUTO_STACK_PREF_KEYS: readonly AccountPreferenceKey[] = [
    'autoStack.enabled',
    'autoStack.rawJpeg',
    'autoStack.rawJpegPrimary',
    'autoStack.filenameSuffixes',
    'autoStack.preferSuffixOnTop',
  ];

  const DURATION_CHOICES = [3, 5, 8];
  const FACE_MIN_CHOICES = [1, 3, 5, 10];
  const SECTION_TITLE_KEYS: Record<SidebarSection, Translations> = {
    shared: 'shared',
    explore: 'explore',
    albums: 'albums',
  };

  const isDefaultSidebarSwitchOn = (key: (typeof SIDEBAR_PLACE_KEYS)[number] | (typeof SIDEBAR_GROUP_KEYS)[number]) =>
    SETTINGS_PLACES.every((id) => key !== `sidebar.${id}`);

  const PREF_KEYS: AccountPreferenceKey[] = [
    'clients.enabled',
    'folders.enabled',
    'folders.sidebarWeb',
    'memories.enabled',
    'memories.sidebarWeb',
    'memories.duration',
    'memories.occasions',
    'memories.occasionRegion',
    'memories.onThisDayPush',
    'memories.pushTime',
    'memories.pushTimeZone',
    'people.enabled',
    'people.sidebarWeb',
    'people.minimumFaces',
    'people.includeArchived',
    'ratings.enabled',
    'autoStack.enabled',
    'autoStack.rawJpeg',
    'autoStack.rawJpegPrimary',
    'autoStack.filenameSuffixes',
    'autoStack.preferSuffixOnTop',
    'sharedLinks.enabled',
    'sharedLinks.sidebarWeb',
    'tags.enabled',
    'tags.sidebarWeb',
    'cast.gCastEnabled',
    'recentlyAdded.sidebarWeb',
    'pets.sidebarWeb',
    'bestPhotos.enabled',
    'bestPhotos.sidebarWeb',
    ...TOP_BAR_KEYS,
    ...SIDEBAR_PLACE_KEYS,
    ...SIDEBAR_GROUP_KEYS,
    ...SIDEBAR_LAYOUT_KEYS,
  ];

  /** 2.0 chooses where each page appears per view (ToolsLayout); this page keeps what each feature does. */
  const shell = $derived(look.shell);
  const prefs = createOwnPreferencesDraft(PREF_KEYS);
  const current = $derived(prefs.draft);
  const castBlockedByAdmin = $derived(current['cast.adminDisabled']);

  let parentAvailable = $state(true);
  let pushDeviceAvailable = $state(true);
  let stackJobState = $state<'idle' | 'running' | 'queued' | 'error'>('idle');

  onMount(() => {
    getMemoryOccasions()
      .then((res) => {
        parentAvailable = res.hasParent;
      })
      .catch(() => {});
    listPushDevices()
      .then(({ devices }) => {
        pushDeviceAvailable = devices.length > 0;
      })
      .catch(() => {});
  });

  const labelForTool = (tool: ToolDescriptor) => $t(`frameleaf_prefs_tools_${tool.id}` as Translations);

  const toolTableRows = $derived(
    TOOL_CATALOG.filter((tool) => !shell || tool.useKey).map((tool): TellRow => ({
      id: tool.id,
      label: labelForTool(tool),
      help:
        tool.id === 'cast' && castBlockedByAdmin
          ? $t('frameleaf_prefs_tools_cast_admin_off')
          : $t(`frameleaf_prefs_tools_${tool.id}_help` as Translations),
    })),
  );

  const findToolForRow = (row: TellRow) => TOOL_CATALOG.find((tool) => tool.id === row.id)!;

  const activeSidebarTools = $derived(
    TOOL_CATALOG.filter(
      (tool) => tool.sidebarKey && current[tool.sidebarKey] && (!tool.useKey || current[tool.useKey]),
    ),
  );

  const isSidebarToolActive = (id: string) => activeSidebarTools.some((tool) => tool.id === id);

  const hiddenDestinations = $derived(
    new Set<RailDestinationId>([
      ...hiddenRailDestinations(
        Object.fromEntries(
          [...SIDEBAR_PLACES, 'allAlbums' as const, 'allShared' as const, 'feed' as const].map((id) => [
            id,
            current[`sidebar.${id}`],
          ]),
        ),
        isSidebarToolActive('best'),
      ),
      ...(authManager.isPurchased ? (['support'] as const) : []),
    ]),
  );

  const computedRailSections = $derived(
    buildRailSections(
      {
        search: featureFlagsManager.value.search,
        map: featureFlagsManager.value.map,
        trash: featureFlagsManager.value.trash,
        recentlyAdded: isSidebarToolActive('recent'),
        people: isSidebarToolActive('people'),
        pets: isSidebarToolActive('pets'),
        memories: isSidebarToolActive('memories'),
        tags: isSidebarToolActive('tags'),
        folders: isSidebarToolActive('folders'),
        sharedLinks: isSidebarToolActive('shared_links'),
        prints: featureFlagsManager.value.prints,
      },
      hiddenDestinations,
      current['sidebar.sectionOrder'],
    ),
  );

  const previewGroups = $derived(
    (['library', ...current['sidebar.sectionOrder'], 'footer'] as const)
      .map((sectionId) => {
        const railGroup = computedRailSections.find((item) => item.id === sectionId);
        const entries: SidebarPreviewEntry[] = (railGroup?.destinations ?? []).map((dest) => ({
          id: dest.id,
          icon: dest.icon,
          label: $t(dest.labelKey),
          fixed: dest.id === 'library' || dest.id === 'settings',
        }));

        if (sectionId === 'albums') {
          entries.unshift(
            { id: 'pinned', icon: mdiPinOutline, label: $t('frameleaf_prefs_sidebar_pinned') },
            ...(current['sidebar.recentAlbums']
              ? [{ id: 'recent', icon: mdiHistory, label: $t('frameleaf_prefs_sidebar_recent') }]
              : []),
          );
          const albumLimit = current['sidebar.albumsCount'];
          if (albumLimit !== 0) {
            entries.push({
              id: 'yours',
              icon: mdiFolderOutline,
              label:
                albumLimit === SIDEBAR_ALL
                  ? $t('frameleaf_prefs_sidebar_every_album')
                  : $t('frameleaf_prefs_sidebar_first_albums', { values: { count: albumLimit } }),
            });
          }
        }

        if (sectionId === 'shared' && current['sidebar.sharedSpaces']) {
          entries.unshift({ id: 'spaces', icon: mdiAccountGroupOutline, label: $t('frameleaf_shared_spaces') });
        }

        return {
          id: sectionId,
          labelKey: sectionId === 'albums' ? ('albums' as Translations) : railGroup?.labelKey,
          items: entries,
        };
      })
      .filter(({ items }) => items.length > 0),
  );

  const totalPreviewEntries = $derived(previewGroups.reduce((sum, group) => sum + group.items.length, 0));

  const topNavItems = $derived.by(() => {
    const primary = buildPrimaryDestinations();
    return TOP_NAV_DESTINATIONS.flatMap(({ key, id }) => {
      const dest = primary.find((entry) => entry.id === id);
      return dest ? [{ id: key, key: `topNav.${key}` as const, icon: dest.icon, label: $t(dest.labelKey) }] : [];
    });
  });

  const placeItems = $derived.by(() => {
    const allDestinations = buildRailSections({
      ...defaultRailCapabilities(),
      search: true,
      map: featureFlagsManager.value.map,
      trash: featureFlagsManager.value.trash,
    }).flatMap(({ destinations }) => destinations);

    return SIDEBAR_PLACES.flatMap((id) => {
      const dest = allDestinations.find((entry) => entry.id === id);
      return dest ? [{ id, key: `sidebar.${id}` as const, icon: dest.icon, label: $t(dest.labelKey) }] : [];
    });
  });

  const matchesUsualSidebar = $derived(
    [...SIDEBAR_PLACE_KEYS, ...SIDEBAR_GROUP_KEYS].every((key) => current[key] === isDefaultSidebarSwitchOn(key)) &&
      current['sidebar.recentAlbumsCount'] === USUAL_SIDEBAR.recentAlbumsCount &&
      current['sidebar.albumsCount'] === USUAL_SIDEBAR.albumsCount &&
      current['sidebar.spacesCount'] === USUAL_SIDEBAR.spacesCount &&
      isEqual(current['sidebar.sectionOrder'], USUAL_SIDEBAR.sectionOrder),
  );

  function restoreDefaultSidebar() {
    for (const key of [...SIDEBAR_PLACE_KEYS, ...SIDEBAR_GROUP_KEYS]) {
      prefs.set(key, isDefaultSidebarSwitchOn(key));
    }
    prefs.set('sidebar.recentAlbumsCount', USUAL_SIDEBAR.recentAlbumsCount);
    prefs.set('sidebar.albumsCount', USUAL_SIDEBAR.albumsCount);
    prefs.set('sidebar.spacesCount', USUAL_SIDEBAR.spacesCount);
    prefs.set('sidebar.sectionOrder', USUAL_SIDEBAR.sectionOrder);
  }

  function buildCountChoices(presets: number[], savedValue: number, includeAll = true) {
    const merged = [...new Set([...presets, ...(savedValue > 0 ? [savedValue] : [])])].sort((a, b) => a - b);
    return [
      { value: '0', label: $t('none') },
      ...merged.map((num) => ({ value: String(num), label: String(num) })),
      ...(includeAll ? [{ value: String(SIDEBAR_ALL), label: $t('all') }] : []),
    ];
  }

  function updateCountWithToggle(
    toggleKey: 'sidebar.recentAlbums' | 'sidebar.sharedSpaces',
    countKey: 'sidebar.recentAlbumsCount' | 'sidebar.spacesCount',
    count: number,
  ) {
    prefs.set(toggleKey, count !== 0);
    if (count !== 0) {
      prefs.set(countKey, count);
    }
  }

  function reorderSection(index: number, delta: number) {
    const nextOrder = [...current['sidebar.sectionOrder']];
    const [moved] = nextOrder.splice(index, 1);
    nextOrder.splice(index + delta, 0, moved);
    prefs.set('sidebar.sectionOrder', nextOrder);
  }

  function buildNumericOptions(
    presets: number[],
    baselineVal: number | null | undefined,
    unitKey: Translations,
    customKey: Translations,
  ) {
    const items = presets.map((val) => ({ value: String(val), label: $t(unitKey, { values: { count: val } }) }));
    if (typeof baselineVal === 'number' && !presets.includes(baselineVal)) {
      items.push({ value: String(baselineVal), label: $t(customKey, { values: { count: baselineVal } }) });
    }
    return items;
  }

  function updatePushTime(timeValue: string) {
    if (!timeValue) {
      return;
    }
    prefs.set('memories.pushTime', timeValue);
    prefs.set('memories.pushTimeZone', browserTimeZone());
  }

  const resolvedOccasionRegion = $derived(
    resolveOccasionRegion(current['memories.occasionRegion'], authManager.preferences?.notifications?.locale),
  );

  const hasUnsavedAutoStack = $derived(isDraftDirty(prefs.baseline, current, AUTO_STACK_PREF_KEYS) || prefs.saving);
  const formattedSuffixList = $derived(current['autoStack.filenameSuffixes'].join(', '));

  function sanitizeSuffixInput(input: string): string[] {
    const seenLower = new Set<string>();
    const cleaned: string[] = [];
    for (const token of input.split(',')) {
      const trimmed = token.trim();
      if (!trimmed || trimmed.length > 40 || /[/\\\0]/.test(trimmed)) {
        continue;
      }
      const lower = trimmed.toLowerCase();
      if (seenLower.has(lower)) {
        continue;
      }
      seenLower.add(lower);
      cleaned.push(trimmed);
      if (cleaned.length >= 20) {
        break;
      }
    }
    return cleaned;
  }

  async function runAutoStackJob() {
    if (stackJobState === 'running' || hasUnsavedAutoStack) {
      return;
    }
    stackJobState = 'running';
    try {
      await runAutoStack();
      stackJobState = 'queued';
    } catch {
      stackJobState = 'error';
    }
  }
</script>

{#snippet features()}
  <Section
    title={$t(shell ? 'frameleaf_look_features' : 'frameleaf_prefs_tools_yours')}
    description={$t(shell ? 'frameleaf_look_features_description' : 'frameleaf_prefs_tools_yours_description')}
  >
    <Tell
      heading={$t('frameleaf_prefs_tools_heading')}
      columns={[$t('frameleaf_prefs_tools_column_use'), ...(shell ? [] : [$t('frameleaf_prefs_tools_column_sidebar')])]}
      rows={toolTableRows}
    >
      {#snippet detail(row)}
        {#if row.id === 'memories' && current['memories.enabled']}
          <details class="options">
            <summary>{$t('frameleaf_prefs_tools_memories_options')}</summary>
            <Row
              label={$t('frameleaf_prefs_tools_memories_duration')}
              help={$t('frameleaf_prefs_tools_memories_duration_help')}
            >
              <SegmentedControl
                label={$t('frameleaf_prefs_tools_memories_duration')}
                options={buildNumericOptions(
                  DURATION_CHOICES,
                  prefs.baseline['memories.duration'],
                  'frameleaf_prefs_tools_seconds',
                  'frameleaf_prefs_tools_custom_seconds',
                )}
                value={String(current['memories.duration'])}
                onChange={(val) => prefs.set('memories.duration', Number(val))}
              />
            </Row>

            <Row
              label={$t('frameleaf_prefs_tools_memories_occasions')}
              help={parentAvailable
                ? $t('frameleaf_prefs_tools_memories_occasions_help')
                : $t('frameleaf_prefs_tools_memories_occasions_needs_family')}
            >
              <Switch
                label={$t('frameleaf_prefs_tools_memories_occasions')}
                checked={parentAvailable && current['memories.occasions']}
                held={!parentAvailable}
                onChange={(val) => prefs.set('memories.occasions', val)}
              />
            </Row>

            {#if parentAvailable && current['memories.occasions']}
              <Row
                label={$t('frameleaf_prefs_tools_memories_occasion_region')}
                help={$t(occasionRegionHelp(resolvedOccasionRegion))}
              >
                <Select
                  label={$t('frameleaf_prefs_tools_memories_occasion_region_label')}
                  value={resolvedOccasionRegion}
                  options={OCCASION_REGIONS.map((region) => ({
                    value: region,
                    label: $t(occasionRegionLabel(region)),
                  }))}
                  onChange={(val) => prefs.set('memories.occasionRegion', val)}
                />
              </Row>
            {/if}

            <Row
              label={$t('frameleaf_prefs_tools_memories_day')}
              help={pushDeviceAvailable
                ? $t('frameleaf_prefs_tools_memories_day_help')
                : $t('frameleaf_prefs_tools_memories_day_no_devices')}
            >
              <Switch
                label={$t('frameleaf_prefs_tools_memories_day')}
                checked={pushDeviceAvailable && current['memories.onThisDayPush']}
                held={!pushDeviceAvailable}
                onChange={(val) => prefs.set('memories.onThisDayPush', val)}
              />
            </Row>

            {#if pushDeviceAvailable && current['memories.onThisDayPush']}
              <Row
                label={$t('frameleaf_prefs_tools_memories_day_time')}
                help={current['memories.pushTimeZone']
                  ? $t('frameleaf_prefs_tools_memories_day_time_help', {
                      values: { zone: current['memories.pushTimeZone'] },
                    })
                  : $t('frameleaf_prefs_tools_memories_day_time_help_server')}
              >
                <input
                  type="time"
                  aria-label={$t('frameleaf_prefs_tools_memories_day_time_label')}
                  value={current['memories.pushTime']}
                  onchange={(event) => updatePushTime(event.currentTarget.value)}
                />
              </Row>
            {/if}
          </details>
        {:else if row.id === 'people' && current['people.enabled']}
          <details class="options">
            <summary>{$t('frameleaf_prefs_tools_people_options')}</summary>
            <Row
              label={$t('frameleaf_prefs_tools_people_archived')}
              help={$t('frameleaf_prefs_tools_people_archived_help')}
            >
              <Switch
                label={$t('frameleaf_prefs_tools_people_archived')}
                checked={current['people.includeArchived']}
                onChange={(val) => prefs.set('people.includeArchived', val)}
              />
            </Row>
            <Row
              label={$t('frameleaf_prefs_tools_people_minimum')}
              help={$t('frameleaf_prefs_tools_people_minimum_help')}
            >
              <SegmentedControl
                label={$t('frameleaf_prefs_tools_people_minimum')}
                options={buildNumericOptions(
                  FACE_MIN_CHOICES,
                  prefs.baseline['people.minimumFaces'],
                  'frameleaf_prefs_tools_photos',
                  'frameleaf_prefs_tools_custom_photos',
                )}
                value={String(current['people.minimumFaces'])}
                onChange={(val) => prefs.set('people.minimumFaces', Number(val))}
              />
            </Row>
          </details>
        {:else if row.id === 'autostack' && current['autoStack.enabled']}
          <details class="options">
            <summary>{$t('frameleaf_prefs_tools_autostack_options')}</summary>
            <Row
              label={$t('frameleaf_prefs_tools_autostack_raw_jpeg')}
              help={$t('frameleaf_prefs_tools_autostack_raw_jpeg_help')}
            >
              <Switch
                label={$t('frameleaf_prefs_tools_autostack_raw_jpeg')}
                checked={current['autoStack.rawJpeg']}
                onChange={(val) => prefs.set('autoStack.rawJpeg', val)}
              />
            </Row>

            {#if current['autoStack.rawJpeg']}
              <Row
                label={$t('frameleaf_prefs_tools_autostack_raw_jpeg_primary')}
                help={$t('frameleaf_prefs_tools_autostack_raw_jpeg_primary_help')}
              >
                <SegmentedControl
                  label={$t('frameleaf_prefs_tools_autostack_raw_jpeg_primary')}
                  options={[
                    { value: 'jpeg', label: $t('frameleaf_prefs_tools_autostack_primary_jpeg') },
                    { value: 'raw', label: $t('frameleaf_prefs_tools_autostack_primary_raw') },
                  ]}
                  value={current['autoStack.rawJpegPrimary']}
                  onChange={(val) => prefs.set('autoStack.rawJpegPrimary', val === 'raw' ? 'raw' : 'jpeg')}
                />
              </Row>
            {/if}

            <Row
              label={$t('frameleaf_prefs_tools_autostack_suffixes')}
              help={$t('frameleaf_prefs_tools_autostack_suffixes_help')}
            >
              <input
                type="text"
                class="suffix-input"
                aria-label={$t('frameleaf_prefs_tools_autostack_suffixes')}
                value={formattedSuffixList}
                placeholder="_edited, -Edit, _HDR, _PANO"
                onchange={(event) =>
                  prefs.set('autoStack.filenameSuffixes', sanitizeSuffixInput(event.currentTarget.value))}
              />
            </Row>

            {#if current['autoStack.filenameSuffixes'].length > 0}
              <Row
                label={$t('frameleaf_prefs_tools_autostack_prefer_suffix')}
                help={$t('frameleaf_prefs_tools_autostack_prefer_suffix_help')}
              >
                <Switch
                  label={$t('frameleaf_prefs_tools_autostack_prefer_suffix')}
                  checked={current['autoStack.preferSuffixOnTop']}
                  onChange={(val) => prefs.set('autoStack.preferSuffixOnTop', val)}
                />
              </Row>
            {/if}

            <Row
              label={$t('frameleaf_prefs_tools_autostack_run')}
              help={hasUnsavedAutoStack
                ? $t('frameleaf_prefs_tools_autostack_run_save_first')
                : stackJobState === 'queued'
                  ? $t('frameleaf_prefs_tools_autostack_run_queued')
                  : stackJobState === 'error'
                    ? $t('frameleaf_prefs_tools_autostack_run_error')
                    : $t('frameleaf_prefs_tools_autostack_run_help')}
            >
              <Button
                disabled={hasUnsavedAutoStack || stackJobState === 'running'}
                onclick={() => void runAutoStackJob()}
              >
                {$t(
                  stackJobState === 'running'
                    ? 'frameleaf_prefs_tools_autostack_running'
                    : 'frameleaf_prefs_tools_autostack_run_button',
                )}
              </Button>
            </Row>
          </details>
        {/if}
      {/snippet}

      {#snippet cell(row, colIndex)}
        {@const tool = findToolForRow(row)}
        {@const prefKey = colIndex === 0 ? tool.useKey : tool.sidebarKey}
        {#if prefKey}
          <Switch
            label={$t(colIndex === 0 ? 'frameleaf_prefs_tools_use' : 'frameleaf_prefs_tools_show', {
              values: { tool: row.label },
            })}
            checked={current[prefKey]}
            held={colIndex === 0
              ? tool.id === 'cast' && castBlockedByAdmin
              : tool.useKey !== undefined && !current[tool.useKey]}
            onChange={(val) => prefs.set(prefKey, val)}
          />
        {:else}
          {colIndex === 0 ? $t('frameleaf_prefs_tools_always') : $t('frameleaf_prefs_tools_no_sidebar')}
        {/if}
      {/snippet}
    </Tell>
  </Section>
{/snippet}

<OwnPreferencesForm store={prefs}>
  <KitPage>
    {#if shell}
      <shell.ToolsLayout>
        {@render features()}
        <MySmartAlbums />
        <SpokenWordsSettings />
      </shell.ToolsLayout>
    {:else}
      <div class="columns">
        <div class="stack">
          {@render features()}

          <Section title={$t('frameleaf_prefs_top_nav')} description={$t('frameleaf_prefs_top_nav_description')}>
            <div class="places">
              {#each topNavItems as item (item.id)}
                <div class="place">
                  <Icon icon={item.icon} size="18" aria-hidden={true} />
                  <span>{item.label}</span>
                  <Switch
                    label={$t('frameleaf_prefs_top_nav_show', { values: { workspace: item.label } })}
                    checked={current[item.key]}
                    onChange={(val) => prefs.set(item.key, val)}
                  />
                </div>
              {/each}
            </div>
          </Section>

          <Section
            title={$t('frameleaf_prefs_sidebar_places')}
            description={$t('frameleaf_prefs_sidebar_places_description')}
          >
            {#snippet action()}
              {#if !matchesUsualSidebar}
                <Button onclick={restoreDefaultSidebar}>
                  <Icon icon={mdiRestore} size="18" aria-hidden={true} />
                  {$t('frameleaf_prefs_sidebar_usual')}
                </Button>
              {/if}
            {/snippet}

            <div class="places">
              {#each placeItems as item (item.id)}
                <div class="place">
                  <Icon icon={item.icon} size="18" aria-hidden={true} />
                  <span>{item.label}</span>
                  <Switch
                    label={$t('frameleaf_prefs_tools_show', { values: { tool: item.label } })}
                    checked={current[item.key]}
                    onChange={(val) => prefs.set(item.key, val)}
                  />
                </div>
              {/each}
            </div>
          </Section>

          <Section
            title={$t('frameleaf_prefs_sidebar_albums')}
            description={$t('frameleaf_prefs_sidebar_albums_description')}
          >
            <Row label={$t('frameleaf_prefs_sidebar_recent')} help={$t('frameleaf_prefs_sidebar_recent_help')}>
              <SegmentedControl
                label={$t('frameleaf_prefs_sidebar_recent_count')}
                options={buildCountChoices([3, 5, 10], prefs.baseline['sidebar.recentAlbumsCount'], false)}
                value={current['sidebar.recentAlbums'] ? String(current['sidebar.recentAlbumsCount']) : '0'}
                onChange={(val) =>
                  updateCountWithToggle('sidebar.recentAlbums', 'sidebar.recentAlbumsCount', Number(val))}
              />
            </Row>

            <Row label={$t('frameleaf_rail_your_albums')} help={$t('frameleaf_prefs_sidebar_your_albums_help')}>
              <SegmentedControl
                label={$t('frameleaf_prefs_sidebar_your_albums_count')}
                options={buildCountChoices([10, 25, 50], prefs.baseline['sidebar.albumsCount'])}
                value={String(current['sidebar.albumsCount'])}
                onChange={(val) => prefs.set('sidebar.albumsCount', Number(val))}
              />
            </Row>

            <Row label={$t('all_albums')} help={$t('frameleaf_prefs_sidebar_all_albums_help')}>
              <Switch
                label={$t('frameleaf_prefs_tools_show', { values: { tool: $t('all_albums') } })}
                checked={current['sidebar.allAlbums']}
                onChange={(val) => prefs.set('sidebar.allAlbums', val)}
              />
            </Row>
          </Section>

          <Section
            title={$t('frameleaf_prefs_sidebar_shared')}
            description={$t('frameleaf_prefs_sidebar_shared_description')}
          >
            <Row label={$t('frameleaf_shared_spaces')} help={$t('frameleaf_prefs_sidebar_spaces_help')}>
              <SegmentedControl
                label={$t('frameleaf_prefs_sidebar_spaces_count')}
                options={buildCountChoices([5, 10], prefs.baseline['sidebar.spacesCount'])}
                value={current['sidebar.sharedSpaces'] ? String(current['sidebar.spacesCount']) : '0'}
                onChange={(val) => updateCountWithToggle('sidebar.sharedSpaces', 'sidebar.spacesCount', Number(val))}
              />
            </Row>

            <Row label={$t('frameleaf_feed_title')} help={$t('frameleaf_prefs_sidebar_feed_help')}>
              <Switch
                label={$t('frameleaf_prefs_tools_show', { values: { tool: $t('frameleaf_feed_title') } })}
                checked={current['sidebar.feed']}
                onChange={(val) => prefs.set('sidebar.feed', val)}
              />
            </Row>

            <Row label={$t('frameleaf_rail_all_shared')} help={$t('frameleaf_prefs_sidebar_all_shared_help')}>
              <Switch
                label={$t('frameleaf_prefs_tools_show', { values: { tool: $t('frameleaf_rail_all_shared') } })}
                checked={current['sidebar.allShared']}
                onChange={(val) => prefs.set('sidebar.allShared', val)}
              />
            </Row>
          </Section>

          <Section title={$t('frameleaf_prefs_sidebar_layout')}>
            <Row label={$t('frameleaf_prefs_sidebar_order')} help={$t('frameleaf_prefs_sidebar_order_help')}>
              <ol class="order">
                {#each current['sidebar.sectionOrder'] as sectionId, idx (sectionId)}
                  {@const sectionLabel = $t(SECTION_TITLE_KEYS[sectionId])}
                  <li>
                    <span>{sectionLabel}</span>
                    <Button
                      label={$t('frameleaf_studio_site_move_up', { values: { section: sectionLabel } })}
                      disabled={idx === 0}
                      onclick={() => reorderSection(idx, -1)}
                    >
                      <Icon icon={mdiArrowUp} size="16" aria-hidden={true} />
                    </Button>
                    <Button
                      label={$t('frameleaf_studio_site_move_down', { values: { section: sectionLabel } })}
                      disabled={idx === current['sidebar.sectionOrder'].length - 1}
                      onclick={() => reorderSection(idx, 1)}
                    >
                      <Icon icon={mdiArrowDown} size="16" aria-hidden={true} />
                    </Button>
                  </li>
                {/each}
              </ol>
            </Row>
          </Section>
        </div>

        <aside class="preview fl-continuous-corners" aria-label={$t('frameleaf_prefs_tools_sidebar')}>
          <h2>{$t('frameleaf_prefs_tools_sidebar')}</h2>
          {#each previewGroups as group (group.id)}
            {#if group.labelKey}
              <h3 id="preview-{group.id}">{$t(group.labelKey)}</h3>
            {/if}
            <ul aria-labelledby={group.labelKey ? `preview-${group.id}` : undefined}>
              {#each group.items as entry (entry.id)}
                <li class:is-fixed={entry.fixed}>
                  <Icon icon={entry.icon} size="18" aria-hidden={true} />{entry.label}
                </li>
              {/each}
            </ul>
          {/each}
          <p>{$t('frameleaf_prefs_sidebar_count', { values: { count: totalPreviewEntries } })}</p>
        </aside>
      </div>

      <MySmartAlbums />
      <SpokenWordsSettings />
    {/if}
  </KitPage>
</OwnPreferencesForm>

<style>
  .columns {
    display: grid;
    grid-template-columns: minmax(0, 1.35fr) minmax(240px, 0.65fr);
    gap: var(--fl-space-6);
    align-items: start;
  }

  @container kit (max-width: 860px) {
    .columns {
      grid-template-columns: 1fr;
    }
  }

  .stack {
    display: grid;
    gap: var(--fl-space-6);
    min-width: 0;
  }

  .places {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
    gap: var(--fl-space-2) var(--fl-space-6);
    padding-bottom: var(--fl-space-4);
  }

  .place {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    min-height: 44px;
  }

  .place > span {
    flex: 1;
    font-weight: 600;
  }

  .place > :global(svg) {
    color: var(--fl-muted);
  }

  .order {
    display: grid;
    gap: var(--fl-space-1);
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .order li {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
  }

  .order span {
    flex: 1;
    min-width: 96px;
    font-weight: 600;
  }

  .preview {
    position: sticky;
    top: var(--fl-space-6);
    display: grid;
    gap: var(--fl-space-4);
    padding: var(--fl-space-6);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }

  .preview h2 {
    margin: 0;
    color: var(--fl-muted);
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.8px;
    text-transform: uppercase;
  }

  .preview h3 {
    margin: 0 0 calc(var(--fl-space-2) * -1);
    padding: 0 var(--fl-space-3);
    color: var(--fl-muted);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.8px;
    text-transform: uppercase;
  }

  .preview ul {
    display: grid;
    gap: var(--fl-space-1);
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .preview li {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    min-height: 36px;
    padding: 0 var(--fl-space-3);
    border-radius: var(--fl-radius-control);
    font-size: 13px;
  }

  .preview li :global(svg) {
    color: var(--fl-muted);
  }

  .preview li.is-fixed {
    color: var(--fl-muted);
  }

  .preview p {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }

  .options summary {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-weight: 600;
    cursor: pointer;
  }

  .suffix-input {
    width: min(100%, 300px);
    min-height: 36px;
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
    color: var(--fl-text);
    font-size: 13px;
  }
</style>
