<script lang="ts">
  /**
   * Computers & background work → Computers (FL-364), after the approved prototype
   * (`settings-v2/computers/Computers.jsx`): one page for every computer that does work for this
   * server. It replaces Workers & endpoints, Render workers and the destinations half of Workload
   * destinations, whose addresses all open here.
   *
   * The server still keeps a helper in up to two records (an address for AI features, an enrolled
   * Studio helper). The list shows each computer once, with one status. "Add a computer" offers
   * the two ways a computer can be connected today; the one-code Frameleaf helper for Mac and
   * Windows is a separate piece of work (FL-359) and is not offered until it exists. The existing
   * managers for addresses, access keys, connection codes, limits and history are kept under
   * Details, closed until needed.
   */
  import { look } from '$lib/frameleaf/look.svelte';
  import { beforeNavigate, goto, replaceState } from '$app/navigation';
  import { page } from '$app/state';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import DesktopHousehold from '$lib/components/frameleaf/computers/DesktopHousehold.svelte';
  import ModelDownloadKey from '$lib/components/frameleaf/computers/ModelDownloadKey.svelte';
  import RemoveDesktopHelperDialog from '$lib/components/frameleaf/computers/RemoveDesktopHelperDialog.svelte';
  import WhereWorkRuns from '$lib/components/frameleaf/computers/WhereWorkRuns.svelte';
  import { WorkRunsDraft } from '$lib/components/frameleaf/computers/work-runs-draft.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import MlDestinationsPanel from '$lib/components/frameleaf/MlDestinationsPanel.svelte';
  import Figure from '$lib/components/frameleaf/settings/intelligence/Figure.svelte';
  import {
    askedForAll,
    ownPreferencesPending,
  } from '$lib/components/frameleaf/settings/own-preferences-pending.svelte';
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import Facts from '$lib/components/frameleaf/settings/kit/Facts.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Pill, { type KitTone } from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Said from '$lib/components/frameleaf/settings/kit/Said.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import WorkerInventoryPanel from '$lib/components/frameleaf/WorkerInventoryPanel.svelte';
  import {
    aiState,
    computersFrom,
    desktopHardwareProfile,
    desktopIsSleeping,
    desktopProPackStatus,
    desktopTelemetry,
    notAnswering,
    whereOf,
    type Computer,
    type DesktopCategorySwitchesView,
  } from '$lib/frameleaf/computers';
  import { confirmFrameleaf } from '$lib/frameleaf/confirm';
  import { formatDateTime } from '$lib/frameleaf/date-format';
  import { desktopBudgetGb, modelMemoryGbFor } from '$lib/frameleaf/gpu-model-catalog';
  import { commandCenterUrl, settingsPageOf } from '$lib/frameleaf/settings-areas';
  import { getSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { Route } from '$lib/route';
  import { OpenQueryParam } from '$lib/constants';
  import { locale } from '$lib/stores/preferences.store';
  import {
    getWorkerInventory,
    setDesktopCategorySwitches,
    WorkerInventorySource,
    type WorkerDesktopHelperDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAlertCircleOutline,
    mdiArrowLeft,
    mdiCheckCircleOutline,
    mdiChevronLeft,
    mdiChevronRight,
    mdiCloudOutline,
    mdiPlus,
    mdiDesktopTowerMonitor,
    mdiServerOutline,
  } from '@mdi/js';
  import { onMount, tick, untrack } from 'svelte';
  import type { Translations } from 'svelte-i18n';
  import { t } from '$lib/frameleaf/american';
  import type { ComputersData } from './loaders';
  import RenderWorkersSection from './RenderWorkersSection.svelte';
  import { RenderWorkersState } from './render-workers-state.svelte';

  const { data }: { data: ComputersData } = $props();

  let inventory = $state(data.processing.inventory);
  let destinations = $state(data.processing.destinations);
  let routes = $state(data.processing.routes);
  // svelte-ignore state_referenced_locally (the page's Studio helper state starts from the data it loaded with)
  const renderState = new RenderWorkersState(data.render, () => $t('frameleaf_render_workers_unable_to_load'));
  /** The server settings draft, for the checks under Connections; absent when the page is drawn on its own. */
  const settingsDraft = getSystemConfigDraft();
  const configFile = $derived(featureFlagsManager.value.configFile);
  const seconds = (milliseconds: number) => Math.round(milliseconds / 100) / 10;
  let inventoryKey = $state(0);
  let retrying = $state(false);

  /** A reading the page can do without: unreadable is null, and the page says so. */
  const read = async <T,>(request: () => Promise<T>) => {
    try {
      return (await request()) ?? null;
    } catch {
      return null;
    }
  };
  const refresh = async () => {
    retrying = true;
    inventory = await read(getWorkerInventory);
    inventoryKey += 1;
    retrying = false;
  };

  const list = (names: string[]) => new Intl.ListFormat($locale, { style: 'long', type: 'conjunction' }).format(names);
  const computers = $derived(computersFrom(inventory));
  const silent = $derived(notAnswering(computers));
  const ai = $derived(aiState(inventory));
  const name = (computer: Computer) =>
    computer.place === 'server'
      ? $t('frameleaf_computers_this_server')
      : computer.place === 'cloud'
        ? $t('frameleaf_computers_cloud')
        : computer.name;

  /**
   * The Everyday cards. A Studio worker bundled with this server is part of it there, as the approved
   * design draws it (one "This server" card); Advanced still lists it on its own (FL-589).
   */
  const bundled = (computer: Computer) => computer.place === 'home' && whereOf(computer) === 'server';
  const cards = $derived(
    computers
      .filter((computer) => !bundled(computer))
      .map((computer) =>
        computer.place === 'server'
          ? {
              ...computer,
              entries: [
                ...computer.entries,
                ...computers.filter((other) => bundled(other)).flatMap(({ entries }) => entries),
              ],
            }
          : computer,
      ),
  );
  /** Computers, as a household counts them: this server and the ones at home. Frameleaf Cloud is a place, not a computer. */
  const atHome = $derived(cards.filter((computer) => computer.place !== 'cloud'));
  const hero = $derived(
    silent.length > 0
      ? {
          tone: 'warn' as const,
          icon: mdiAlertCircleOutline,
          title: $t('frameleaf_computers_list_silent', { values: { count: silent.length, name: silent[0].name } }),
          body: $t('frameleaf_computers_list_silent_body'),
        }
      : atHome.length === 1
        ? {
            tone: 'good' as const,
            icon: mdiServerOutline,
            title: $t('frameleaf_computers_list_solo'),
            body: $t('frameleaf_computers_list_solo_body'),
          }
        : {
            tone: 'good' as const,
            icon: mdiCheckCircleOutline,
            title: $t('frameleaf_computers_list_ready', {
              values: { count: atHome.filter((computer) => computer.state === 'ready').length },
            }),
            body: $t('frameleaf_computers_list_ready_body'),
          },
  );

  const ICONS = { server: mdiServerOutline, home: mdiDesktopTowerMonitor, cloud: mdiCloudOutline };
  const TONES: Record<Computer['state'], KitTone> = {
    ready: 'good',
    'not-answering': 'warn',
    unchecked: 'off',
    off: 'off',
  };
  const status = (computer: Computer) => {
    if (computer.place === 'server') {
      return ai === 'off'
        ? { tone: 'good' as KitTone, words: $t('frameleaf_computers_state_ai_off') }
        : ai === 'not-answering'
          ? { tone: 'warn' as KitTone, words: $t('frameleaf_computers_state_ai_silent') }
          : { tone: 'good' as KitTone, words: $t('frameleaf_computers_state_ready') };
    }
    if (computer.desktops.some((d) => desktopTelemetry(d).sleeping === true)) {
      return {
        tone: 'warn' as KitTone,
        words: $t('frameleaf_computers_state_asleep'),
        note: $t('frameleaf_computers_state_asleep_note'),
      };
    }
    return {
      tone: TONES[computer.state],
      words: $t(`frameleaf_computers_state_${computer.state.replaceAll('-', '_')}` as Translations),
      note:
        computer.state === 'not-answering'
          ? $t('frameleaf_computers_state_not_answering_note')
          : computer.state === 'unchecked'
            ? $t('frameleaf_computers_state_unchecked_note')
            : undefined,
    };
  };
  /** A computer known only through its Frameleaf Desktop app: the app is managed on the computer itself unless v3 telemetry is present. */
  const desktopOnly = (computer: Computer) => computer.entries.length === 0 && computer.desktops.length > 0;
  const hasDesktopDetails = (computer: Computer) =>
    computer.desktops.some((desktop) => {
      const info = desktopTelemetry(desktop);
      return (
        info.hardwareProfile !== undefined ||
        info.categorySwitches !== undefined ||
        info.proGpuPack !== undefined ||
        info.sleeping !== undefined
      );
    });
  const BYTES_PER_GB = 1024 ** 3;
  const desktopMemorySummary = (computer: Computer) => {
    const profile = desktopHardwareProfile(computer);
    if (!profile) {
      return undefined;
    }
    const bytes = profile.unifiedMemoryBytes ?? profile.gpus?.[0]?.vramBytes ?? profile.systemMemoryBytes;
    if (!bytes || bytes <= 0) {
      return undefined;
    }
    return $t('frameleaf_hardware_memory_value', { values: { gb: Math.round(bytes / BYTES_PER_GB) } });
  };
  // The server's own budget for this computer: the same figure it holds models to.
  const desktopUsableMemoryGb = (computer: Computer): number => {
    for (const desktop of computer.desktops) {
      const gb = desktopBudgetGb(desktopTelemetry(desktop).usableMemoryBytes);
      if (gb > 0) {
        return gb;
      }
    }
    return 0;
  };
  const categoryMemoryShortfall = (
    category: keyof DesktopCategorySwitchesView,
    computer: Computer,
  ): { needs: number; has: number } | null => {
    const usable = desktopUsableMemoryGb(computer);
    if (usable <= 0) {
      return null;
    }
    const configDraft = getSystemConfigDraft()?.draft;
    const ml = configDraft?.machineLearning;
    const restoration = configDraft?.editing?.restoration;
    let needs: number | null;
    switch (category) {
      case 'descriptions': {
        needs = modelMemoryGbFor('descriptions', ml?.imageDescription?.modelName);
        break;
      }
      case 'restoration': {
        needs = modelMemoryGbFor('restoration', restoration?.restorationModel);
        break;
      }
      case 'speech': {
        needs = modelMemoryGbFor('studio', ml?.speech?.modelName);
        break;
      }
      case 'ai': {
        const searchNeeds = modelMemoryGbFor('search', ml?.clip?.modelName);
        const faceNeeds = modelMemoryGbFor('faces', ml?.facialRecognition?.modelName);
        const mins = [searchNeeds, faceNeeds].filter((value): value is number => value !== null);
        needs = mins.length > 0 ? Math.min(...mins) : null;
        break;
      }
      default: {
        needs = null;
      }
    }
    return needs !== null && needs > usable ? { needs, has: usable } : null;
  };
  const desktopPackSummary = (computer: Computer) => {
    const pack = desktopProPackStatus(computer);
    if (!pack) {
      return undefined;
    }
    return $t(pack.installed ? 'frameleaf_computers_pack_pro' : 'frameleaf_computers_pack_standard');
  };
  /** The platform a Frameleaf Desktop helper runs on, as people call it. */
  const platform = (computer: Computer) => {
    const desktop = computer.desktops[0];
    return desktop ? $t(`frameleaf_computers_platform_${desktop.platform}` as Translations) : undefined;
  };
  /** The note under a computer's status. */
  const note = (computer: Computer) => {
    if (desktopIsSleeping(computer)) {
      const lastSeen = computer.desktops[0]?.lastSeenAt;
      return lastSeen
        ? $t('frameleaf_computers_desktop_asleep_seen', {
            values: { when: formatDateTime(new Date(lastSeen), {}, $locale) },
          })
        : $t('frameleaf_computers_desktop_asleep_note');
    }
    return desktopOnly(computer)
      ? $t(
          computer.state === 'ready'
            ? 'frameleaf_computers_desktop_ready_note'
            : 'frameleaf_computers_desktop_closed_note',
        )
      : (status(computer).note ?? $t('frameleaf_computers_doing', { values: { count: doing(computer) } }));
  };
  /** What a computer helps with, and how many kinds of work are set to run on it. */
  const helps = (computer: Computer) => {
    const sources = new Set(computer.entries.map((entry) => entry.source));
    return [
      // With AI features off, the status already says so; "AI features" again would read as on.
      (sources.has(WorkerInventorySource.MlDestination) ||
        computer.desktops.length > 0 ||
        computer.place === 'server') &&
      !(computer.place === 'server' && ai === 'off')
        ? $t('frameleaf_computers_helps_ai')
        : '',
      sources.has(WorkerInventorySource.RenderWorker) ? $t('frameleaf_computers_helps_studio') : '',
    ].filter(Boolean);
  };
  const doing = (computer: Computer) =>
    computer.entries.reduce((total, entry) => total + entry.routedWorkloads.length + entry.renderKinds.length, 0);

  // ---- Everyday | Advanced (approved design, 2026-11-04) ----------------------------------------------
  // Everyday: the computers, adding one, and who does what. Advanced: each computer's details (addresses,
  // checks, Studio helpers with their limits and history), the order to try and the settings elsewhere.
  let chosen = $state<'everyday' | 'advanced'>(
    page.url.searchParams.get('view') === 'advanced' ? 'advanced' : 'everyday',
  );
  // 2.0 has one view switch for the whole app; a link or Manage still opens this page with everything on it.
  const view = $derived(look.isAdvanced ? 'advanced' : chosen);
  let viewSeen = look.view;
  $effect(() => {
    if (look.view !== viewSeen) {
      viewSeen = look.view;
      chosen = 'everyday';
    }
  });
  // Search and links open this page again with the view in the address, while the page stays as it is.
  $effect(() => {
    const asked = page.url.searchParams.get('view') === 'advanced' ? 'advanced' : 'everyday';
    if (untrack(() => look.isV2)) {
      chosen = asked;
    }
  });
  const showView = async (next: 'everyday' | 'advanced') => {
    chosen = next;
    const url = new URL(page.url.href);
    if (next === 'advanced') {
      url.searchParams.set('view', 'advanced');
    } else {
      url.searchParams.delete('view');
    }
    try {
      await replaceState(url, page.state);
    } catch {
      // Before the router's first navigation the address stays as it was; the view still changes.
    }
    await tick();
  };
  /**
   * Who does what's unsaved choices, one for each view, kept here so switching views or opening a
   * computer's details (which draw that part afresh) does not drop them (FL-1252). 2.0 has the same
   * choices in both views, so they share one.
   */
  const everydayDraft = new WorkRunsDraft();
  const classicAdvancedDraft = new WorkRunsDraft();
  const advancedDraft = $derived(look.isV2 ? everydayDraft : classicAdvancedDraft);
  $effect.pre(() => {
    if (look.isV2) {
      untrack(() => everydayDraft.take(classicAdvancedDraft));
    }
  });
  const unsaved = $derived(everydayDraft.dirty || classicAdvancedDraft.dirty);
  const passes = askedForAll();
  beforeNavigate(({ cancel, from, to, type }) => {
    if (type === 'leave' || !to || !unsaved || (from && settingsPageOf(from.url) === settingsPageOf(to.url))) {
      return;
    }
    if (passes({ from, to })) {
      return;
    }
    cancel();
    void askToLeave(to.url);
  });
  const askToLeave = async (destination: URL) => {
    const discard = await confirmFrameleaf({
      title: $t('frameleaf_account_prefs_own_leave_notice'),
      confirmText: $t('frameleaf_account_prefs_discard_continue'),
      cancelText: $t('frameleaf_account_prefs_keep_editing'),
      danger: true,
    });
    if (discard) {
      await ownPreferencesPending.discardWith(() => goto(destination));
      // only now: a navigation that did not go through keeps the choices
      everydayDraft.clear();
      classicAdvancedDraft.clear();
    }
  };
  $effect(() => {
    if (!unsaved) {
      return;
    }
    const release = ownPreferencesPending.hold();
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    addEventListener('beforeunload', warn);
    return () => {
      release();
      removeEventListener('beforeunload', warn);
    };
  });
  /** With only this server, Frameleaf Cloud is the other way to get heavy work done faster. */
  const offerCloud = $derived(atHome.length === 1 && computers.every((computer) => computer.place !== 'cloud'));

  // ---- add a computer, and the managers under Details ----------------------------------------------

  let addRequest = $state(0);
  let enrolRequest = $state(0);
  let aiDetails = $state<HTMLElement>();
  let studioDetails = $state<HTMLElement>();
  let addSection = $state<HTMLElement>();
  let addButton = $state<HTMLButtonElement>();
  let viewsBar = $state<HTMLElement>();
  /** The closed technical details under Each computer, opened by Manage and the ways to add a computer. */
  let technical = $state<HTMLElement>();
  /** The tile's two ways to connect a computer; links that say `?add=` open them. */
  let addOpen = $state(page.url.searchParams.has('add'));
  const open = async (target: () => HTMLElement | undefined) => {
    if (view !== 'advanced') {
      await showView('advanced');
    }
    await tick();
    const disclosure = technical?.querySelector('details');
    if (disclosure) {
      disclosure.open = true;
    }
    const details = target();
    if (!details) {
      return;
    }
    await tick();
    details.scrollIntoView({ block: 'start' });
  };
  const connectByAddress = async () => {
    await open(() => aiDetails);
    addRequest += 1;
  };
  const connectStudio = async () => {
    await open(() => studioDetails);
    enrolRequest += 1;
  };
  const manage = (computer: Computer) => {
    if (computer.desktops.length > 0 && hasDesktopDetails(computer)) {
      return void openDesktopDetails(computer.key);
    }
    return open(() =>
      computer.entries.some((entry) => entry.source === WorkerInventorySource.MlDestination) ||
      computer.place === 'server'
        ? aiDetails
        : studioDetails,
    );
  };

  let detailKey = $state<string | null>(page.url.searchParams.get('computer'));
  const detailComputer = $derived(
    detailKey ? (computers.find((item) => item.key === detailKey && item.desktops.length > 0) ?? null) : null,
  );
  let desktopNotice = $state('');
  let categorySaving = $state(false);
  const DESKTOP_CATEGORIES: readonly (keyof DesktopCategorySwitchesView)[] = [
    'ai',
    'descriptions',
    'speech',
    'studio',
    'restoration',
  ];
  const categoryValues = (computer: Computer): DesktopCategorySwitchesView => ({
    ai: true,
    descriptions: true,
    speech: true,
    studio: true,
    restoration: true,
    ...desktopTelemetry(computer.desktops[0]).categorySwitches,
  });
  const setCategorySwitch = async (computer: Computer, key: keyof DesktopCategorySwitchesView, enabled: boolean) => {
    const device = computer.desktops[0];
    if (!device || categorySaving) {
      return;
    }
    categorySaving = true;
    desktopNotice = '';
    const body = { ...categoryValues(computer), [key]: enabled };
    try {
      await setDesktopCategorySwitches({ id: device.id, desktopCategorySwitchesDto: body });
      await refresh();
      desktopNotice = $t('frameleaf_computers_categories_saved');
    } catch {
      desktopNotice = $t('frameleaf_computers_categories_failed');
    } finally {
      categorySaving = false;
    }
  };

  const openDesktopDetails = async (next: string | null) => {
    detailKey = next;
    const url = new URL(page.url.href);
    if (next) {
      url.searchParams.set('computer', next);
    } else {
      url.searchParams.delete('computer');
    }
    try {
      await replaceState(url, page.state);
    } catch {
      // ignore before router hydration
    }
  };
  /** Who does what's "Add a computer" opens the two ways here; its link to this page would not (FL-1245). */
  const addComputer = async () => {
    addOpen = true;
    await tick();
    addSection?.scrollIntoView({ block: 'start' });
  };
  /** Linked Frameleaf Desktop helper(s) waiting for confirmation to be removed. */
  let removeTarget = $state<{ name: string; desktops: WorkerDesktopHelperDto[] } | null>(null);
  let removeOpener: Element | null = null;
  const askRemove = (computer: Computer) => {
    if (computer.desktops.length === 0) {
      return;
    }
    removeOpener = document.activeElement;
    removeTarget = { name: name(computer), desktops: [...computer.desktops] };
  };
  const closeRemove = (removed: boolean) => {
    const opener = removeOpener;
    removeOpener = null;
    removeTarget = null;
    if (removed && (!(opener instanceof HTMLElement) || !opener.isConnected)) {
      const fallback = addButton?.isConnected
        ? addButton
        : viewsBar?.querySelector<HTMLElement>('button[aria-pressed="true"], button');
      fallback?.focus();
    }
  };
  // "Add a computer" links from the other pages (`?add=`) land on the two ways to connect one.
  onMount(() => {
    if (page.url.searchParams.has('add')) {
      addSection?.scrollIntoView({ block: 'start' });
    }
  });
</script>

<KitPage>
  {#if detailComputer}
    {@const device = detailComputer.desktops[0]}
    {@const profile = desktopHardwareProfile(detailComputer)}
    {@const pack = desktopProPackStatus(detailComputer)}
    {@const switches = categoryValues(detailComputer)}
    {@const detailState = status(detailComputer)}
    <div class="detail-back">
      <Button onclick={() => void openDesktopDetails(null)}>
        <Icon icon={mdiArrowLeft} size="16" aria-hidden />
        {$t('frameleaf_computers_back_to_list')}
      </Button>
    </div>
    <Said message={desktopNotice} onDismiss={() => (desktopNotice = '')} />
    <Section
      title={detailComputer.name}
      typed
      description={[
        $t(`frameleaf_computers_where_${whereOf(detailComputer)}` as Translations),
        platform(detailComputer),
        detailComputer.card,
        desktopMemorySummary(detailComputer),
      ]
        .filter(Boolean)
        .join(' · ')}
    >
      {#snippet action()}
        <Pill tone={detailState.tone}>{detailState.words}</Pill>
      {/snippet}
      {#if desktopIsSleeping(detailComputer)}
        <Notice tone="warn" title={$t('frameleaf_computers_state_asleep')}>
          {$t('frameleaf_computers_desktop_asleep_note')}
        </Notice>
      {/if}
    </Section>

    <Section
      title={$t('frameleaf_computers_detail_categories')}
      description={$t('frameleaf_computers_detail_categories_description', {
        values: { name: detailComputer.name },
      })}
    >
      {#each DESKTOP_CATEGORIES as category (category)}
        {@const shortfall = categoryMemoryShortfall(category, detailComputer)}
        {@const blockedByHardware = (category === 'restoration' && pack !== null && !pack.installed) || !!shortfall}
        <Row
          label={$t(`frameleaf_computers_category_${category}` as Translations)}
          help={shortfall
            ? $t('frameleaf_computers_category_needs_memory', {
                values: { needs: shortfall.needs, name: detailComputer.name, has: shortfall.has },
              })
            : $t(`frameleaf_computers_category_${category}_help` as Translations)}
        >
          <Switch
            label={$t(`frameleaf_computers_category_${category}` as Translations)}
            checked={shortfall ? false : switches[category]}
            held={categorySaving || blockedByHardware}
            onChange={(value) => void setCategorySwitch(detailComputer, category, value)}
          />
        </Row>
      {/each}
    </Section>

    <Section title={$t('frameleaf_computers_detail_hardware')}>
      {@const usableGb = desktopUsableMemoryGb(detailComputer)}
      <Facts
        rows={[
          {
            label: $t('frameleaf_computers_fact_gpu'),
            value:
              [detailComputer.card, desktopMemorySummary(detailComputer)].filter(Boolean).join(' · ') ||
              $t('frameleaf_computers_fact_unknown'),
          },
          ...(usableGb > 0
            ? [
                {
                  label: $t('frameleaf_computers_fact_usable_memory'),
                  value: $t('frameleaf_computers_fact_usable_memory_value', { values: { gb: usableGb } }),
                },
              ]
            : []),
          {
            label: $t('frameleaf_computers_fact_engines'),
            value:
              profile?.installedEngines && profile.installedEngines.length > 0
                ? profile.installedEngines.join(', ')
                : $t('frameleaf_computers_fact_standard_engines'),
          },
          {
            label: $t('frameleaf_computers_fact_video_encoders'),
            value:
              profile?.hardwareEncoders && profile.hardwareEncoders.length > 0
                ? profile.hardwareEncoders.join(', ')
                : $t('frameleaf_computers_fact_none'),
          },
          {
            label: $t('frameleaf_computers_fact_pro_pack'),
            value: pack
              ? pack.installed
                ? $t('frameleaf_computers_pack_pro_installed', {
                    values: { version: pack.version ?? '' },
                  })
                : pack.available
                  ? $t('frameleaf_computers_pack_pro_optional')
                  : $t('frameleaf_computers_pack_pro_unavailable')
              : $t('frameleaf_computers_pack_standard'),
          },
          ...(profile?.runtimeEpoch !== undefined && profile?.runtimeEpoch !== null
            ? [
                {
                  label: $t('frameleaf_computers_fact_epochs'),
                  value: $t('frameleaf_computers_fact_epochs_value', {
                    values: { runtime: profile.runtimeEpoch, catalogue: profile.catalogueEpoch ?? '—' },
                  }),
                },
              ]
            : []),
          ...(device?.lastSeenAt
            ? [
                {
                  label: $t('frameleaf_computers_fact_last_seen'),
                  value: formatDateTime(new Date(device.lastSeenAt), {}, $locale),
                },
              ]
            : []),
        ]}
      />
    </Section>
  {:else}
    {#if look.isV2}
      {#if view === 'advanced' && !look.isAdvanced}
        <div bind:this={viewsBar}>
          <Button onclick={() => void showView('everyday')}>
            <Icon icon={mdiChevronLeft} size="16" aria-hidden />{$t('frameleaf_settings2_show_less')}
          </Button>
        </div>
      {/if}
    {:else}
      <div class="views" bind:this={viewsBar}>
        <SegmentedControl
          label={$t('frameleaf_computers_view_label')}
          options={[
            { value: 'everyday', label: $t('frameleaf_bgwork_view_everyday') },
            { value: 'advanced', label: $t('frameleaf_bgwork_view_advanced') },
          ]}
          value={view}
          onChange={(next) => void showView(next as 'everyday' | 'advanced')}
        />
        <span
          >{view === 'advanced'
            ? $t('frameleaf_computers_view_advanced_hint')
            : $t('frameleaf_computers_view_everyday_hint')}</span
        >
      </div>
    {/if}
    {#if inventory === null}
      <InlineError compact message={$t('admin.frameleaf_workers_load_failed')} onRetry={refresh} {retrying} />
    {/if}

    <!-- 2.0's Advanced view has no second page to hold the everyday part, so it draws both on one. -->
    {#if view === 'everyday' || look.isAdvanced}
      {#if ai === 'off'}
        <Notice tone="info" title={$t('frameleaf_computers_ai_off_title')}>
          {$t('frameleaf_computers_ai_off_body')}
          {#snippet action()}
            <a class="button" href={commandCenterUrl('intelligence', 'machine-learning')}>
              {$t('frameleaf_computers_ai_turn_on')}
            </a>
          {/snippet}
        </Notice>
      {/if}
      {#if silent.length > 0}
        <Notice tone="warn" title={hero.title}>{hero.body}</Notice>
      {/if}
      <!-- The approved cards (2026-11-04): each computer with its state, what it does and one way in. -->
      <ul class="computers" aria-label={$t('frameleaf_computers_list_title')}>
        {#each cards as computer (computer.key)}
          {@const state = status(computer)}
          <li class="computer" class:is-warn={state.tone === 'warn'} class:is-off={computer.state === 'off'}>
            <span class="computer-icon"><Icon icon={ICONS[whereOf(computer)]} size="22" aria-hidden /></span>
            <div class="computer-name">
              <strong>{name(computer)}</strong>
              <small>
                {[
                  $t(`frameleaf_computers_where_${whereOf(computer)}` as Translations),
                  platform(computer),
                  computer.card,
                  desktopMemorySummary(computer),
                  desktopPackSummary(computer),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </small>
            </div>
            <div class="computer-status">
              <Pill tone={state.tone}>{state.words}</Pill>
              <small>{note(computer)}</small>
            </div>
            {#if computer.place === 'server'}
              <a class="button" href={commandCenterUrl('processing', 'hardware')}>
                {$t('frameleaf_computers_page_hardware')}<Icon icon={mdiChevronRight} size="16" aria-hidden />
              </a>
            {:else if computer.place === 'cloud'}
              <a class="button" href={commandCenterUrl('cloud', 'cloud-account')}>
                {$t('frameleaf_computers_cloud_credit')}<Icon icon={mdiChevronRight} size="16" aria-hidden />
              </a>
            {:else if desktopOnly(computer) && !hasDesktopDetails(computer)}
              <Button
                variant="danger"
                label={$t('frameleaf_computers_remove_named', { values: { name: name(computer) } })}
                onclick={() => askRemove(computer)}
              >
                {$t('frameleaf_computers_remove')}
              </Button>
            {:else if computer.desktops.length > 0}
              <div class="computer-actions">
                <Button
                  label={$t('frameleaf_computers_manage_named', { values: { name: name(computer) } })}
                  onclick={() => void manage(computer)}
                >
                  {$t('frameleaf_computers_details')}<Icon icon={mdiChevronRight} size="16" aria-hidden />
                </Button>
                <Button
                  variant="danger"
                  label={$t('frameleaf_computers_remove_named', { values: { name: name(computer) } })}
                  onclick={() => askRemove(computer)}
                >
                  {$t('frameleaf_computers_remove')}
                </Button>
              </div>
            {:else}
              <Button
                label={$t('frameleaf_computers_manage_named', { values: { name: name(computer) } })}
                onclick={() => void manage(computer)}
              >
                {$t('frameleaf_computers_details')}<Icon icon={mdiChevronRight} size="16" aria-hidden />
              </Button>
            {/if}
          </li>
        {/each}
        {#if offerCloud}
          <li class="computer is-off">
            <span class="computer-icon"><Icon icon={mdiCloudOutline} size="22" aria-hidden /></span>
            <div class="computer-name">
              <strong>{$t('frameleaf_computers_cloud')}</strong>
              <small>{$t('frameleaf_computers_cloud_offer')}</small>
            </div>
            <div class="computer-status">
              <Pill tone="off">{$t('frameleaf_computers_cloud_not_set_up')}</Pill>
            </div>
            <a class="button" href={commandCenterUrl('cloud', 'cloud-processing')}>
              {$t('frameleaf_computers_cloud_set_up')}<Icon icon={mdiChevronRight} size="16" aria-hidden />
            </a>
          </li>
        {/if}
        <li class="add-tile">
          <button
            bind:this={addButton}
            type="button"
            class="add"
            aria-expanded={addOpen}
            aria-controls="add-a-computer"
            onclick={() => (addOpen = !addOpen)}
          >
            <Icon icon={mdiPlus} size="20" aria-hidden />
            <span>
              <strong>{$t('frameleaf_computers_add')}</strong>
              <small>{$t('frameleaf_computers_add_tile')}</small>
            </span>
          </button>
        </li>
      </ul>
      {#if addOpen}
        <div bind:this={addSection} id="add-a-computer" class="anchor">
          <Section title={$t('frameleaf_computers_add')} description={$t('frameleaf_computers_add_description')}>
            <Row label={$t('frameleaf_computers_add_address')} help={$t('frameleaf_computers_add_address_help')}>
              <Button onclick={() => void connectByAddress()}>{$t('frameleaf_computers_add_address_button')}</Button>
            </Row>
            <Row label={$t('frameleaf_computers_add_studio')} help={$t('frameleaf_computers_add_studio_help')}>
              <Button onclick={() => void connectStudio()}>{$t('frameleaf_computers_add_studio_button')}</Button>
            </Row>
          </Section>
        </div>
      {/if}
      {#if (inventory?.desktopHelpers ?? []).length > 0}
        <!-- FL-1484: whose photos each Frameleaf Desktop helper works on. -->
        <DesktopHousehold desktops={inventory?.desktopHelpers ?? []} onChanged={refresh} />
      {/if}
    {/if}
    {#if view === 'everyday'}
      <WhereWorkRuns part="everyday" draft={everydayDraft} refreshKey={inventoryKey} onAdd={() => void addComputer()} />
    {:else}
      <!-- Advanced (prototype `WorkV3.jsx` ComputersAdvanced): Each computer, Finer choices, Limits for each
         person, Connections, History, then what is set somewhere else. The operator managers (addresses,
         access keys, connection codes, what each computer reported) stay reachable, closed under Each
         computer, since the app has no page for one computer yet. -->
      <Section title={$t('frameleaf_computers_each')} description={$t('frameleaf_computers_each_description')}>
        {#each computers as computer (computer.key)}
          {@const state = status(computer)}
          <Row
            label={name(computer)}
            help={[
              $t(`frameleaf_computers_where_${whereOf(computer)}` as Translations),
              platform(computer),
              computer.card,
              state.words,
              helps(computer).length > 0 ? list(helps(computer)) : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          >
            {#if computer.place === 'cloud'}
              <a class="button" href={commandCenterUrl('cloud', 'cloud-processing')}>
                {$t('frameleaf_computers_manage')}<Icon icon={mdiChevronRight} size="16" aria-hidden />
              </a>
            {:else if desktopOnly(computer) && !hasDesktopDetails(computer)}
              <Button
                variant="danger"
                label={$t('frameleaf_computers_remove_named', { values: { name: name(computer) } })}
                onclick={() => askRemove(computer)}
              >
                {$t('frameleaf_computers_remove')}
              </Button>
            {:else}
              <Button
                label={$t('frameleaf_computers_manage_named', { values: { name: name(computer) } })}
                onclick={() => void manage(computer)}
              >
                {$t('frameleaf_computers_manage')}<Icon icon={mdiChevronRight} size="16" aria-hidden />
              </Button>
              {#if computer.desktops.length > 0}
                <Button
                  variant="danger"
                  label={$t('frameleaf_computers_remove_named', { values: { name: name(computer) } })}
                  onclick={() => askRemove(computer)}
                >
                  {$t('frameleaf_computers_remove')}
                </Button>
              {/if}
            {/if}
          </Row>
        {/each}
        <div bind:this={technical}>
          <Advanced summary={$t('frameleaf_computers_technical')}>
            <div class="operators">
              <section
                id="studio-helpers"
                class="anchor operator"
                bind:this={studioDetails}
                aria-labelledby="studio-helpers-title"
              >
                <h3 id="studio-helpers-title">{$t('frameleaf_computers_details_studio')}</h3>
                <RenderWorkersSection
                  data={data.render}
                  store={renderState}
                  part="helpers"
                  {enrolRequest}
                  onChanged={() => void refresh()}
                />
              </section>
              <section
                id="ml-destinations"
                class="anchor operator"
                bind:this={aiDetails}
                aria-labelledby="ml-destinations-title"
              >
                <h3 id="ml-destinations-title">{$t('frameleaf_computers_details_ai')}</h3>
                <p>{$t('frameleaf_computers_details_ai_help')}</p>
                <MlDestinationsPanel
                  {destinations}
                  {routes}
                  {addRequest}
                  showRoutes={false}
                  onChanged={(next) => {
                    if (next) {
                      destinations = next.destinations;
                      routes = next.routes;
                    }
                    void refresh();
                  }}
                />
              </section>
              {#if inventory}
                <section class="operator" aria-labelledby="checks-title">
                  <h3 id="checks-title">{$t('frameleaf_computers_details_checks')}</h3>
                  <p>{$t('frameleaf_computers_checks_description')}</p>
                  <WorkerInventoryPanel
                    {inventory}
                    {destinations}
                    refreshKey={inventoryKey}
                    onInventory={(next) => (inventory = next)}
                  />
                </section>
              {/if}
            </div>
          </Advanced>
        </div>
      </Section>
      <WhereWorkRuns
        part={look.isAdvanced ? 'both' : 'advanced'}
        draft={advancedDraft}
        refreshKey={inventoryKey}
        onAdd={() => void addComputer()}
      >
        {#snippet between()}
          <RenderWorkersSection data={data.render} store={renderState} part="limits" />
        {/snippet}
        {#snippet connections()}
          {#if settingsDraft}
            {@const checks = settingsDraft.draft.machineLearning.availabilityChecks}
            <Row label={$t('frameleaf_computers_checks_keep')} help={$t('frameleaf_computers_checks_keep_help')}>
              <Switch
                label={$t('frameleaf_computers_checks_keep')}
                checked={checks.enabled}
                held={configFile}
                onChange={(value) => (checks.enabled = value)}
              />
            </Row>
            <Row label={$t('frameleaf_computers_checks_every')} help={$t('frameleaf_computers_checks_every_help')}>
              <Figure
                label={$t('frameleaf_computers_checks_every_label')}
                unit={$t('frameleaf_intel_unit_seconds')}
                min={1}
                max={3600}
                step={1}
                value={seconds(checks.interval)}
                disabled={configFile || !checks.enabled}
                onChange={(value) => (checks.interval = Math.round(value * 1000))}
              />
            </Row>
            <Row label={$t('frameleaf_computers_checks_wait')} help={$t('frameleaf_computers_checks_wait_help')}>
              <Figure
                label={$t('frameleaf_computers_checks_wait_label')}
                unit={$t('frameleaf_intel_unit_seconds')}
                min={0.1}
                max={600}
                step={0.5}
                value={seconds(checks.timeout)}
                disabled={configFile || !checks.enabled}
                onChange={(value) => (checks.timeout = Math.round(value * 1000))}
              />
            </Row>
            <ModelDownloadKey />
          {/if}
        {/snippet}
      </WhereWorkRuns>
      <RenderWorkersSection data={data.render} store={renderState} part="history" />
      <Section title={$t('frameleaf_workruns_elsewhere')} description={$t('frameleaf_workruns_elsewhere_description')}>
        <Row label={$t('frameleaf_workruns_quality')} help={$t('frameleaf_workruns_quality_help')}>
          <a class="button" href={Route.systemSettings({ isOpen: OpenQueryParam.IMAGE_DESCRIPTION })}>
            {$t('frameleaf_workruns_quality_open')}
          </a>
        </Row>
        <Row label={$t('frameleaf_workruns_cloud_row')} help={$t('frameleaf_workruns_cloud_help')}>
          <a class="button" href={commandCenterUrl('cloud')}>{$t('frameleaf_workruns_cloud_open')}</a>
        </Row>
        <Row label={$t('frameleaf_workruns_speed')} help={$t('frameleaf_workruns_speed_help')}>
          <a class="button" href={Route.hardware()}>{$t('frameleaf_computers_page_hardware')}</a>
        </Row>
      </Section>
    {/if}
  {/if}
  {#if removeTarget}
    <RemoveDesktopHelperDialog
      name={removeTarget.name}
      desktops={removeTarget.desktops}
      onClose={closeRemove}
      onRemoved={refresh}
    />
  {/if}
</KitPage>

<style>
  a.button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: var(--fl-space-1);
    text-decoration: none;
    white-space: nowrap;
  }
  a.button:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  /* A link that jumps here leaves room above the heading. */
  .anchor {
    scroll-margin-top: var(--fl-space-6);
  }
  /* The operator managers under Each computer's technical details: inside the card, never wider than it. */
  .operators {
    display: grid;
    gap: var(--fl-space-6);
    min-width: 0;
    padding-top: var(--fl-space-3);
  }
  .operator {
    display: grid;
    gap: var(--fl-space-2);
    min-width: 0;
    max-width: 100%;
    overflow-x: auto;
  }
  .operator h3 {
    margin: 0;
    font-size: var(--fl-font-callout);
    font-weight: 600;
  }
  .operator > p {
    max-width: 640px;
    margin: 0 0 var(--fl-space-2);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .detail-back {
    margin-block-end: var(--fl-space-4);
  }
  .views {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-3);
    margin-block-end: var(--fl-space-4);
  }
  .views > span {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  /* The approved computer cards (2026-11-04). */
  .computers {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
    gap: var(--fl-space-3);
    margin: 0 0 var(--fl-space-6);
    padding: 0;
    list-style: none;
  }
  .computer {
    display: grid;
    /* The name keeps room for a word or two; a long status note wraps in its own column. */
    grid-template-columns: auto minmax(96px, 1fr) auto;
    grid-template-rows: auto auto;
    align-items: center;
    gap: var(--fl-space-3) var(--fl-space-3);
    padding: var(--fl-space-4);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .computer.is-warn {
    border-color: color-mix(in srgb, var(--fl-warning) 45%, var(--fl-border));
  }
  .computer-name strong {
    display: block;
    font-weight: 600;
  }
  .computer-name small,
  .computer-status small {
    display: block;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .computer-icon {
    display: grid;
    place-items: center;
    width: 40px;
    height: 40px;
    color: var(--fl-accent);
    background: var(--fl-accent-soft);
    border-radius: var(--fl-radius-sm);
  }
  .computer.is-warn .computer-icon {
    color: var(--fl-warning);
    background: color-mix(in srgb, var(--fl-warning) 14%, transparent);
  }
  .computer.is-off .computer-icon {
    color: var(--fl-muted);
    background: var(--fl-raised);
  }
  .computer-status {
    display: grid;
    justify-items: end;
    gap: var(--fl-space-half);
    max-width: 168px;
    text-align: end;
  }
  .computer > :global(.button),
  .computer > :global(button),
  .computer-actions {
    grid-column: 1 / -1;
    justify-self: start;
  }
  .computer-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
  }
  .add-tile {
    display: grid;
  }
  .add {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    padding: var(--fl-space-4);
    color: var(--fl-text);
    font: inherit;
    text-align: start;
    background: none;
    border: 1px dashed var(--fl-border-strong);
    border-radius: var(--fl-radius-card);
    cursor: pointer;
  }
  .add:hover,
  .add[aria-expanded='true'] {
    background: var(--fl-accent-soft);
    border-color: var(--fl-accent);
  }
  .add > :global(svg) {
    flex: none;
    color: var(--fl-accent);
  }
  .add strong {
    display: block;
    font-weight: 600;
  }
  .add small {
    display: block;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  @media (max-width: 700px) {
    .computers {
      grid-template-columns: 1fr;
    }
  }
</style>
