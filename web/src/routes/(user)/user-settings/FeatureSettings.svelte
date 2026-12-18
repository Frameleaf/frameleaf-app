<script lang="ts">
  /**
   * Your preferences › Tools & sidebar (FL-368, after the approved prototype
   * `settings-v2/server/preferences.jsx`; the preferences are FL-77's). One row per tool with what
   * you get, then "Use" and "Show in sidebar" side by side, so the pair of switches each tool had
   * reads as one thing.
   *
   * Each switch is still its own preference: a sidebar switch keeps its value and is only held back
   * while its tool is off. These switches choose tools and navigation; they never restrict access.
   * While an administrator has turned casting off, that switch is held and never sent.
   *
   * The two numbers became a few choices. A number saved outside them (from another app or the API)
   * is shown as "Custom" and kept until another choice replaces it. Changes wait for the Save bar.
   *
   * ACCOUNT-P4: beside the tools, "Your sidebar" says back what the switches make, as they change. It
   * is built by the rail's own `buildRailSections`, so its groups, order and names are the Library's (the
   * albums, spaces and saved searches a person's own library adds are left out);
   * the Memories and People options are closed disclosures under their rows while the tool is on.
   */
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Select from '$lib/components/frameleaf/settings/kit/Select.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import Tell, { type TellRow } from '$lib/components/frameleaf/settings/kit/Tell.svelte';
  import OwnPreferencesForm from '$lib/components/frameleaf/settings/OwnPreferencesForm.svelte';
  import SpokenWordsSettings from '$lib/components/frameleaf/settings/intelligence/SpokenWordsSettings.svelte';
  import MySmartAlbums from '$lib/components/frameleaf/settings/intelligence/MySmartAlbums.svelte';
  import { isDraftDirty, type AccountPreferenceKey } from '$lib/frameleaf/account-preferences';
  import {
    OCCASION_REGIONS,
    occasionRegionHelp,
    occasionRegionLabel,
    resolveOccasionRegion,
  } from '$lib/frameleaf/occasions';
  import Button from '$lib/components/frameleaf/Button.svelte';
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
  import { createOwnPreferencesDraft } from '$lib/frameleaf/own-preferences-draft';
  import { browserTimeZone } from '$lib/frameleaf/time-zones';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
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
  import { t, type Translations } from 'svelte-i18n';

  type SwitchKey =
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

  /**
   * A tool, the switch that turns it on (none: always on), its sidebar switch (none: no sidebar
   * item) and, for a sidebar item, the rail entry it adds (`$lib/frameleaf/navigation`).
   */
  type Tool = { id: string; use?: SwitchKey; sidebar?: SwitchKey; rail?: RailDestinationId };
  const TOOLS: Tool[] = [
    { id: 'folders', use: 'folders.enabled', sidebar: 'folders.sidebarWeb', rail: 'folders' },
    { id: 'memories', use: 'memories.enabled', sidebar: 'memories.sidebarWeb', rail: 'memories' },
    { id: 'people', use: 'people.enabled', sidebar: 'people.sidebarWeb', rail: 'people' },
    { id: 'pets', sidebar: 'pets.sidebarWeb', rail: 'people' },
    { id: 'shared_links', use: 'sharedLinks.enabled', sidebar: 'sharedLinks.sidebarWeb', rail: 'sharedLinks' },
    { id: 'tags', use: 'tags.enabled', sidebar: 'tags.sidebarWeb', rail: 'tags' },
    { id: 'ratings', use: 'ratings.enabled' },
    // FL-953: bursts and quick retakes stack themselves, the best frame on top
    { id: 'autostack', use: 'autoStack.enabled' },
    { id: 'cast', use: 'cast.gCastEnabled' },
    // Opt-in: on, Clients joins the top bar beside Library, Boards and Studio.
    { id: 'clients', use: 'clients.enabled' },
    { id: 'recent', sidebar: 'recentlyAdded.sidebarWeb', rail: 'recentlyAdded' },
    // FL-1886: off, Best Photos leaves the sidebar and Explore, and the account's photos are not scored.
    { id: 'best', use: 'bestPhotos.enabled', sidebar: 'bestPhotos.sidebarWeb', rail: 'bestPhotos' },
  ];

  /** Top-bar workspaces that each account can show or hide; Library and Activity always stay. */
  const TOP_NAV_KEYS = TOP_NAV_DESTINATIONS.map(({ key }) => `topNav.${key}` as const);
  /** FL-1886: the sidebar's other entries, each with its own switch. Library and Settings always stay. */
  const PLACE_KEYS = SIDEBAR_PLACES.map((id) => `sidebar.${id}` as const);
  const ALBUM_KEYS = [
    'sidebar.recentAlbums',
    'sidebar.allAlbums',
    'sidebar.allShared',
    'sidebar.sharedSpaces',
    'sidebar.feed',
  ] as const;
  /** FL-2069: how many of each the sidebar lists, and the order of its sections. */
  const LAYOUT_KEYS = [
    'sidebar.recentAlbumsCount',
    'sidebar.albumsCount',
    'sidebar.spacesCount',
    'sidebar.sectionOrder',
  ] as const;
  /** The usual sidebar has every switch on but the pages Settings lists. */
  const usualSwitch = (key: (typeof PLACE_KEYS)[number] | (typeof ALBUM_KEYS)[number]) =>
    SETTINGS_PLACES.every((id) => key !== `sidebar.${id}`);

  const keys: AccountPreferenceKey[] = [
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
    ...TOP_NAV_KEYS,
    ...PLACE_KEYS,
    ...ALBUM_KEYS,
    ...LAYOUT_KEYS,
  ];

  const store = createOwnPreferencesDraft(keys);
  const draft = $derived(store.draft);
  const castDisabledByAdmin = $derived(draft['cast.adminDisabled']);

  const toolName = (tool: Tool) => $t(`frameleaf_prefs_tools_${tool.id}` as Translations);
  const rows = $derived(
    TOOLS.map((tool): TellRow => ({
      id: tool.id,
      label: toolName(tool),
      help:
        tool.id === 'cast' && castDisabledByAdmin
          ? $t('frameleaf_prefs_tools_cast_admin_off')
          : $t(`frameleaf_prefs_tools_${tool.id}_help` as Translations),
    })),
  );
  const toolOf = (row: TellRow) => TOOLS.find((tool) => tool.id === row.id)!;

  /** The tools the sidebar shows with the switches as they are now: in it, and turned on. */
  const shown = $derived(TOOLS.filter((tool) => tool.sidebar && draft[tool.sidebar] && (!tool.use || draft[tool.use])));

  /** The rail as these switches make it: the same builder the Library's sidebar uses, so it cannot drift. */
  const on = (id: string) => shown.some((tool) => tool.id === id);
  const hidden = $derived(
    new Set<RailDestinationId>([
      ...hiddenRailDestinations(
        Object.fromEntries(
          [...SIDEBAR_PLACES, 'allAlbums' as const, 'allShared' as const, 'feed' as const].map((id) => [
            id,
            draft[`sidebar.${id}`],
          ]),
        ),
        on('best'),
      ),
      // As the rail: a licence retires the support entry.
      ...(authManager.isPurchased ? (['support'] as const) : []),
    ]),
  );
  const railSections = $derived(
    buildRailSections(
      {
        search: featureFlagsManager.value.search,
        map: featureFlagsManager.value.map,
        trash: featureFlagsManager.value.trash,
        recentlyAdded: on('recent'),
        people: on('people'),
        pets: on('pets'),
        memories: on('memories'),
        tags: on('tags'),
        folders: on('folders'),
        sharedLinks: on('shared_links'),
        prints: featureFlagsManager.value.prints,
      },
      hidden,
      draft['sidebar.sectionOrder'],
    ),
  );
  /** A person's own albums and spaces cannot be listed here, so one line stands for each kind the sidebar shows. */
  type PreviewItem = { id: string; icon: string; label: string; fixed?: boolean };
  const sections = $derived(
    (['library', ...draft['sidebar.sectionOrder'], 'footer'] as const)
      .map((id) => {
        const section = railSections.find((item) => item.id === id);
        const items: PreviewItem[] = (section?.destinations ?? []).map((item) => ({
          id: item.id,
          icon: item.icon,
          label: $t(item.labelKey),
          fixed: item.id === 'library' || item.id === 'settings',
        }));
        if (id === 'albums') {
          items.unshift(
            { id: 'pinned', icon: mdiPinOutline, label: $t('frameleaf_prefs_sidebar_pinned') },
            ...(draft['sidebar.recentAlbums']
              ? [{ id: 'recent', icon: mdiHistory, label: $t('frameleaf_prefs_sidebar_recent') }]
              : []),
          );
          const count = draft['sidebar.albumsCount'];
          if (count !== 0) {
            items.push({
              id: 'yours',
              icon: mdiFolderOutline,
              label:
                count === SIDEBAR_ALL
                  ? $t('frameleaf_prefs_sidebar_every_album')
                  : $t('frameleaf_prefs_sidebar_first_albums', { values: { count } }),
            });
          }
        }
        if (id === 'shared' && draft['sidebar.sharedSpaces']) {
          items.unshift({ id: 'spaces', icon: mdiAccountGroupOutline, label: $t('frameleaf_shared_spaces') });
        }
        return { id, labelKey: id === 'albums' ? ('albums' as Translations) : section?.labelKey, items };
      })
      .filter(({ items }) => items.length > 0),
  );
  const railCount = $derived(sections.reduce((total, { items }) => total + items.length, 0));

  /** Optional workspaces in the top bar, with the top bar's own icon and name. */
  const topNavRows = $derived.by(() => {
    const all = buildPrimaryDestinations();
    return TOP_NAV_DESTINATIONS.flatMap(({ key, id }) => {
      const item = all.find((destination) => destination.id === id);
      return item ? [{ id: key, key: `topNav.${key}` as const, icon: item.icon, label: $t(item.labelKey) }] : [];
    });
  });

  /** Every place the server offers, with the rail's own icon and name. */
  const placeRows = $derived.by(() => {
    const all = buildRailSections({
      ...defaultRailCapabilities(),
      search: true,
      map: featureFlagsManager.value.map,
      trash: featureFlagsManager.value.trash,
    }).flatMap(({ destinations }) => destinations);
    return SIDEBAR_PLACES.flatMap((id) => {
      const item = all.find((destination) => destination.id === id);
      return item ? [{ id, key: `sidebar.${id}` as const, icon: item.icon, label: $t(item.labelKey) }] : [];
    });
  });
  const usual = $derived(
    [...PLACE_KEYS, ...ALBUM_KEYS].every((key) => draft[key] === usualSwitch(key)) &&
      draft['sidebar.recentAlbumsCount'] === USUAL_SIDEBAR.recentAlbumsCount &&
      draft['sidebar.albumsCount'] === USUAL_SIDEBAR.albumsCount &&
      draft['sidebar.spacesCount'] === USUAL_SIDEBAR.spacesCount &&
      isEqual(draft['sidebar.sectionOrder'], USUAL_SIDEBAR.sectionOrder),
  );
  const backToUsual = () => {
    for (const key of [...PLACE_KEYS, ...ALBUM_KEYS]) {
      store.set(key, usualSwitch(key));
    }
    store.set('sidebar.recentAlbumsCount', USUAL_SIDEBAR.recentAlbumsCount);
    store.set('sidebar.albumsCount', USUAL_SIDEBAR.albumsCount);
    store.set('sidebar.spacesCount', USUAL_SIDEBAR.spacesCount);
    store.set('sidebar.sectionOrder', USUAL_SIDEBAR.sectionOrder);
  };
  /** None, a few counts (with the saved one, when it is another) and, for the longer lists, All. */
  const counts = (values: number[], saved: number, all = true) => [
    { value: '0', label: $t('none') },
    ...[...new Set([...values, ...(saved > 0 ? [saved] : [])])]
      .sort((a, b) => a - b)
      .map((value) => ({ value: String(value), label: String(value) })),
    ...(all ? [{ value: String(SIDEBAR_ALL), label: $t('all') }] : []),
  ];
  /** Recent albums and Shared spaces keep their own switch; None turns it off and the number stays. */
  const setCount = (
    shown: 'sidebar.recentAlbums' | 'sidebar.sharedSpaces',
    count: 'sidebar.recentAlbumsCount' | 'sidebar.spacesCount',
    value: number,
  ) => {
    store.set(shown, value !== 0);
    if (value !== 0) {
      store.set(count, value);
    }
  };
  const SECTION_LABELS: Record<SidebarSection, Translations> = {
    shared: 'shared',
    explore: 'explore',
    albums: 'albums',
  };
  const moveSection = (index: number, by: number) => {
    const order = [...draft['sidebar.sectionOrder']];
    order.splice(index + by, 0, ...order.splice(index, 1));
    store.set('sidebar.sectionOrder', order);
  };

  /** A number as one of a few choices, with the saved number as "Custom" when it is none of them. */
  const choices = (values: number[], saved: number | null | undefined, word: Translations, custom: Translations) => [
    ...values.map((value) => ({ value: String(value), label: $t(word, { values: { count: value } }) })),
    ...(typeof saved === 'number' && !values.includes(saved)
      ? [{ value: String(saved), label: $t(custom, { values: { count: saved } }) }]
      : []),
  ];
  const SECONDS = [3, 5, 8];
  const PHOTOS = [1, 3, 5, 10];

  // FL-880: the switch is held off until someone is added as a mother or father. If the answer cannot be
  // read the setting stays usable: it changes nothing by itself.
  let hasParent = $state(true);
  // FL-2019: the same for the photo from this day, which goes to phones and tablets that allow notifications.
  let hasPhone = $state(true);
  const setDayTime = (time: string) => {
    if (time) {
      store.set('memories.pushTime', time);
      store.set('memories.pushTimeZone', browserTimeZone());
    }
  };
  onMount(() => {
    getMemoryOccasions()
      .then((status) => (hasParent = status.hasParent))
      .catch(() => {});
    listPushDevices()
      .then(({ devices }) => (hasPhone = devices.length > 0))
      .catch(() => {});
  });
  const occasionRegion = $derived(
    resolveOccasionRegion(draft['memories.occasionRegion'], authManager.preferences?.notifications?.locale),
  );

  const AUTO_STACK_KEYS: readonly AccountPreferenceKey[] = [
    'autoStack.enabled',
    'autoStack.rawJpeg',
    'autoStack.rawJpegPrimary',
    'autoStack.filenameSuffixes',
    'autoStack.preferSuffixOnTop',
  ];
  const autoStackDirty = $derived(isDraftDirty(store.baseline, draft, AUTO_STACK_KEYS) || store.saving);
  let autoStackRunState = $state<'idle' | 'running' | 'queued' | 'error'>('idle');
  const suffixText = $derived(draft['autoStack.filenameSuffixes'].join(', '));
  const parseSuffixes = (raw: string): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (!trimmed || trimmed.length > 40 || /[/\\\0]/.test(trimmed)) {
        continue;
      }
      const key = trimmed.toLowerCase();
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      out.push(trimmed);
      if (out.length >= 20) {
        break;
      }
    }
    return out;
  };
  const triggerAutoStack = async () => {
    if (autoStackRunState === 'running' || autoStackDirty) {
      return;
    }
    autoStackRunState = 'running';
    try {
      await runAutoStack();
      autoStackRunState = 'queued';
    } catch {
      autoStackRunState = 'error';
    }
  };
