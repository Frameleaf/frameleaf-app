<script lang="ts">
  /**
   * Settings, People & sharing, Frames (FL-2021), after the approved prototype
   * (`settings-v2/server/frames.jsx`, owner decisions of 2026-12-10). Everyone sees the household's frames
   * and settings; administrators and adults change them, child and guest accounts read them.
   */
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import AddFrameDialog from '$lib/components/frameleaf/frames/AddFrameDialog.svelte';
  import FramesPicker, { type FramesPickerOption } from '$lib/components/frameleaf/frames/FramesPicker.svelte';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Pill from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import Promises from '$lib/components/frameleaf/settings/kit/Promises.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Said from '$lib/components/frameleaf/settings/kit/Said.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Select from '$lib/components/frameleaf/settings/kit/Select.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import Skeleton from '$lib/components/frameleaf/Skeleton.svelte';
  import { formatDate, formatTime } from '$lib/frameleaf/date-format';
  import {
    FRAME_INTERVALS,
    FRAME_LIMIT,
    frameKind,
    framesApi,
    type FrameDevice,
    type FrameKind,
    type FrameSettings,
  } from '$lib/frameleaf/frames-api';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { getAssetMediaUrl, getPeopleThumbnailUrl } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import {
    AssetMediaSize,
    getAllAlbums,
    getPeoplePicker,
    getRemoteAccess,
    type PeoplePickerItemDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiCellphoneScreenshot,
    mdiClose,
    mdiEyeOffOutline,
    mdiImageFrame,
    mdiImageOffOutline,
    mdiLockOutline,
    mdiMonitor,
    mdiPlayBoxOutline,
    mdiPlus,
    mdiReceiptTextOutline,
    mdiTabletDashboard,
    mdiTelevision,
    mdiTelevisionPlay,
    mdiTrashCanOutline,
  } from '@mdi/js';
  import { DateTime } from 'luxon';
  import { onMount } from 'svelte';
  import { locale, t, type Translations } from 'svelte-i18n';

  /** A frame that asked for photos this recently is showing them now; within the hour it is On. */
  const SHOWING_MINUTES = 10;
  const ON_MINUTES = 60;

  const KIND_ICONS: Record<FrameKind, string> = {
    tablet: mdiTabletDashboard,
    browser: mdiMonitor,
    appletv: mdiTelevision,
    androidtv: mdiTelevisionPlay,
    frame: mdiImageFrame,
  };
  const KIND_NAMES: Record<FrameKind, Translations> = {
    tablet: 'frameleaf_frames_kind_tablet',
    browser: 'frameleaf_frames_kind_browser',
    appletv: 'frameleaf_frames_kind_appletv',
    androidtv: 'frameleaf_frames_kind_androidtv',
    frame: 'frameleaf_frames_kind_frame',
  };
  const INTERVAL_NAMES: Record<number, Translations> = {
    15: 'frameleaf_frames_pace_15s',
    30: 'frameleaf_frames_pace_30s',
    60: 'frameleaf_frames_pace_1m',
    300: 'frameleaf_frames_pace_5m',
    900: 'frameleaf_frames_pace_15m',
    3600: 'frameleaf_frames_pace_1h',
    86_400: 'frameleaf_frames_pace_1d',
  };
  type SkipKey = keyof FrameSettings['skips'];
  /** `fixed`: the feed always does this for now, so the switch shows it and can't be turned off. */
  const SKIPS: { key: SkipKey; label: Translations; help?: Translations; fixed?: boolean }[] = [
    {
      key: 'videos',
      label: 'frameleaf_frames_skip_videos',
      help: 'frameleaf_frames_skip_videos_help',
      fixed: true,
    },
    {
      key: 'blurryAndNearCopies',
      label: 'frameleaf_frames_skip_similar',
      help: 'frameleaf_frames_skip_similar_help',
      fixed: true,
    },
    { key: 'archived', label: 'frameleaf_frames_skip_archived' },
    { key: 'sharedWithYou', label: 'frameleaf_frames_skip_partner', help: 'frameleaf_frames_skip_partner_help' },
    { key: 'unnamedPeople', label: 'frameleaf_frames_skip_strangers', help: 'frameleaf_frames_skip_strangers_help' },
  ];

  let loadState = $state<'loading' | 'ready' | 'failed'>('loading');
  let devices = $state<FrameDevice[]>([]);
  let settings = $state<FrameSettings>();
  let albums = $state<FramesPickerOption[]>([]);
  let people = $state<FramesPickerOption[]>([]);
  /** Known only to administrators (remote access status); for anyone else the line is left out. */
  let noPlan = $state(false);
  let said = $state('');
  let saved = $state(false);
  let adding = $state(false);
  let renaming = $state<FrameDevice>();
  let renameOpen = $state(false);
  let draft = $state('');
  let removing = $state<FrameDevice>();
  let removeOpen = $state(false);
  let busy = $state(false);
  let now = $state(Date.now());

  const user = $derived(authManager.user);
  const canManage = $derived(user.isAdmin || (user.accountKind ?? 'standard') === 'standard');
  const minutesAgo = (iso: string | null) => (iso ? (now - new Date(iso).getTime()) / 60_000 : Infinity);
  const showingCount = $derived(devices.filter((device) => minutesAgo(device.lastSeenAt) <= SHOWING_MINUTES).length);
  const atLimit = $derived(devices.length >= FRAME_LIMIT);
  const nothingChosen = $derived(
    !!settings &&
      !settings.sources.highlights &&
      !settings.sources.memories &&
      settings.sources.albumIds.length === 0 &&
      settings.sources.personIds.length === 0,
  );

  /** Everyone: the picker searches the list it is given. */
  const loadPeople = async () => {
    const everyone: PeoplePickerItemDto[] = [];
    for (let page = 1; ; page++) {
      const { people, hasNextPage } = await getPeoplePicker({ page, size: 500, withHidden: false });
      everyone.push(...people);
      if (!hasNextPage) {
        return everyone;
      }
    }
  };

  const loadPickers = async () => {
    const [albumList, peopleList] = await Promise.allSettled([getAllAlbums({}), loadPeople()]);
    if (albumList.status === 'fulfilled') {
      albums = albumList.value.map((album) => ({
        id: album.id,
        name: album.albumName,
        count: album.assetCount,
        image: album.albumThumbnailAssetId
          ? getAssetMediaUrl({ id: album.albumThumbnailAssetId, size: AssetMediaSize.Thumbnail })
          : undefined,
      }));
    }
    if (peopleList.status === 'fulfilled') {
      people = peopleList.value
        .filter((person) => person.name.trim())
        .map((person) => ({
          id: person.id,
          name: person.name,
          count: person.assetCount,
          image: getPeopleThumbnailUrl(person),
        }));
    }
  };

  const loadPlan = async () => {
    if (!user.isAdmin) {
      return;
    }
    try {
      noPlan = !!(await getRemoteAccess()).relayNeedsPlan;
    } catch {
      noPlan = false;
    }
  };

  const load = async () => {
    loadState = 'loading';
    try {
      [devices, confirmed] = await Promise.all([framesApi.getDevices(), framesApi.getSettings()]);
      settings = confirmed;
      loadState = 'ready';
    } catch {
      loadState = 'failed';
    }
  };

  onMount(() => {
    void load();
    void loadPickers();
    void loadPlan();
    const timer = setInterval(() => (now = Date.now()), 60_000);
    return () => clearInterval(timer);
  });

  type Change = (settings: FrameSettings) => FrameSettings;
  /** What the server last said it has; what is on screen is this with the waiting changes on top. */
  let confirmed: FrameSettings | undefined;
  let waiting: Change[] = [];

  /**
   * Every change is saved as it is made, one at a time and in order; "Saved" shows beside the group's
   * heading. One that fails drops out and leaves the ones after it.
   */
  const save = async (change: Change) => {
    if (!confirmed) {
      return;
    }
    const show = () => {
      let shown = confirmed!;
      for (const next of waiting) {
        shown = next(shown);
      }
      settings = shown;
    };
    waiting.push(change);
    show();
    saved = false;
    if (waiting.length > 1) {
      return;
    }
    let failed = false;
    while (waiting.length > 0) {
      try {
        confirmed = await framesApi.updateSettings(waiting[0](confirmed));
      } catch (error) {
        failed = true;
        handleError(error, $t('frameleaf_frames_save_failed'));
      }
      waiting.shift();
      show();
    }
    saved = !failed;
  };
  const setSources = (patch: Partial<FrameSettings['sources']>) =>
    void save((current) => ({ ...current, sources: { ...current.sources, ...patch } }));
  /** The albums or people to have, kept as what that adds and takes away, so a failed change doesn't ride along. */
  const setChosen = (key: 'albumIds' | 'personIds', next: string[]) => {
    const now = settings?.sources[key] ?? [];
    const added = next.filter((id) => !now.includes(id));
    const dropped = new Set(now.filter((id) => !next.includes(id)));
    void save((current) => ({
      ...current,
      sources: {
        ...current.sources,
        [key]: [...current.sources[key].filter((id) => !dropped.has(id) && !added.includes(id)), ...added],
      },
    }));
  };
  const setSkip = (key: SkipKey, value: boolean) =>
    void save((current) => ({ ...current, skips: { ...current.skips, [key]: value } }));
  const setLook = (patch: Partial<FrameSettings['look']>) =>
    void save((current) => ({ ...current, look: { ...current.look, ...patch } }));
  const setNight = (patch: Partial<FrameSettings['look']['night']>) =>
    void save((current) => ({
      ...current,
      look: { ...current.look, night: { ...current.look.night, ...patch } },
    }));

  /** "11 pm" from "23:00", in the app's language. */
  const plainTime = (time: string) => {
    const [hours, minutes] = time.split(':').map(Number);
    return formatTime(
      new Date(2000, 0, 1, hours, minutes),
      { hour: 'numeric', ...(minutes > 0 && { minute: '2-digit' }) },
      $locale ?? 'en',
    );
  };

  const statusOf = (device: FrameDevice) => {
    const minutes = minutesAgo(device.lastSeenAt);
    const on = minutes <= ON_MINUTES;
    const seen =
      minutes <= SHOWING_MINUTES
        ? $t('frameleaf_frames_status_showing')
        : device.lastSeenAt
          ? $t('frameleaf_frames_status_seen', {
              values: {
                when:
                  DateTime.fromISO(device.lastSeenAt)
                    .setLocale($locale ?? 'en')
                    .toRelative() ?? '',
              },
            })
          : $t('frameleaf_frames_status_never');
    return { on, seen };
  };

  const pairedOn = (device: FrameDevice) =>
    device.pairedAt
      ? $t('frameleaf_frames_paired_on', {
          values: { date: formatDate(new Date(device.pairedAt), { month: 'short', day: 'numeric' }, $locale ?? 'en') },
        })
      : '';

  const startFrame = () => void goto('/frame');

  const openRename = (device: FrameDevice) => {
    renaming = device;
    draft = device.name;
    renameOpen = true;
  };
  const rename = async () => {
    const target = renaming;
    const name = draft.trim();
    if (!target || !name) {
      return;
    }
    busy = true;
    try {
      const updated = await framesApi.rename(target.id, name);
      devices = devices.map((device) => (device.id === target.id ? updated : device));
      said = $t('frameleaf_frames_renamed', { values: { name } });
      renameOpen = false;
    } catch (error) {
      handleError(error, $t('frameleaf_frames_save_failed'));
    } finally {
      busy = false;
    }
  };

  const openRemove = (device: FrameDevice) => {
    removing = device;
    removeOpen = true;
  };
  const remove = async () => {
    const target = removing;
    if (!target) {
      return;
    }
    busy = true;
    try {
      await framesApi.remove(target.id);
      devices = devices.filter((device) => device.id !== target.id);
      said = $t('frameleaf_frames_removed', { values: { name: target.name } });
      removeOpen = false;
    } catch (error) {
      handleError(error, $t('frameleaf_frames_remove_failed'));
    } finally {
      busy = false;
    }
  };

  const chosenOf = (options: FramesPickerOption[], ids: string[]) =>
    ids.map((id) => options.find((option) => option.id === id) ?? { id, name: '…', count: 0 });
