<script lang="ts">
  /**
   * Computers and Work in 2.0 (FL-2542, prototype `ServerWork.jsx`): which computer does each kind of work, drawn, with
   * what is open beside it. It replaces Computers, Where Work Runs and Background Work. The Job manager owns the tasks
   * and every command; `work-map.ts` has the rules for where work sits and may go. A move is saved at once, with Undo.
   */
  import { replaceState } from '$app/navigation';
  import { page } from '$app/state';
  import '$lib/frameleaf/look2-work.css';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import ComputerMap, { type MapLane, type MapWork } from '$lib/components/frameleaf/computers/ComputerMap.svelte';
  import ConnectionChecks from '$lib/components/frameleaf/computers/ConnectionChecks.svelte';
  import DesktopDetails from '$lib/components/frameleaf/computers/DesktopDetails.svelte';
  import DesktopHousehold from '$lib/components/frameleaf/computers/DesktopHousehold.svelte';
  import Machine, { type MachineKind } from '$lib/components/frameleaf/computers/Machine.svelte';
  import RemoveDesktopHelperDialog from '$lib/components/frameleaf/computers/RemoveDesktopHelperDialog.svelte';
  import WorkPanel, { type PlaceChoice } from '$lib/components/frameleaf/computers/WorkPanel.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import MlDestinationsPanel from '$lib/components/frameleaf/MlDestinationsPanel.svelte';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Pill from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Select from '$lib/components/frameleaf/settings/kit/Select.svelte';
  import WorkerInventoryPanel from '$lib/components/frameleaf/WorkerInventoryPanel.svelte';
  import { t } from '$lib/frameleaf/american';
  import { loadCloudChoices, type PersonCloudChoice } from '$lib/frameleaf/cloud-processing-choice';
  import {
    aiState,
    canRunStudioWork,
    computersFrom,
    desktopIsSleeping,
    householdComputers,
    whereOf,
    type Computer,
  } from '$lib/frameleaf/computers';
  import { confirmFrameleaf } from '$lib/frameleaf/confirm';
  import { workFeatureRows } from '$lib/frameleaf/look2-work-rows';
  import { workPercent } from '$lib/frameleaf/look2-work';
  import { moveSource, SOURCE_NAME_KEY } from '$lib/frameleaf/processing-order';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { getSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { toastUndo } from '$lib/frameleaf/toast';
  import type { WorkFeature, WorkFeatureId } from '$lib/frameleaf/work-features';
  import {
    askFirst,
    canTake,
    laneOf,
    laneOfComputer,
    moveTo,
    placeFollower,
    SERVER_LANE,
    SHARED_LANES,
    type LaneKey,
    type MapFacts,
  } from '$lib/frameleaf/work-map';
  import { runsHere, WORK_KINDS, workKindNameKey, type WorkKind } from '$lib/frameleaf/work-places';
  import {
    ASK,
    CLOUD,
    DESKTOPS,
    FOLLOW,
    followerChoice,
    followerChoices,
    FOLLOWERS,
    NONE,
    SAME,
    type Follower,
  } from '$lib/frameleaf/work-routes';
  import type { WorkPageParts } from '$lib/frameleaf/work-page';
  import { WORKER_INVENTORY_REFRESH_MS } from '$lib/frameleaf/worker-inventory';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { handleError } from '$lib/utils/handle-error';
  import { locale } from '$lib/stores/preferences.store';
  import {
    CloudMlConnection,
    DesktopAffinityMode,
    getCloudMlStatus,
    getHardwareCheck,
    getMlProcessingOrder,
    getMlWorkloadRoutes,
    getRenderWorkerCompatibility,
    getStorage,
    getWorkerInventory,
    listMlDestinations,
    MlDestinationKind,
    MlUnavailableMode,
    MlWhenUnavailable,
    QueueName,
    setDesktopHousehold,
    setMlPlacements,
    setMlProcessingOrder,
    StartWith,
    WorkerInventorySource,
    type CloudMlStatusResponseDto,
    type HardwareCheckResponseDto,
    type MlDestinationResponseDto,
    type MlPlacementDto,
    type MlProcessingOrderResponseDto,
    type MlProcessingOrderUpdateDto,
    type MlWorkloadRouteDto,
    type RenderWorkerCompatibilityResponseDto,
    type WorkerInventoryResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAccountMultipleOutline,
    mdiArrowDown,
    mdiArrowUp,
    mdiBroom,
    mdiChevronRight,
    mdiClose,
    mdiClosedCaptionOutline,
    mdiHistory,
    mdiImageMultipleOutline,
    mdiImageSearchOutline,
    mdiImageSizeSelectLarge,
    mdiLanDisconnect,
    mdiLockOutline,
    mdiMotionPlayOutline,
    mdiMovieEditOutline,
    mdiRefresh,
    mdiTagTextOutline,
    mdiTextRecognition,
    mdiTuneVariant,
  } from '@mdi/js';
  import { onMount } from 'svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import type { Translations } from 'svelte-i18n';
  import { loadRenderWorkers, type RenderWorkersData } from './loaders';
  import { RenderWorkersState } from './render-workers-state.svelte';
  import RenderWorkersSection from './RenderWorkersSection.svelte';

  let { parts, kit, everyday, summary, spokenWords, busy, start, onFeature, onTask, onSpoken, every }: WorkPageParts =
    $props();

  // ---- what the server knows -------------------------------------------------------------------------

  let destinations = $state<MlDestinationResponseDto[]>();
  let routes = $state<MlWorkloadRouteDto[]>([]);
  let inventory = $state<WorkerInventoryResponseDto | null>(null);
  let compatibility = $state<RenderWorkerCompatibilityResponseDto | null>(null);
  let hardware = $state<HardwareCheckResponseDto | null>(null);
  let cloud = $state<CloudMlStatusResponseDto | null>(null);
  let processing = $state<MlProcessingOrderResponseDto | null>(null);
  let people = $state<PersonCloudChoice[]>([]);
  let full = $state(0);
  let renderData = $state.raw<RenderWorkersData>();
  let renderState = $state.raw<RenderWorkersState>();
  let failed = $state(false);
  let incomplete = $state(false);
  let inventoryKey = $state(0);

  let generation = 0;
  const load = async () => {
    const mine = ++generation;
    let missing = false;
    /** A reading the page can do without: it says so, and draws the rest. */
    const read = <T,>(request: () => Promise<T>) =>
      request().catch(() => {
        missing = true;
        return null;
      });
    try {
      const [places, saved, nextInventory, nextCompatibility, nextHardware, nextCloud, nextProcessing] =
        await Promise.all([
          listMlDestinations(),
          getMlWorkloadRoutes(),
          read(getWorkerInventory),
          read(getRenderWorkerCompatibility),
          read(getHardwareCheck),
          read(getCloudMlStatus),
          read(getMlProcessingOrder),
        ]);
      if (mine !== generation) {
        return;
      }
      routes = saved.routes;
      inventory = nextInventory;
      compatibility = nextCompatibility;
      hardware = nextHardware;
      cloud = nextCloud;
      processing = nextProcessing;
      destinations = places;
      inventoryKey += 1;
      failed = false;
      incomplete = missing;
    } catch {
      if (mine === generation) {
        failed = true;
      }
    }
  };
  onMount(() => {
    void load();
    void loadCloudChoices().then((choices) => (people = choices));
    void getStorage()
      .then(({ diskUsagePercentage }) => (full = diskUsagePercentage / 100))
      .catch(() => {});
    void loadRenderWorkers()
      .then((data) => {
        renderData = data;
        renderState = new RenderWorkersState(data, () => $t('frameleaf_render_workers_unable_to_load'));
      })
      .catch(() => (incomplete = true));
    // What each computer is working on now. Everything else here changes only when somebody changes it.
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        const mine = generation;
        void getWorkerInventory()
          .then((next) => mine === generation && (inventory = next))
          .catch(() => {});
      }
    }, WORKER_INVENTORY_REFRESH_MS);
    return () => {
      generation = -1;
      clearInterval(timer);
    };
  });

  const settings = getSystemConfigDraft();
  const savedCloud = $derived(settings?.baseline.frameleafCloud?.cloudMl);
  const locked = $derived(featureFlagsManager.value.configFile);
  const cloudOn = $derived(
    !!cloud &&
      cloud.connection !== CloudMlConnection.NotLinked &&
      cloud.connection !== CloudMlConnection.NotConfigured &&
      !!savedCloud?.enabled,
  );
  const computers = $derived(householdComputers(computersFrom(inventory)));
  const facts = $derived<MapFacts>({
    destinations: destinations ?? [],
    routes,
    cloudRouting: savedCloud?.routing,
    cloudOn,
    ownOrders: processing?.workloads,
    desktopHelpers: inventory?.desktopHelpers?.length ?? 0,
    computers,
    desktopChoices: processing?.desktops,
    lockedAffinity:
      processing?.affinity?.workloads?.['nsfw-detection'] ?? DesktopAffinityMode.PreferDesktopWithServerFallback,
    canExport: canRunStudioWork(compatibility, 'export'),
  });
  const ai = $derived(aiState(inventory));

  // ---- the work --------------------------------------------------------------------------------------

  type WorkId = WorkKind | 'ready' | 'upkeep';
  const ICONS: Record<WorkId, string> = {
    ready: mdiImageMultipleOutline,
    search: mdiImageSearchOutline,
    faces: mdiAccountMultipleOutline,
    ocr: mdiTextRecognition,
    descriptions: mdiTagTextOutline,
    studio: mdiClosedCaptionOutline,
    upscale: mdiImageSizeSelectLarge,
    restoration: mdiTuneVariant,
    interpolation: mdiMotionPlayOutline,
    render: mdiMovieEditOutline,
    locked: mdiLockOutline,
    upkeep: mdiBroom,
  };
  const WORK: readonly WorkId[] = ['ready', ...WORK_KINDS, 'upkeep'];
  const FEATURE: Partial<Record<WorkId, WorkFeatureId>> = {
    ready: 'ready',
    search: 'search',
    faces: 'faces',
    ocr: 'text',
    descriptions: 'descriptions',
    studio: 'transcripts',
    render: 'export',
    upkeep: 'upkeep',
  };
  const SETTINGS: Partial<Record<WorkId, string>> = {
    ready: commandCenterUrl('editing', 'image'),
    search: commandCenterUrl('intelligence', 'smart-search'),
    faces: commandCenterUrl('intelligence', 'faces'),
    ocr: commandCenterUrl('intelligence', 'documents'),
    descriptions: commandCenterUrl('intelligence', 'descriptions'),
    locked: commandCenterUrl('intelligence', 'sensitive-detection'),
    restoration: commandCenterUrl('editing', 'restoration'),
    render: commandCenterUrl('editing', 'studio'),
    upkeep: commandCenterUrl('care'),
  };
  const isKind = (id: WorkId): id is WorkKind => id !== 'ready' && id !== 'upkeep';
  const workName = (id: WorkId) =>
    isKind(id) ? $t(workKindNameKey(id)) : $t(`frameleaf_work_feature_${id}` as Translations);
  const workAbout = (id: WorkId) =>
    isKind(id)
      ? $t(`frameleaf_workruns_use_${id}` as Translations)
      : $t(`frameleaf_work_feature_${id}_does` as Translations);

  const rows = $derived(workFeatureRows({ parts, kit, summary, spokenWords, words: $t, locale: $locale ?? undefined }));
  const rowOf = (id: WorkId) =>
    (id === 'studio' ? rows.find((row) => row.feature.id === 'spoken') : undefined) ??
    rows.find((row) => row.feature.id === FEATURE[id] && row.tasks.length > 0);
  const lockedTask = $derived(parts.tasks.filter(({ row }) => row.definition.name === QueueName.NsfwDetection));
  const tasksOf = (id: WorkId) => (id === 'locked' ? lockedTask : (rowOf(id)?.tasks ?? []));
  /** One computer and no cloud: there is no order to speak of, so work sits on this server, or nowhere. */
  const solo = $derived(computers.every(({ place }) => place === 'server') && !cloudOn);
  const laneFor = (id: WorkId): LaneKey => {
    const lane = isKind(id) ? laneOf(id, facts) : SERVER_LANE;
    return solo && lane === FOLLOW && isKind(id) ? (canTake(id, SERVER_LANE, facts).why ? NONE : SERVER_LANE) : lane;
  };
  const workOn = (lane: LaneKey) => WORK.filter((id) => laneFor(id) === lane);

  const silent = (computer: Computer | undefined) =>
    computer?.state === 'not-answering' || computer?.state === 'needs-models';
  const chipOf = (id: WorkId, lane: LaneKey): MapWork => {
    const row = rowOf(id);
    const stuck = !!row && row.left > 0 && silent(computers.find((one) => laneOfComputer(one) === lane));
    const going = !!row && (row.left > 0 || row.failed > 0 || row.paused) && lane !== NONE;
    return {
      id,
      name: workName(id),
      icon: ICONS[id],
      line: stuck ? $t('frameleaf_server2_waiting_for') : going ? row.line : undefined,
      percent: going && row.running && !stuck ? workPercent(row.done, row.left) : undefined,
      look: stuck || (going && row.failed > 0 && row.left === 0 && !row.paused),
      fixed: !isKind(id) || id === 'render',
    };
  };

  // ---- the lanes -------------------------------------------------------------------------------------

  const computerName = (computer: Computer) =>
    computer.place === 'server'
      ? $t('frameleaf_computers_this_server')
      : computer.place === 'cloud'
        ? $t('frameleaf_computers_cloud')
        : computer.name;
  const SHARED: Record<(typeof SHARED_LANES)[number], { drawn: MachineKind; name: Translations; about: Translations }> =
    {
      [FOLLOW]: { drawn: 'queue', name: 'frameleaf_server2_order', about: 'frameleaf_server2_order_about' },
      [DESKTOPS]: { drawn: 'any', name: 'frameleaf_server2_desktops', about: 'frameleaf_server2_desktops_about' },
      [ASK]: { drawn: 'ask', name: 'frameleaf_server2_ask', about: 'frameleaf_server2_ask_about' },
      [NONE]: { drawn: 'off', name: 'frameleaf_server2_none', about: 'frameleaf_server2_none_about' },
    };
  const isShared = (lane: LaneKey): lane is keyof typeof SHARED => Object.hasOwn(SHARED, lane);
  const computerAt = (lane: LaneKey) => computers.find((computer) => laneOfComputer(computer) === lane);
  const laneName = (lane: LaneKey) => {
    const computer = computerAt(lane);
    return isShared(lane)
      ? $t(SHARED[lane].name)
      : computer
        ? computerName(computer)
        : $t(lane === CLOUD ? 'frameleaf_computers_cloud' : 'frameleaf_computers_this_server');
  };
  const drawnAs = (lane: LaneKey): MachineKind => {
    if (isShared(lane)) {
      return SHARED[lane].drawn;
    }
    if (lane === SERVER_LANE || lane === CLOUD) {
      return lane === CLOUD ? 'cloud' : 'nas';
    }
    const computer = computerAt(lane);
    return computer?.desktops.some(({ platform }) => platform.startsWith('mac'))
      ? 'studio'
      : computer && whereOf(computer) === 'server'
        ? 'crate'
        : 'tower';
  };
  const touch = new MediaQuery('(pointer: coarse)', false);
  const emptyWords = $derived(
    $t(touch.current ? 'frameleaf_server2_lane_empty_touch' : 'frameleaf_server2_lane_empty'),
  );
  const isWorking = (computer: Computer) =>
    [
      ...computer.entries.flatMap(({ working, rendering }) => [...(working ?? []), ...(rendering ?? [])]),
      ...computer.desktops.flatMap(({ working }) => working ?? []),
    ].some(({ active }) => active > 0);
  const statusOf = (computer: Computer): NonNullable<MapLane['status']> => {
    if (computer.place === 'server' && ai !== 'ready' && ai !== 'unchecked') {
      return ai === 'off'
        ? { tone: 'good', words: $t('frameleaf_computers_state_ai_off') }
        : { tone: 'warn', words: $t('frameleaf_computers_state_ai_silent') };
    }
    if (desktopIsSleeping(computer)) {
      return { tone: 'warn', words: $t('frameleaf_computers_state_asleep') };
    }
    if (isWorking(computer)) {
      return { tone: 'good', words: $t('frameleaf_server2_working') };
    }
    return {
      // without models is only worth a warning once it has work
      tone:
        computer.state === 'ready'
          ? 'good'
          : computer.state === 'search-refused'
            ? 'warn'
            : computer.state === 'needs-models' &&
                workOn(laneOfComputer(computer)).every((id) => !isKind(id) || id === 'render')
              ? 'off'
              : silent(computer)
                ? 'warn'
                : 'off',
      words: $t(`frameleaf_computers_state_${computer.state.replaceAll('-', '_')}` as Translations),
    };
  };
  const aboutOf = (computer: Computer) =>
    [
      computer.desktops[0] && $t(`frameleaf_computers_platform_${computer.desktops[0].platform}` as Translations),
      computer.card,
    ]
      .filter(Boolean)
      .join(', ') || $t(`frameleaf_computers_where_${whereOf(computer)}` as Translations);
  const computerLane = (computer: Computer): MapLane => {
    const key = laneOfComputer(computer);
    const status = statusOf(computer);
    const moving = isWorking(computer);
    return {
      key,
      drawn: drawnAs(key),
      lamp: status.tone === 'warn' ? 'warn' : status.tone === 'off' ? 'off' : moving ? 'busy' : 'good',
      name: computerName(computer),
      about: aboutOf(computer),
      status,
      moving: moving && computer.place !== 'server',
      work: workOn(key).map((id) => chipOf(id, key)),
      empty: emptyWords,
    };
  };
  const home = $derived<MapLane[]>([
    // This server is always drawn: its own work runs there whether or not the inventory could be read.
    ...(computers.some(({ place }) => place === 'server')
      ? []
      : [
          {
            key: SERVER_LANE,
            drawn: 'nas' as const,
            lamp: 'off' as const,
            name: $t('frameleaf_computers_this_server'),
            about: $t('frameleaf_computers_where_server'),
            work: workOn(SERVER_LANE).map((id) => chipOf(id, SERVER_LANE)),
          },
        ]),
    ...computers.filter(({ place }) => place !== 'cloud').map((computer) => computerLane(computer)),
  ]);
  const away = $derived<MapLane[]>([
    {
      key: CLOUD,
      drawn: 'cloud',
      lamp: cloudOn ? 'good' : 'off',
      name: $t('frameleaf_computers_cloud'),
      about: $t('frameleaf_server2_cloud_about'),
      status: cloudOn
        ? { tone: 'good', words: $t('frameleaf_computers_state_ready') }
        : { tone: 'off', words: $t('frameleaf_computers_cloud_not_set_up') },
      work: workOn(CLOUD).map((id) => chipOf(id, CLOUD)),
      empty: cloudOn ? emptyWords : $t('frameleaf_server2_cloud_empty'),
    },
  ]);
  const offered = (lane: LaneKey) =>
    lane === ASK ? cloudOn : lane === DESKTOPS ? !!facts.desktopHelpers : lane === FOLLOW ? !solo : true;
  const shared = $derived(
    SHARED_LANES.filter((lane) => workOn(lane).length > 0 || (!everyday && !solo && offered(lane))).map(
      (lane): MapLane => ({
        key: lane,
        drawn: SHARED[lane].drawn,
        lamp: 'off',
        name: $t(SHARED[lane].name),
        about: $t(SHARED[lane].about),
        work: workOn(lane).map((id) => chipOf(id, lane)),
        empty: emptyWords,
      }),
    ),
  );

  // ---- moving work ----------------------------------------------------------------------------------

  let saving = $state(false);
  const expect = (kind: WorkKind, lane: LaneKey) => {
    if (isShared(lane) || lane === CLOUD) {
      return $t(
        (
          {
            [FOLLOW]: 'frameleaf_server2_expect_order',
            [DESKTOPS]: 'frameleaf_server2_expect_desktops',
            [ASK]: 'frameleaf_server2_expect_ask',
            [NONE]: 'frameleaf_server2_expect_none',
            [CLOUD]: 'frameleaf_server2_expect_cloud',
          } as Record<LaneKey, Translations>
        )[lane],
      );
    }
    if (lane === SERVER_LANE) {
      const slow = runsHere(kind, { check: hardware, compatibility }) === 'slow';
      return $t(slow ? 'frameleaf_server2_expect_slow' : 'frameleaf_server2_expect_server');
    }
    const card = computerAt(lane)?.card;
    return card ? $t('frameleaf_server2_expect_card', { values: { card } }) : $t('frameleaf_server2_expect_helper');
  };
  const answer = (id: string, lane: LaneKey) => {
    if (!isKind(id as WorkId)) {
      return { can: false, words: $t('frameleaf_server2_why_fixed') };
    }
    const kind = id as WorkKind;
    const verdict = canTake(kind, lane, facts);
    if (verdict.why) {
      return {
        can: false,
        words: $t(`frameleaf_server2_why_${verdict.why.replaceAll('-', '_')}` as Translations),
      };
    }
    return { can: !saving, words: verdict.waits ? $t('frameleaf_server2_expect_waits') : expect(kind, lane) };
  };
  /** Runs a save, then reads back what is true now; a failed one says so and changes nothing here. */
  const save = async (change: () => Promise<void>) => {
    saving = true;
    try {
      await change();
    } catch (error) {
      handleError(error, $t('frameleaf_server2_move_failed'));
    } finally {
      // the cloud choices are kept with the server's settings
      await Promise.all([load(), settings?.refresh()]);
      saving = false;
    }
  };
  const place = (placements: MlPlacementDto[], message: string) =>
    save(async () => {
      const { previous } = await setMlPlacements({ mlPlacementsUpdateDto: { placements } });
      toastUndo(message, () =>
        save(async () => void (await setMlPlacements({ mlPlacementsUpdateDto: { placements: previous } }))),
      );
    });
  const saveOrder = async (change: Partial<MlProcessingOrderUpdateDto>) => {
    if (processing) {
      const order = processing.order;
      await save(async () => void (await setMlProcessingOrder({ mlProcessingOrderUpdateDto: { order, ...change } })));
    }
  };
  const affinity = (mode: DesktopAffinityMode): Partial<MlProcessingOrderUpdateDto> => ({
    affinity: {
      ...processing?.affinity,
      workloads: { ...processing?.affinity?.workloads, 'nsfw-detection': mode },
    },
  });
  const move = async (id: string, lane: LaneKey) => {
    const kind = id as WorkKind;
    const from = laneFor(kind);
    const next = moveTo(kind, lane, facts);
    if (!next || saving) {
      return;
    }
    const values = { name: workName(kind), place: laneName(lane) };
    if (
      askFirst(kind, from, lane) &&
      !(await confirmFrameleaf({
        title: $t('frameleaf_server2_move_title', { values }),
        prompt: $t(lane === CLOUD ? 'frameleaf_server2_move_cloud' : 'frameleaf_server2_move_home'),
        confirmText: $t('frameleaf_server2_move_confirm'),
      }))
    ) {
      return;
    }
    const message =
      lane === NONE
        ? $t('frameleaf_server2_moved_none', { values })
        : lane === ASK
          ? $t('frameleaf_server2_moved_ask', { values })
          : lane === FOLLOW
            ? $t('frameleaf_server2_moved_order', { values })
            : $t('frameleaf_server2_moved', { values });
    if ('placements' in next) {
      await place(next.placements, message);
      return;
    }
    const before = facts.lockedAffinity;
    await save(async () => {
      await setMlProcessingOrder({
        mlProcessingOrderUpdateDto: { order: processing?.order ?? [], ...affinity(next.affinity) },
      });
      toastUndo(message, () => saveOrder(affinity(before)));
    });
  };

  // ---- what is open beside the picture --------------------------------------------------------------

  type Rule = 'add' | 'down' | 'limits' | 'checks' | 'history';
  type Open = { work: WorkId } | { lane: LaneKey } | { rule: Rule };
  const RULES: { id: Rule; name: Translations; icon: string }[] = [
    { id: 'down', name: 'frameleaf_server2_down', icon: mdiLanDisconnect },
    { id: 'limits', name: 'frameleaf_server2_limits', icon: mdiAccountMultipleOutline },
    { id: 'checks', name: 'frameleaf_server2_check', icon: mdiRefresh },
    { id: 'history', name: 'frameleaf_server2_history', icon: mdiHistory },
  ];
  const opened = (): Open | undefined => {
    const params = page.url.searchParams;
    const work = WORK.find((id) => start && (FEATURE[id] === start || (start === 'spoken' && id === 'studio')));
    const key = params.get('computer');
    return params.has('add') ? { rule: 'add' } : work ? { work } : key ? { lane: laneOfComputer({ key }) } : undefined;
  };
  let open = $state<Open | undefined>(opened());
  const remember = async (url: URL) => {
    try {
      await replaceState(url, page.state);
    } catch {
      // Before the router's first navigation the address stays as it was.
    }
  };
  const show = (next: Open | undefined) => {
    open = next;
    const url = new URL(page.url.href);
    for (const key of ['add', 'computer', 'feature']) {
      url.searchParams.delete(key);
    }
    const computer = next && 'lane' in next ? computerAt(next.lane) : undefined;
    const feature = next && 'work' in next ? FEATURE[next.work] : undefined;
    if (computer) {
      url.searchParams.set('computer', computer.key);
    }
    if (feature) {
      url.searchParams.set('feature', feature);
    }
    void remember(url);
  };
  const toggle = (next: Open) => show(JSON.stringify(next) === JSON.stringify(open) ? undefined : next);
  const title = $derived(
    !open
      ? ''
      : 'work' in open
        ? workName(open.work)
        : 'lane' in open
          ? laneName(open.lane)
          : open.rule === 'add'
            ? $t('frameleaf_computers_add')
            : $t(RULES.find(({ id }) => id === (open as { rule: Rule }).rule)!.name),
  );
  const wide = new MediaQuery('(min-width: 1180px)', true);
  let chosenView = $state('home');
  const view = $derived(everyday ? 'home' : chosenView);

  let menu = $state<{ work: WorkId; at: { x: number; y: number } | null }>();
  const pause = (id: WorkId) => {
    const row = rowOf(id);
    if (!row) {
      return;
    }
    const starts = row.paused || row.tonight.length > 0;
    if (row.feature.id === 'spoken') {
      onSpoken(!row.paused);
    } else {
      onFeature(row.feature, starts ? 'resume' : 'pause', row.tonight.length > 0 ? row.tonight : undefined);
    }
  };

  /** Every place a kind of work may run, this server first. Those that can't take it say why. */
  const placesFor = (id: WorkId): PlaceChoice[] => {
    if (!isKind(id) || id === 'render') {
      return [];
    }
    const at = laneFor(id);
    const lanes = [
      ...home.map(({ key }) => key),
      CLOUD,
      ...SHARED_LANES.filter((lane) => lane === at || lane === NONE || (!everyday && offered(lane))),
    ];
    return lanes.map((lane) => {
      const verdict = canTake(id, lane, facts);
      const own = computerAt(lane)?.desktops.find(({ household }) => !household);
      return {
        lane,
        name: lane === NONE ? $t('frameleaf_server2_none_choice') : laneName(lane),
        drawn: drawnAs(lane),
        ...answer(id, lane),
        fix:
          verdict.why === 'own-photos-only' && own
            ? () =>
                save(
                  async () => void (await setDesktopHousehold({ id: own.id, desktopHouseholdDto: { enabled: true } })),
                )
            : undefined,
      };
    });
  };
  const followersOf = (id: WorkId) =>
    (Object.keys(FOLLOWERS) as Follower[]).filter(
      (one) =>
        FOLLOWERS[one].follows === id &&
        (followerChoices(one, facts).length > 3 || followerChoice(one, facts) !== SAME),
    );
  const choiceName = (choice: string, leader: string) => {
    const destination = destinations?.find(({ id }) => id === choice);
    return choice === SAME
      ? $t('frameleaf_workruns_choice_same', { values: { name: leader } })
      : destination
        ? destination.kind === MlDestinationKind.Local
          ? $t('frameleaf_computers_this_server')
          : destination.name
        : laneName(choice);
  };

  const whenDown = $derived<MlUnavailableMode>(
    processing?.unavailableMode ??
      (processing?.whenUnavailable === MlWhenUnavailable.Stop ? MlUnavailableMode.Stop : MlUnavailableMode.Wait),
  );
  const suggest = async (value: string) => {
    if (settings?.draft.frameleafCloud?.cloudMl) {
      settings.draft.frameleafCloud.cloudMl.startWith = value as StartWith;
      await settings.saveKeys(['frameleafCloud']);
    }
  };
  let addRequest = $state(0);
  let enrolRequest = $state(0);
  let removing = $state.raw<Computer>();
  const idsOf = (computer: Computer, source: WorkerInventorySource) =>
    computer.entries.filter((entry) => entry.source === source).map(({ id }) => id);
  const placeOf = (feature: WorkFeature) => {
    const id = feature.id === 'spoken' ? 'studio' : WORK.find((one) => FEATURE[one] === feature.id);
    return laneName(id ? laneFor(id) : SERVER_LANE);
  };
  const changed = (next?: { destinations: MlDestinationResponseDto[]; routes: MlWorkloadRouteDto[] }) => {
    if (next) {
      destinations = next.destinations;
      routes = next.routes;
    }
    void load();
  };