</script>

<OwnPreferencesForm {store}>
  <KitPage>
    <div class="columns">
      <div class="stack">
        <Section title={$t('frameleaf_prefs_tools_yours')} description={$t('frameleaf_prefs_tools_yours_description')}>
          <Tell
            heading={$t('frameleaf_prefs_tools_heading')}
            columns={[$t('frameleaf_prefs_tools_column_use'), $t('frameleaf_prefs_tools_column_sidebar')]}
            {rows}
          >
            {#snippet detail(row)}
              <!-- ACCOUNT-P4: a tool's options sit under its row, closed, while the tool is on. -->
              {#if row.id === 'memories' && draft['memories.enabled']}
                <details class="options">
                  <summary>{$t('frameleaf_prefs_tools_memories_options')}</summary>
                  <Row
                    label={$t('frameleaf_prefs_tools_memories_duration')}
                    help={$t('frameleaf_prefs_tools_memories_duration_help')}
                  >
                    <SegmentedControl
                      label={$t('frameleaf_prefs_tools_memories_duration')}
                      options={choices(
                        SECONDS,
                        store.baseline['memories.duration'],
                        'frameleaf_prefs_tools_seconds',
                        'frameleaf_prefs_tools_custom_seconds',
                      )}
                      value={String(draft['memories.duration'])}
                      onChange={(value) => store.set('memories.duration', Number(value))}
                    />
                  </Row>
                  <Row
                    label={$t('frameleaf_prefs_tools_memories_occasions')}
                    help={hasParent
                      ? $t('frameleaf_prefs_tools_memories_occasions_help')
                      : $t('frameleaf_prefs_tools_memories_occasions_needs_family')}
                  >
                    <Switch
                      label={$t('frameleaf_prefs_tools_memories_occasions')}
                      checked={hasParent && draft['memories.occasions']}
                      held={!hasParent}
                      onChange={(value) => store.set('memories.occasions', value)}
                    />
                  </Row>
                  {#if hasParent && draft['memories.occasions']}
                    <Row
                      label={$t('frameleaf_prefs_tools_memories_occasion_region')}
                      help={$t(occasionRegionHelp(occasionRegion))}
                    >
                      <Select
                        label={$t('frameleaf_prefs_tools_memories_occasion_region_label')}
                        value={occasionRegion}
                        options={OCCASION_REGIONS.map((region) => ({
                          value: region,
                          label: $t(occasionRegionLabel(region)),
                        }))}
                        onChange={(value) => store.set('memories.occasionRegion', value)}
                      />
                    </Row>
                  {/if}
                  <Row
                    label={$t('frameleaf_prefs_tools_memories_day')}
                    help={hasPhone
                      ? $t('frameleaf_prefs_tools_memories_day_help')
                      : $t('frameleaf_prefs_tools_memories_day_no_devices')}
                  >
                    <Switch
                      label={$t('frameleaf_prefs_tools_memories_day')}
                      checked={hasPhone && draft['memories.onThisDayPush']}
                      held={!hasPhone}
                      onChange={(value) => store.set('memories.onThisDayPush', value)}
                    />
                  </Row>
                  {#if hasPhone && draft['memories.onThisDayPush']}
                    <Row
                      label={$t('frameleaf_prefs_tools_memories_day_time')}
                      help={draft['memories.pushTimeZone']
                        ? $t('frameleaf_prefs_tools_memories_day_time_help', {
                            values: { zone: draft['memories.pushTimeZone'] },
                          })
                        : $t('frameleaf_prefs_tools_memories_day_time_help_server')}
                    >
                      <input
                        type="time"
                        aria-label={$t('frameleaf_prefs_tools_memories_day_time_label')}
                        value={draft['memories.pushTime']}
                        onchange={(event) => setDayTime(event.currentTarget.value)}
                      />
                    </Row>
                  {/if}
                </details>
              {:else if row.id === 'people' && draft['people.enabled']}
                <details class="options">
                  <summary>{$t('frameleaf_prefs_tools_people_options')}</summary>
                  <!-- FL-795: off by default, People shows only photos on the timeline -->
                  <Row
                    label={$t('frameleaf_prefs_tools_people_archived')}
                    help={$t('frameleaf_prefs_tools_people_archived_help')}
                  >
                    <Switch
                      label={$t('frameleaf_prefs_tools_people_archived')}
                      checked={draft['people.includeArchived']}
                      onChange={(value) => store.set('people.includeArchived', value)}
                    />
                  </Row>
                  <Row
                    label={$t('frameleaf_prefs_tools_people_minimum')}
                    help={$t('frameleaf_prefs_tools_people_minimum_help')}
                  >
                    <SegmentedControl
                      label={$t('frameleaf_prefs_tools_people_minimum')}
                      options={choices(
                        PHOTOS,
                        store.baseline['people.minimumFaces'],
                        'frameleaf_prefs_tools_photos',
                        'frameleaf_prefs_tools_custom_photos',
                      )}
                      value={String(draft['people.minimumFaces'])}
                      onChange={(value) => store.set('people.minimumFaces', Number(value))}
                    />
                  </Row>
                </details>
              {:else if row.id === 'autostack' && draft['autoStack.enabled']}
                <details class="options">
                  <summary>{$t('frameleaf_prefs_tools_autostack_options')}</summary>
                  <Row
                    label={$t('frameleaf_prefs_tools_autostack_raw_jpeg')}
                    help={$t('frameleaf_prefs_tools_autostack_raw_jpeg_help')}
                  >
                    <Switch
                      label={$t('frameleaf_prefs_tools_autostack_raw_jpeg')}
                      checked={draft['autoStack.rawJpeg']}
                      onChange={(value) => store.set('autoStack.rawJpeg', value)}
                    />
                  </Row>
                  {#if draft['autoStack.rawJpeg']}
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
                        value={draft['autoStack.rawJpegPrimary']}
                        onChange={(value) => store.set('autoStack.rawJpegPrimary', value === 'raw' ? 'raw' : 'jpeg')}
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
                      value={suffixText}
                      placeholder="_edited, -Edit, _HDR, _PANO"
                      onchange={(event) =>
                        store.set('autoStack.filenameSuffixes', parseSuffixes(event.currentTarget.value))}
                    />
                  </Row>
                  {#if draft['autoStack.filenameSuffixes'].length > 0}
                    <Row
                      label={$t('frameleaf_prefs_tools_autostack_prefer_suffix')}
                      help={$t('frameleaf_prefs_tools_autostack_prefer_suffix_help')}
                    >
                      <Switch
                        label={$t('frameleaf_prefs_tools_autostack_prefer_suffix')}
                        checked={draft['autoStack.preferSuffixOnTop']}
                        onChange={(value) => store.set('autoStack.preferSuffixOnTop', value)}
                      />
                    </Row>
                  {/if}
                  <Row
                    label={$t('frameleaf_prefs_tools_autostack_run')}
                    help={autoStackDirty
                      ? $t('frameleaf_prefs_tools_autostack_run_save_first')
                      : autoStackRunState === 'queued'
                        ? $t('frameleaf_prefs_tools_autostack_run_queued')
                        : autoStackRunState === 'error'
                          ? $t('frameleaf_prefs_tools_autostack_run_error')
                          : $t('frameleaf_prefs_tools_autostack_run_help')}
                  >
                    <Button
                      disabled={autoStackDirty || autoStackRunState === 'running'}
                      onclick={() => void triggerAutoStack()}
                    >
                      {$t(
                        autoStackRunState === 'running'
                          ? 'frameleaf_prefs_tools_autostack_running'
                          : 'frameleaf_prefs_tools_autostack_run_button',
                      )}
                    </Button>
                  </Row>
                </details>
              {/if}
            {/snippet}
            {#snippet cell(row, column)}
              {@const tool = toolOf(row)}
              {@const key = column === 0 ? tool.use : tool.sidebar}
              {#if key}
                <Switch
                  label={$t(column === 0 ? 'frameleaf_prefs_tools_use' : 'frameleaf_prefs_tools_show', {
                    values: { tool: row.label },
                  })}
                  checked={draft[key]}
                  held={column === 0
                    ? tool.id === 'cast' && castDisabledByAdmin
                    : tool.use !== undefined && !draft[tool.use]}
                  onChange={(value) => store.set(key, value)}
                />
              {:else}
                {column === 0 ? $t('frameleaf_prefs_tools_always') : $t('frameleaf_prefs_tools_no_sidebar')}
              {/if}
            {/snippet}
          </Tell>
        </Section>

        <Section title={$t('frameleaf_prefs_top_nav')} description={$t('frameleaf_prefs_top_nav_description')}>
          <div class="places">
            {#each topNavRows as item (item.id)}
              <div class="place">
                <Icon icon={item.icon} size="18" aria-hidden={true} />
                <span>{item.label}</span>
                <Switch
                  label={$t('frameleaf_prefs_top_nav_show', { values: { workspace: item.label } })}
                  checked={draft[item.key]}
                  onChange={(value) => store.set(item.key, value)}
                />
              </div>
            {/each}
          </div>
        </Section>

        <!-- FL-1886: every other place in the sidebar has a switch; Library and Settings stay. -->
        <Section
          title={$t('frameleaf_prefs_sidebar_places')}
          description={$t('frameleaf_prefs_sidebar_places_description')}
        >
          {#snippet action()}
            {#if !usual}
              <Button onclick={backToUsual}>
                <Icon icon={mdiRestore} size="18" aria-hidden={true} />
                {$t('frameleaf_prefs_sidebar_usual')}
              </Button>
            {/if}
          {/snippet}
          <div class="places">
            {#each placeRows as place (place.id)}
              <div class="place">
                <Icon icon={place.icon} size="18" aria-hidden={true} />
                <span>{place.label}</span>
                <Switch
                  label={$t('frameleaf_prefs_tools_show', { values: { tool: place.label } })}
                  checked={draft[place.key]}
                  onChange={(value) => store.set(place.key, value)}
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
              options={counts([3, 5, 10], store.baseline['sidebar.recentAlbumsCount'], false)}
              value={draft['sidebar.recentAlbums'] ? String(draft['sidebar.recentAlbumsCount']) : '0'}
              onChange={(value) => setCount('sidebar.recentAlbums', 'sidebar.recentAlbumsCount', Number(value))}
            />
          </Row>
          <Row label={$t('frameleaf_rail_your_albums')} help={$t('frameleaf_prefs_sidebar_your_albums_help')}>
            <SegmentedControl
              label={$t('frameleaf_prefs_sidebar_your_albums_count')}
              options={counts([10, 25, 50], store.baseline['sidebar.albumsCount'])}
              value={String(draft['sidebar.albumsCount'])}
              onChange={(value) => store.set('sidebar.albumsCount', Number(value))}
            />
          </Row>
          <Row label={$t('all_albums')} help={$t('frameleaf_prefs_sidebar_all_albums_help')}>
            <Switch
              label={$t('frameleaf_prefs_tools_show', { values: { tool: $t('all_albums') } })}
              checked={draft['sidebar.allAlbums']}
              onChange={(value) => store.set('sidebar.allAlbums', value)}
            />
          </Row>
        </Section>
        <!-- FL-2069: everything shared is one section of the sidebar, so it is one here. -->
        <Section
          title={$t('frameleaf_prefs_sidebar_shared')}
          description={$t('frameleaf_prefs_sidebar_shared_description')}
        >
          <Row label={$t('frameleaf_shared_spaces')} help={$t('frameleaf_prefs_sidebar_spaces_help')}>
            <SegmentedControl
              label={$t('frameleaf_prefs_sidebar_spaces_count')}
              options={counts([5, 10], store.baseline['sidebar.spacesCount'])}
              value={draft['sidebar.sharedSpaces'] ? String(draft['sidebar.spacesCount']) : '0'}
              onChange={(value) => setCount('sidebar.sharedSpaces', 'sidebar.spacesCount', Number(value))}
            />
          </Row>
          <Row label={$t('frameleaf_feed_title')} help={$t('frameleaf_prefs_sidebar_feed_help')}>
            <Switch
              label={$t('frameleaf_prefs_tools_show', { values: { tool: $t('frameleaf_feed_title') } })}
              checked={draft['sidebar.feed']}
              onChange={(value) => store.set('sidebar.feed', value)}
            />
          </Row>
          <Row label={$t('frameleaf_rail_all_shared')} help={$t('frameleaf_prefs_sidebar_all_shared_help')}>
            <Switch
              label={$t('frameleaf_prefs_tools_show', { values: { tool: $t('frameleaf_rail_all_shared') } })}
              checked={draft['sidebar.allShared']}
              onChange={(value) => store.set('sidebar.allShared', value)}
            />
          </Row>
        </Section>
        <Section title={$t('frameleaf_prefs_sidebar_layout')}>
          <Row label={$t('frameleaf_prefs_sidebar_order')} help={$t('frameleaf_prefs_sidebar_order_help')}>
            <ol class="order">
              {#each draft['sidebar.sectionOrder'] as id, index (id)}
                {@const section = $t(SECTION_LABELS[id])}
                <li>
                  <span>{section}</span>
                  <Button
                    label={$t('frameleaf_studio_site_move_up', { values: { section } })}
                    disabled={index === 0}
                    onclick={() => moveSection(index, -1)}
                  >
                    <Icon icon={mdiArrowUp} size="16" aria-hidden={true} />
                  </Button>
                  <Button
                    label={$t('frameleaf_studio_site_move_down', { values: { section } })}
                    disabled={index === draft['sidebar.sectionOrder'].length - 1}
                    onclick={() => moveSection(index, 1)}
                  >
                    <Icon icon={mdiArrowDown} size="16" aria-hidden={true} />
                  </Button>
                </li>
              {/each}
            </ol>
          </Row>
        </Section>
      </div>

      <!-- ACCOUNT-P4, FL-1886: the whole sidebar said back as the switches change. -->
      <aside class="preview fl-continuous-corners" aria-label={$t('frameleaf_prefs_tools_sidebar')}>
        <h2>{$t('frameleaf_prefs_tools_sidebar')}</h2>
        {#each sections as section (section.id)}
          {#if section.labelKey}<h3 id="preview-{section.id}">{$t(section.labelKey)}</h3>{/if}
          <ul aria-labelledby={section.labelKey ? `preview-${section.id}` : undefined}>
            {#each section.items as item (item.id)}
              <li class:is-fixed={item.fixed}>
                <Icon icon={item.icon} size="18" aria-hidden={true} />{item.label}
              </li>
            {/each}
          </ul>
        {/each}
        <p>{$t('frameleaf_prefs_sidebar_count', { values: { count: railCount } })}</p>
      </aside>
    </div>
    <!-- FL-522: each person can hide a smart album from their own library. -->
    <MySmartAlbums />
    <SpokenWordsSettings />
  </KitPage>
</OwnPreferencesForm>

<style>
  /* backup-v2.css `.bk2-columns`: the tools, and the sidebar they make beside them. */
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
  /* server.css `.srv-places`: a switch for each place, two to a row where there is room. */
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
  /* FL-2069: the sidebar's sections in their order, each with its two arrows. */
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
  /* backup-v2.css `.bk2-preview` with server.css `.srv-sidebar`. */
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
  /* Library and Settings: always there. */
  .preview li.is-fixed {
    color: var(--fl-muted);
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
  .preview p {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  /* A tool's options under its row: closed, as the prototype's `<details>`. */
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