</script>

{#snippet addButton(variant: 'primary' | 'default')}
  <Button {variant} disabled={atLimit} onclick={() => (adding = true)}>
    <Icon icon={mdiPlus} size="18" aria-hidden />
    {$t('frameleaf_frames_add')}
  </Button>
{/snippet}

{#snippet chips(options: FramesPickerOption[], ids: string[], none: string, round: boolean, drop: (id: string) => void)}
  {#if ids.length === 0}
    <span class="none-chosen">{none}</span>
  {:else}
    <ul class="chips">
      {#each chosenOf(options, ids) as option (option.id)}
        <li>
          {#if option.image}<img class:round src={option.image} alt="" />{/if}
          {option.name}
          {#if canManage}
            <button
              type="button"
              aria-label={$t('frameleaf_frames_remove_chip', { values: { name: option.name } })}
              onclick={() => drop(option.id)}
            >
              <Icon icon={mdiClose} size="14" aria-hidden />
            </button>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
{/snippet}

<KitPage>
  <Said message={said} onDismiss={() => (said = '')} />

  {#if loadState === 'loading'}
    <div class="loading" aria-busy="true" aria-label={$t('frameleaf_frames_loading')}>
      <Skeleton variant="block" height="112px" />
      <Skeleton variant="block" height="72px" />
      <Skeleton variant="block" height="72px" />
      <Skeleton variant="block" height="72px" />
    </div>
  {:else if loadState === 'failed' || !settings}
    <Notice tone="warn" title={$t('frameleaf_frames_load_error')}>
      {#snippet action()}
        <Button variant="primary" onclick={() => void load()}>{$t('frameleaf_frames_retry')}</Button>
      {/snippet}
    </Notice>
  {:else}
    <Hero
      tone={devices.length > 0 ? 'good' : 'quiet'}
      icon={mdiImageFrame}
      label={$t('frameleaf_frames_title')}
      title={devices.length > 0
        ? showingCount > 0
          ? $t('frameleaf_frames_hero_on_showing', { values: { count: devices.length, showing: showingCount } })
          : $t('frameleaf_frames_hero_on', { values: { count: devices.length } })
        : $t('frameleaf_frames_hero_empty_title')}
      body={devices.length > 0 ? $t('frameleaf_frames_hero_body') : $t('frameleaf_frames_hero_empty_body')}
    >
      {#snippet actions()}
        <Button onclick={startFrame}>
          <Icon icon={mdiPlayBoxOutline} size="18" aria-hidden />
          {$t('frameleaf_frames_start')}
        </Button>
        {#if canManage}
          {@render addButton('primary')}
        {/if}
      {/snippet}
    </Hero>

    <Section
      title={$t('frameleaf_frames_list_title')}
      description={devices.length > 0 ? $t('frameleaf_frames_list_help') : undefined}
    >
      {#if devices.length > 0}
        <ul class="rows">
          {#each devices as device (device.id)}
            {@const kind = frameKind(device.kind)}
            {@const status = statusOf(device)}
            <li class="row">
              <span class="kind-icon"><Icon icon={KIND_ICONS[kind]} size="22" aria-hidden /></span>
              <div class="name">
                <strong>{device.name}</strong>
                <span>{$t(KIND_NAMES[kind])}</span>
              </div>
              <div class="status">
                <Pill tone={status.on ? 'good' : 'off'}>
                  {status.on ? $t('frameleaf_frames_status_on') : $t('frameleaf_frames_status_idle')}
                </Pill>
                <small>{status.seen}</small>
              </div>
              <div class="by">
                {pairedOn(device)}
                <small>{$t('frameleaf_frames_paired_by', { values: { name: device.pairedBy.name } })}</small>
              </div>
              {#if canManage}
                <div class="actions">
                  <Button
                    label={$t('frameleaf_frames_rename_aria', { values: { name: device.name } })}
                    onclick={() => openRename(device)}
                  >
                    {$t('frameleaf_frames_rename')}
                  </Button>
                  <Button
                    label={$t('frameleaf_frames_remove_aria', { values: { name: device.name } })}
                    onclick={() => openRemove(device)}
                  >
                    {$t('frameleaf_frames_remove')}
                  </Button>
                </div>
              {:else}
                <span></span>
              {/if}
            </li>
          {/each}
        </ul>
      {:else}
        <div class="none">
          <span class="kind-icon quiet"><Icon icon={mdiImageFrame} size="22" aria-hidden /></span>
          <div>
            <strong>{$t('frameleaf_frames_empty_list_title')}</strong>
            <p>{$t('frameleaf_frames_empty_list_body')}</p>
          </div>
          {#if canManage}
            {@render addButton('primary')}
          {/if}
        </div>
      {/if}
      <p class="hint">
        {#if !canManage}
          {$t('frameleaf_frames_child_note')}
        {:else if atLimit}
          {$t('frameleaf_frames_limit', { values: { count: FRAME_LIMIT } })}
        {:else}
          {$t('frameleaf_frames_who_can')}
        {/if}
      </p>
    </Section>

    <Section title={$t('frameleaf_frames_sources_title')} description={$t('frameleaf_frames_sources_help')}>
      {#snippet action()}
        {#if saved}<span class="saved" role="status">{$t('frameleaf_frames_saved')}</span>{/if}
      {/snippet}
      {#if nothingChosen}
        <Notice tone="warn" icon={mdiImageOffOutline}>{$t('frameleaf_frames_no_sources')}</Notice>
      {/if}
      <Row label={$t('frameleaf_frames_highlights')} help={$t('frameleaf_frames_highlights_help')}>
        <Switch
          label={$t('frameleaf_frames_highlights')}
          checked={settings.sources.highlights}
          held={!canManage}
          onChange={(highlights) => setSources({ highlights })}
        />
      </Row>
      <Row label={$t('frameleaf_frames_memories')} help={$t('frameleaf_frames_memories_help')}>
        <Switch
          label={$t('frameleaf_frames_memories')}
          checked={settings.sources.memories}
          held={!canManage}
          onChange={(memories) => setSources({ memories })}
        />
      </Row>
      <div class="source">
        <div>
          <strong>{$t('frameleaf_frames_albums')}</strong>
          <p>{$t('frameleaf_frames_albums_help')}</p>
        </div>
        <div class="source-pick">
          {@render chips(albums, settings.sources.albumIds, $t('frameleaf_frames_no_albums'), false, (id) =>
            setChosen(
              'albumIds',
              settings!.sources.albumIds.filter((item) => item !== id),
            ),
          )}
          {#if canManage}
            <FramesPicker
              label={$t('frameleaf_frames_add_album')}
              searchLabel={$t('frameleaf_frames_search_albums')}
              options={albums}
              chosen={settings.sources.albumIds}
              onChange={(albumIds) => setChosen('albumIds', albumIds)}
            />
          {/if}
        </div>
      </div>
      <div class="source">
        <div>
          <strong>{$t('frameleaf_frames_people')}</strong>
          <p>{$t('frameleaf_frames_people_help')}</p>
        </div>
        <div class="source-pick">
          {@render chips(people, settings.sources.personIds, $t('frameleaf_frames_no_people'), true, (id) =>
            setChosen(
              'personIds',
              settings!.sources.personIds.filter((item) => item !== id),
            ),
          )}
          {#if canManage}
            <FramesPicker
              round
              label={$t('frameleaf_frames_add_person')}
              searchLabel={$t('frameleaf_frames_search_people')}
              options={people}
              chosen={settings.sources.personIds}
              onChange={(personIds) => setChosen('personIds', personIds)}
            />
          {/if}
        </div>
      </div>
    </Section>

    <Section title={$t('frameleaf_frames_never_title')} description={$t('frameleaf_frames_never_help')}>
      <Promises
        rows={[
          {
            icon: mdiLockOutline,
            text: $t('frameleaf_frames_never_locked'),
            detail: $t('frameleaf_frames_never_locked_detail'),
          },
          {
            icon: mdiEyeOffOutline,
            text: $t('frameleaf_frames_never_hidden'),
            detail: $t('frameleaf_frames_never_hidden_detail'),
          },
          { icon: mdiCellphoneScreenshot, text: $t('frameleaf_frames_never_screenshots') },
          {
            icon: mdiReceiptTextOutline,
            text: $t('frameleaf_frames_never_receipts'),
            detail: $t('frameleaf_frames_never_receipts_detail'),
          },
          { icon: mdiTrashCanOutline, text: $t('frameleaf_frames_never_trash') },
        ]}
      />
      <h3 class="subhead">{$t('frameleaf_frames_optional_title')}</h3>
      <p class="subhelp">{$t('frameleaf_frames_optional_help')}</p>
      {#each SKIPS as skip (skip.key)}
        <Row label={$t(skip.label)} help={skip.help ? $t(skip.help) : undefined}>
          <Switch
            label={$t(skip.label)}
            checked={skip.fixed || settings.skips[skip.key]}
            held={!canManage || skip.fixed}
            onChange={(value) => setSkip(skip.key, value)}
          />
        </Row>
      {/each}
    </Section>

    <Section title={$t('frameleaf_frames_look_title')}>
      <Row label={$t('frameleaf_frames_pace')} help={$t('frameleaf_frames_pace_help')}>
        <Select
          label={$t('frameleaf_frames_pace')}
          value={String(settings.look.intervalSeconds)}
          disabled={!canManage}
          options={FRAME_INTERVALS.map((seconds) => ({ value: String(seconds), label: $t(INTERVAL_NAMES[seconds]) }))}
          onChange={(value) => setLook({ intervalSeconds: Number(value) })}
        />
      </Row>
      <Row label={$t('frameleaf_frames_clock')} help={$t('frameleaf_frames_clock_help')}>
        <SegmentedControl
          label={$t('frameleaf_frames_clock')}
          value={settings.look.clock}
          disabled={!canManage}
          options={[
            { value: 'off', label: $t('frameleaf_frames_clock_off') },
            { value: 'time', label: $t('frameleaf_frames_clock_time') },
            { value: 'timeAndDate', label: $t('frameleaf_frames_clock_date') },
          ]}
          onChange={(clock) => setLook({ clock: clock as FrameSettings['look']['clock'] })}
        />
      </Row>
      <Row label={$t('frameleaf_frames_captions')} help={$t('frameleaf_frames_captions_help')}>
        <Switch
          label={$t('frameleaf_frames_captions')}
          checked={settings.look.captions}
          held={!canManage}
          onChange={(captions) => setLook({ captions })}
        />
      </Row>
      <Row label={$t('frameleaf_frames_two_up')} help={$t('frameleaf_frames_two_up_help')}>
        <Switch
          label={$t('frameleaf_frames_two_up')}
          checked={settings.look.twoUp}
          held={!canManage}
          onChange={(twoUp) => setLook({ twoUp })}
        />
      </Row>
      <Row
        label={$t('frameleaf_frames_night')}
        help={settings.look.night.enabled
          ? $t('frameleaf_frames_night_help', {
              values: { from: plainTime(settings.look.night.from), until: plainTime(settings.look.night.until) },
            })
          : $t('frameleaf_frames_night_off_help')}
      >
        <Switch
          label={$t('frameleaf_frames_night')}
          checked={settings.look.night.enabled}
          held={!canManage}
          onChange={(enabled) => setNight({ enabled })}
        />
      </Row>
      {#if settings.look.night.enabled}
        <Row label={$t('frameleaf_frames_night_hours')} help={$t('frameleaf_frames_night_hours_help')}>
          <div class="hours">
            <label>
              <span>{$t('frameleaf_frames_night_from')}</span>
              <input
                type="time"
                aria-label={$t('frameleaf_frames_night_from_aria')}
                value={settings.look.night.from}
                disabled={!canManage}
                onchange={(event) => event.currentTarget.value && setNight({ from: event.currentTarget.value })}
              />
            </label>
            <label>
              <span>{$t('frameleaf_frames_night_until')}</span>
              <input
                type="time"
                aria-label={$t('frameleaf_frames_night_until_aria')}
                value={settings.look.night.until}
                disabled={!canManage}
                onchange={(event) => event.currentTarget.value && setNight({ until: event.currentTarget.value })}
              />
            </label>
          </div>
        </Row>
        <Row label={$t('frameleaf_frames_night_style')} help={$t('frameleaf_frames_night_style_help')}>
          <SegmentedControl
            label={$t('frameleaf_frames_night_style')}
            value={settings.look.night.mode}
            disabled={!canManage}
            options={[
              { value: 'off', label: $t('frameleaf_frames_night_screen_off') },
              { value: 'dim', label: $t('frameleaf_frames_night_dimmed') },
            ]}
            onChange={(mode) => setNight({ mode: mode as FrameSettings['look']['night']['mode'] })}
          />
        </Row>
      {/if}
      <Row label={$t('frameleaf_frames_depth')} help={$t('frameleaf_frames_depth_help')}>
        <Switch
          label={$t('frameleaf_frames_depth')}
          checked={settings.look.depthMotion}
          held={!canManage}
          onChange={(depthMotion) => setLook({ depthMotion })}
        />
      </Row>
    </Section>
  {/if}
</KitPage>

{#if adding}
  <AddFrameDialog
    homeOnly={noPlan}
    onPaired={(device) => (devices = [...devices.filter(({ id }) => id !== device.id), device])}
    onClosed={() => (adding = false)}
  />
{/if}

{#if renaming}
  <Dialog
    bind:open={renameOpen}
    title={$t('frameleaf_frames_rename_title')}
    closeLabel={$t('close')}
    onClosed={() => (renaming = undefined)}
  >
    <form
      id="frames-rename"
      onsubmit={(event) => {
        event.preventDefault();
        void rename();
      }}
    >
      <label class="field">
        <span>{$t('frameleaf_frames_name')}</span>
        <input bind:value={draft} maxlength={40} data-initial-focus />
      </label>
    </form>
    {#snippet actions()}
      <Button onclick={() => (renameOpen = false)}>{$t('cancel')}</Button>
      <Button variant="primary" type="submit" form="frames-rename" disabled={busy || !draft.trim()}>
        {$t('save')}
      </Button>
    {/snippet}
  </Dialog>
{/if}

{#if removing}
  <Dialog
    bind:open={removeOpen}
    title={$t('frameleaf_frames_remove_title', { values: { name: removing.name } })}
    closeLabel={$t('close')}
    onClosed={() => (removing = undefined)}
  >
    <p class="remove-body">{$t('frameleaf_frames_remove_body')}</p>
    {#snippet actions()}
      <Button initialFocus onclick={() => (removeOpen = false)}>{$t('cancel')}</Button>
      <Button variant="danger" disabled={busy} onclick={() => void remove()}>
        {$t('frameleaf_frames_remove_action')}
      </Button>
    {/snippet}
  </Dialog>
{/if}

<style>
  .loading {
    display: grid;
    gap: var(--fl-space-4);
  }
  .rows {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .row {
    display: grid;
    grid-template-columns: auto minmax(0, 1.4fr) minmax(0, 1.2fr) minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--fl-space-4);
    padding: var(--fl-space-4) 0;
    border-top: 1px solid var(--fl-border);
  }
  .kind-icon {
    display: grid;
    place-items: center;
    width: 40px;
    height: 40px;
    color: var(--fl-accent);
    background: var(--fl-accent-soft);
    border-radius: var(--fl-radius-sm);
  }
  .kind-icon.quiet {
    color: var(--fl-muted);
    background: var(--fl-raised);
  }
  .name,
  .status,
  .by {
    display: grid;
    gap: var(--fl-space-1);
    min-width: 0;
  }
  .name strong {
    font-weight: 600;
  }
  .name span,
  .status small,
  .by small,
  .by {
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }
  .actions {
    display: flex;
    gap: var(--fl-space-2);
  }
  .none {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--fl-space-4);
    padding: var(--fl-space-4) 0;
    border-top: 1px solid var(--fl-border);
  }
  .none p,
  .hint,
  .subhelp,
  .source p,
  .none-chosen,
  .remove-body {
    margin: var(--fl-space-1) 0 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  .hint {
    margin: 0;
    padding: var(--fl-space-3) 0 var(--fl-space-5);
  }
  .saved {
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }
  .source {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-4);
    padding: var(--fl-space-4) 0;
    border-top: 1px solid var(--fl-border);
  }
  .source:last-child {
    padding-bottom: var(--fl-space-5);
  }
  .source strong {
    font-weight: 600;
  }
  .source-pick {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: var(--fl-space-2);
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .chips li {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    padding: var(--fl-space-1) var(--fl-space-2);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .chips img {
    width: 28px;
    height: 28px;
    object-fit: cover;
    border-radius: var(--fl-radius-xs);
  }
  .chips img.round {
    border-radius: var(--fl-radius-sm);
  }
  .chips button {
    display: grid;
    place-items: center;
    padding: var(--fl-space-1);
    color: var(--fl-muted);
    background: transparent;
    border: 0;
    border-radius: var(--fl-radius-xs);
    cursor: pointer;
  }
  .subhead {
    margin: 0;
    padding-top: var(--fl-space-5);
    font-size: 15px;
    font-weight: 600;
    border-top: 1px solid var(--fl-border);
  }
  .subhelp {
    margin-bottom: var(--fl-space-3);
  }
  .hours {
    display: flex;
    gap: var(--fl-space-3);
  }
  .hours label,
  .field {
    display: grid;
    gap: var(--fl-space-1);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }
  .hours input,
  .field input {
    height: var(--fl-control-height);
    padding: 0 var(--fl-space-3);
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  @container kit (max-width: 720px) {
    .row {
      grid-template-columns: auto minmax(0, 1fr);
    }
    .status,
    .by,
    .actions {
      grid-column: 2;
    }
    .none {
      grid-template-columns: auto minmax(0, 1fr);
    }
    .none > :global(button) {
      grid-column: 2;
      justify-self: start;
    }
    .source-pick {
      position: relative;
      justify-content: flex-start;
      width: 100%;
    }
  }
</style>