</script>

{#snippet helpers(only: string[], enrol = 0)}
  {#if renderData && renderState}
    <RenderWorkersSection
      data={renderData}
      store={renderState}
      part="helpers"
      {only}
      enrolRequest={enrol}
      onChanged={() => void load()}
    />
  {/if}
{/snippet}

{#snippet workBody(id: WorkId)}
  <WorkPanel
    name={workName(id)}
    about={workAbout(id)}
    row={rowOf(id)}
    tasks={tasksOf(id)}
    {parts}
    places={placesFor(id)}
    at={laneFor(id)}
    {everyday}
    busy={busy || saving}
    settingsHref={SETTINGS[id]}
    onPause={() => pause(id)}
    onAction={(action) => {
      const row = rowOf(id);
      if (row) {
        onFeature(row.feature, action);
      }
    }}
    {onTask}
    onMove={(lane) => void move(id, lane)}
  >
    {#if !everyday}
      {#each followersOf(id) as follower (follower)}
        {@const name = $t(`frameleaf_workruns_finer_${follower}` as Translations)}
        <Row label={name} help={$t(`frameleaf_workruns_finer_${follower}_help` as Translations)}>
          <Select
            label={$t('frameleaf_workruns_where', { values: { name } })}
            value={followerChoice(follower, facts)}
            disabled={saving}
            options={followerChoices(follower, facts).map((value) => ({
              value,
              label: choiceName(value, workName(id)),
            }))}
            onChange={(value) =>
              void place(
                placeFollower(follower, value, facts),
                $t('frameleaf_server2_moved', { values: { name, place: choiceName(value, workName(id)) } }),
              )}
          />
        </Row>
      {/each}
    {/if}
  </WorkPanel>
{/snippet}

{#snippet computerBody(computer: Computer)}
  <p>
    <Pill tone={statusOf(computer).tone}>{statusOf(computer).words}</Pill>
    {aboutOf(computer)}
  </p>
  {#if computer.state === 'needs-models'}<p>{$t('frameleaf_computers_state_needs_models_note')}</p>{/if}
  {#if computer.state === 'search-refused'}<p>{$t('frameleaf_computers_state_search_refused_note')}</p>{/if}
  {#if computer.place === 'server'}
    <p>{$t('frameleaf_server2_server_help')}</p>
    <a class="fl2-sv-link" href={commandCenterUrl('processing', 'hardware')}
      >{$t('frameleaf_computers_page_hardware')}</a
    >
  {/if}
  {#if computer.desktops.length > 0}
    <DesktopHousehold desktops={computer.desktops} onChanged={load} />
    {#if !everyday}<DesktopDetails {computer} onChanged={load} />{/if}
  {/if}
  {#if !everyday || computer.desktops.length === 0}
    {@const addresses = idsOf(computer, WorkerInventorySource.MlDestination)}
    {@const studio = idsOf(computer, WorkerInventorySource.RenderWorker)}
    {#if addresses.length > 0 && destinations && (!everyday || computer.place !== 'server')}
      <h3>{$t('frameleaf_computers_details_ai')}</h3>
      {#key inventoryKey}
        <MlDestinationsPanel {destinations} {routes} only={addresses} showRoutes={false} onChanged={changed} />
      {/key}
    {/if}
    {#if studio.length > 0 && (!everyday || computer.place !== 'server')}
      <h3>{$t('frameleaf_computers_details_studio')}</h3>
      {@render helpers(studio)}
    {/if}
  {/if}
  {#if computer.desktops.length > 0}
    <Button variant="danger" onclick={() => (removing = computer)}>
      {$t('frameleaf_computers_remove_named', { values: { name: computerName(computer) } })}
    </Button>
  {/if}
{/snippet}

{#snippet laneBody(lane: LaneKey)}
  {@const computer = computerAt(lane)}
  {#if lane === CLOUD}
    <p>{$t('frameleaf_server2_cloud_help')}</p>
    <a class="fl2-sv-link" href={commandCenterUrl('cloud', cloudOn ? 'cloud-account' : 'cloud-processing')}>
      {$t(cloudOn ? 'frameleaf_computers_cloud_credit' : 'frameleaf_computers_cloud_set_up')}
    </a>
    {#if computer && !everyday}{@render computerBody(computer)}{/if}
    {#if cloudOn && people.length > 0}
      <h3>{$t('frameleaf_server2_cloud_people')}</h3>
      <p>{$t('frameleaf_cloud_choice_people_description')}</p>
      {#each people as person (person.id)}
        <Row label={person.name}>
          <Pill tone={person.home ? 'off' : 'good'}>
            {$t(person.home ? 'frameleaf_server2_cloud_people_home' : 'frameleaf_server2_cloud_people_may')}
          </Pill>
        </Row>
      {/each}
      <a class="fl2-sv-link" href={commandCenterUrl('preferences', 'cloud-processing')}>
        {$t('frameleaf_cloud_choice_change_own')}
      </a>
    {/if}
  {:else if lane === FOLLOW}
    <p>{$t('frameleaf_server2_order_help')}</p>
    {#if computers.some(({ desktops }) => desktops.length > 0)}<p>{$t('frameleaf_server2_order_desktop')}</p>{/if}
    <ol class="order" aria-label={$t('frameleaf_order_title')}>
      {#each processing?.order ?? [] as source, index (source)}
        {@const name = $t(SOURCE_NAME_KEY[source])}
        {@const shift = (step: -1 | 1) => void saveOrder({ order: moveSource(processing!.order, index, step) })}
        <li>
          <strong>{name}</strong>
          <Button
            variant="quiet"
            disabled={saving || index === 0}
            label={$t('frameleaf_order_up', { values: { name } })}
            onclick={() => shift(-1)}
          >
            <Icon icon={mdiArrowUp} size="18" aria-hidden />
          </Button>
          <Button
            variant="quiet"
            disabled={saving || index === processing!.order.length - 1}
            label={$t('frameleaf_order_down', { values: { name } })}
            onclick={() => shift(1)}
          >
            <Icon icon={mdiArrowDown} size="18" aria-hidden />
          </Button>
        </li>
      {/each}
    </ol>
  {:else if lane === ASK}
    <p>{$t('frameleaf_workruns_why_ask')}</p>
    <Row label={$t('frameleaf_server2_suggest')}>
      <Select
        label={$t('frameleaf_workruns_ask_label')}
        value={savedCloud?.startWith ?? StartWith.Local}
        disabled={locked || saving}
        options={[
          { value: StartWith.Local, label: $t('frameleaf_workruns_ask_home') },
          { value: StartWith.Cloud, label: $t('frameleaf_workruns_choice_cloud') },
        ]}
        onChange={(value) => void suggest(value)}
      />
    </Row>
  {:else if isShared(lane)}
    <p>{$t(lane === NONE ? 'frameleaf_server2_none_help' : 'frameleaf_server2_desktops_help')}</p>
  {:else if computer}
    {@render computerBody(computer)}
  {/if}
{/snippet}

{#snippet ruleBody(rule: Rule)}
  {#if rule === 'add'}
    <Row label={$t('frameleaf_computers_add_address')} help={$t('frameleaf_computers_add_address_help')}>
      <Button onclick={() => (addRequest += 1)}>{$t('frameleaf_computers_add_address_button')}</Button>
    </Row>
    <Row label={$t('frameleaf_computers_add_studio')} help={$t('frameleaf_computers_add_studio_help')}>
      <Button onclick={() => (enrolRequest += 1)}>{$t('frameleaf_computers_add_studio_button')}</Button>
    </Row>
    <!-- Nothing of theirs is listed here: they lend their forms. -->
    {#if destinations}
      <MlDestinationsPanel {destinations} {routes} only={[]} {addRequest} showRoutes={false} onChanged={changed} />
    {/if}
    {@render helpers([], enrolRequest)}
  {:else if rule === 'down'}
    <div>
      <Select
        label={$t('frameleaf_workruns_away_title')}
        value={whenDown}
        disabled={locked || saving || !processing}
        options={(['wait', 'fallback', 'stop'] as const).map((value) => ({
          value,
          label: $t(`frameleaf_workruns_away_${value}` as Translations),
        }))}
        onChange={(value) =>
          void saveOrder({
            unavailableMode: value as MlUnavailableMode,
            whenUnavailable: value === MlUnavailableMode.Stop ? MlWhenUnavailable.Stop : MlWhenUnavailable.Wait,
          })}
      />
    </div>
    <p>{$t(`frameleaf_workruns_away_${whenDown}_help` as Translations)}</p>
  {:else if rule === 'checks'}
    <ConnectionChecks />
    {#if inventory && destinations}
      <WorkerInventoryPanel
        {inventory}
        {destinations}
        refreshKey={inventoryKey}
        onInventory={(next) => (inventory = next)}
      />
    {/if}
  {:else if renderData && renderState}
    <RenderWorkersSection data={renderData} store={renderState} part={rule === 'limits' ? 'limits' : 'history'} />
  {/if}
{/snippet}

{#snippet body(what: Open)}
  <div class="fl2-sv-body" class:is-rule={'rule' in what}>
    {#if 'work' in what}
      {@render workBody(what.work)}
    {:else if 'lane' in what}
      {#key what.lane}{@render laneBody(what.lane)}{/key}
    {:else}
      {#key what.rule}{@render ruleBody(what.rule)}{/key}
    {/if}
  </div>
{/snippet}

<div class="fl2-sv">
  {#if failed}
    <InlineError message={$t('frameleaf_workruns_unread')} onRetry={load} />
  {:else if incomplete}
    <InlineError compact message={$t('frameleaf_workruns_unread')} onRetry={load} />
  {/if}
  {#if ai === 'off'}
    <Notice tone="info" title={$t('frameleaf_computers_ai_off_title')}>
      {$t('frameleaf_computers_ai_off_body')}
      {#snippet action()}
        <a class="fl2-sv-link" href={commandCenterUrl('intelligence', 'machine-learning')}>
          {$t('frameleaf_computers_ai_turn_on')}
        </a>
      {/snippet}
    </Notice>
  {/if}

  <div
    class="fl2-sv-columns"
    class:has-list={open && 'rule' in open && ['limits', 'checks', 'history'].includes(open.rule)}
  >
    <div class="fl2-sv-main">
      {#if !everyday}
        <div class="fl2-sv-views">
          <SegmentedControl
            label={$t('frameleaf_server2_show')}
            options={[
              { value: 'home', label: $t('frameleaf_server2_by_computer') },
              { value: 'tasks', label: $t('frameleaf_server2_every_task') },
            ]}
            value={view}
            onChange={(value) => (chosenView = value)}
          />
        </div>
      {/if}
      {#if view === 'tasks'}
        {@render every(placeOf)}
      {:else if destinations}
        <ComputerMap
          {home}
          {away}
          {shared}
          {full}
          open={{
            lane: open && 'lane' in open ? open.lane : undefined,
            work: open && 'work' in open ? open.work : undefined,
          }}
          {answer}
          onLane={(lane) => toggle({ lane })}
          onWork={(work) => toggle({ work: work as WorkId })}
          onMenu={(work, at) => (menu = { work: work as WorkId, at })}
          onMove={(work, lane) => void move(work, lane)}
          onAdd={() => show({ rule: 'add' })}
        />
      {:else if !failed}
        <div role="status" aria-busy="true"><span class="sr-only">{$t('loading')}</span></div>
      {/if}
    </div>

    {#if wide.current || !open}
      <aside class="fl2-sv-panel" aria-label={title || $t('frameleaf_server2_panel')}>
        {#if open}
          <header>
            {#if 'work' in open}
              <Icon icon={ICONS[open.work]} size="28" aria-hidden />
            {:else if 'lane' in open}
              <Machine kind={drawnAs(open.lane)} {full} size={72} />
            {/if}
            <h2>{title}</h2>
            <button type="button" class="fl2-sv-close" aria-label={$t('close')} onclick={() => show(undefined)}>
              <Icon icon={mdiClose} size="20" aria-hidden />
            </button>
          </header>
          {@render body(open)}
        {:else}
          <div class="fl2-sv-rest">
            {#if view === 'home'}<div class="fl2-bw">{@render parts.problems()}</div>{/if}
            {@render kit.paces()}
            {#if !everyday}
              <section aria-labelledby="fl2-sv-rules">
                <h2 id="fl2-sv-rules">{$t('frameleaf_server2_rules')}</h2>
                <div class="fl2-sv-rules">
                  {#each RULES.filter(({ id }) => id !== 'down' || !solo) as rule (rule.id)}
                    <button type="button" onclick={() => show({ rule: rule.id })}>
                      <Icon icon={rule.icon} size="20" aria-hidden />
                      {$t(rule.name)}
                      <Icon icon={mdiChevronRight} size="18" aria-hidden />
                    </button>
                  {/each}
                </div>
              </section>
            {/if}
          </div>
        {/if}
      </aside>
    {/if}
  </div>
</div>

{#if !wide.current && open}
  <Dialog {title} closeLabel={$t('close')} open onRequestClose={() => show(undefined)}>
    <div class="fl2-sv">{@render body(open)}</div>
  </Dialog>
{/if}

{#if menu}
  {@const id = menu.work}
  {@const row = rowOf(id)}
  <Menu label={workName(id)} hideTrigger bind:at={menu.at}>
    <MenuItem onSelect={() => show({ work: id })}>{$t('frameleaf_server2_open_details')}</MenuItem>
    {#if row?.canPause}
      <MenuItem disabled={busy} onSelect={() => pause(id)}>
        {$t(
          row.paused
            ? 'frameleaf_bgwork_resume'
            : row.tonight.length > 0
              ? 'frameleaf_bgwork_start_now'
              : 'frameleaf_bgwork_pause',
        )}
      </MenuItem>
    {/if}
    {#if row?.tasks.some((task) => task.row.definition.run)}
      <MenuItem onSelect={() => onFeature(row.feature, 'run')}>{$t('frameleaf_bgwork_catch_up_missing')}</MenuItem>
    {/if}
    {#each placesFor(id).filter(({ lane, can }) => can && lane !== laneFor(id)) as choice (choice.lane)}
      <MenuItem onSelect={() => void move(id, choice.lane)}>
        {choice.lane === NONE
          ? $t('frameleaf_server2_turn_off')
          : $t('frameleaf_server2_move_to', { values: { name: choice.name } })}
      </MenuItem>
    {/each}
  </Menu>
{/if}

{#if removing}
  <RemoveDesktopHelperDialog
    name={computerName(removing)}
    desktops={removing.desktops}
    onClose={(removed) => {
      removing = undefined;
      if (removed) {
        show(undefined);
      }
    }}
    onRemoved={load}
  />
{/if}

<style>
  .order {
    display: grid;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .order li {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto auto;
    align-items: center;
    min-height: 48px;
  }
  .order li + li {
    border-top: 1px solid var(--fl-border);
  }
  .order strong {
    font-size: var(--fl-font-callout);
    font-weight: 550;
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
</style>
