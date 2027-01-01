<script lang="ts">
  /**
   * Overview in 2.0's Advanced view (FL-2540, prototype `ServerHome.jsx`): photos arrive on the left, live on the
   * server in the middle and are copied to the right. It holds every check of "What was checked", each with its
   * words and its link, and reads the iCloud, folder and backup answers itself once the page is up.
   */
  import { BACKUP_PLACE_COPY } from '$lib/components/frameleaf/backup/backup-places';
  import Machine, { type MachineKind } from '$lib/components/frameleaf/computers/Machine.svelte';
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import Pill, { type KitTone } from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import {
    driveParts,
    foldersArrival,
    icloudArrival,
    UNREAD,
    type Arrival,
  } from '$lib/components/frameleaf/settings/overview/home-picture';
  import { t } from '$lib/frameleaf/american';
  import {
    backupWhen,
    buddyPlaceState,
    cloudPlaceState,
    lastSnapshotFailure,
    localPlaceState,
    type BackupPlaceId,
    type BackupPlaceState,
    type Words,
  } from '$lib/frameleaf/backup-overview';
  import { behindAfterMs, cronToSchedule } from '$lib/frameleaf/backup-schedule';
  import { backupPageUrl, commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { getSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { cloudManager } from '$lib/managers/cloud-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import {
    getAllLibraries,
    getBackupSchedule,
    getBuddyBackupStatus,
    getQueueJobs,
    listDatabaseBackups,
    listICloudConnections,
    QueueJobStatus,
    QueueName,
    type CloudBackupStatusResponseDto,
    type ServerStorageResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { DateTime } from 'luxon';
  import { untrack } from 'svelte';

  type Check = {
    id: string;
    icon: string;
    name: string;
    detail: string;
    tone: KitTone;
    status: string;
    note?: string;
    href: string;
    action?: string;
  };
  type Place = {
    id: string;
    kind: MachineKind;
    name: string;
    tone: KitTone;
    status: string;
    note?: string;
    href: string;
  };

  let {
    checks,
    storage,
    cloudBackup,
    facts,
    known,
    items,
    room,
    turn,
  }: {
    checks: Check[];
    storage: ServerStorageResponseDto | null;
    /** Null when it could not be read. */
    cloudBackup: CloudBackupStatusResponseDto | null;
    facts: { label: string; value: string; detail?: string }[];
    /** What the library report has measured so far. */
    known: { photos?: number; previews?: number | null };
    items: string;
    room: string;
    /** Moves on with every "Check again", which reads these answers again too. */
    turn: number;
  } = $props();

  const of = $derived(Object.fromEntries(checks.map((check) => [check.id, check])));

  type Read = Awaited<ReturnType<typeof read>>;
  const settled = <T,>(result: PromiseSettledResult<T>) => (result.status === 'fulfilled' ? result.value : null);
  const read = async () => {
    const [icloud, libraries, buddy, snapshots, schedule, failed] = await Promise.allSettled([
      listICloudConnections(),
      getAllLibraries({}),
      getBuddyBackupStatus(),
      listDatabaseBackups(),
      getBackupSchedule(),
      getQueueJobs({ name: QueueName.BackupDatabase, status: [QueueJobStatus.Failed] }),
    ]);
    return {
      icloud: settled(icloud),
      libraries: settled(libraries),
      buddy: settled(buddy),
      snapshots: settled(snapshots)?.backups ?? null,
      schedule: settled(schedule),
      failed: settled(failed),
      now: new Date(),
    };
  };
  let answers = $state.raw<Read | null>(null);
  $effect(() => {
    const mine = turn;
    void read().then((value) => {
      // an older reading that answers late never replaces a newer one
      if (mine === untrack(() => turn)) {
        answers = value;
      }
    });
  });

  const words = ({ key, values }: Words) => $t(key, { values });
  const checked = (at?: string) =>
    at
      ? $t('frameleaf_libraries_checked', {
          values: { ago: DateTime.fromISO(at, { locale: $locale }).toRelative() ?? '' },
        })
      : undefined;
  const waiting = $derived({ tone: 'off' as const, status: $t('loading') });
  const arrival = ({ tone, status, at, name }: Arrival) => ({ tone, status: words(status), note: name ?? checked(at) });

  const arrivals = $derived<Place[]>([
    { ...of.phones, kind: 'phone', name: $headingName(of.phones.name) },
    {
      id: 'icloud',
      kind: 'cloud',
      name: $t('frameleaf_overview_home_icloud'),
      href: commandCenterUrl('utilities', 'icloud'),
      ...(answers ? arrival(icloudArrival(answers.icloud)) : waiting),
    },
    {
      id: 'folders',
      kind: 'folder',
      name: $headingName($t('frameleaf_overnight_where_folders')),
      href: commandCenterUrl('libraries'),
      ...(answers ? arrival(foldersArrival(answers.libraries)) : waiting),
    },
  ]);

  const settings = getSystemConfigDraft();
  const KINDS: Record<BackupPlaceId, MachineKind> = { cloud: 'cloud', buddy: 'house', local: 'crate' };
  const copies = $derived.by((): Place[] => {
    const place = (id: BackupPlaceId, state: BackupPlaceState | null): Place | undefined => {
      const base = { id, kind: KINDS[id], name: $headingName($t(BACKUP_PLACE_COPY[id].name)), href: backupPageUrl(id) };
      if (!state) {
        return { ...base, ...arrival(UNREAD) };
      }
      const when =
        state.lastAt && answers ? words(backupWhen(state.lastAt, { locale: $locale, now: answers.now })) : '';
      const where = id === 'local' ? $t('frameleaf_backup_place_local_where') : '';
      return state.on
        ? { ...base, tone: state.tone, status: words(state.status), note: [when, where].filter(Boolean).join(' · ') }
        : undefined;
    };
    if (!answers) {
      return [{ id: 'backup', kind: 'cloud', name: $headingName(of.backup.name), href: of.backup.href, ...waiting }];
    }
    const { now, buddy, snapshots, schedule, failed } = answers;
    const plan = schedule ? cronToSchedule(schedule.cronExpression) : undefined;
    const behind = plan ? behindAfterMs(plan) : undefined;
    const away = [
      place('cloud', cloudBackup && cloudPlaceState(cloudBackup, now, behind)),
      place('buddy', buddy && buddyPlaceState(buddy, { linked: cloudManager.status?.state === 'linked' }, now, behind)),
    ].filter((found) => !!found);
    const local = place(
      'local',
      snapshots &&
        localPlaceState(
          snapshots,
          settings?.baseline?.backup?.database.enabled ?? true,
          now,
          behind,
          lastSnapshotFailure(failed)?.at ?? null,
        ),
    );
    return [
      ...(away.length > 0
        ? away
        : [
            {
              ...of.backup,
              kind: 'add' as const,
              name: $t('frameleaf_overview_home_no_copy'),
              note: $t('frameleaf_overview_home_no_copy_note'),
            },
          ]),
      ...(local ? [local] : []),
    ];
  });

  const parts = $derived(
    storage ? driveParts({ used: storage.diskUseRaw, free: storage.diskAvailableRaw }, known) : [],
  );
  /** The list under the bar is in the bar's own order. */
  const PART_IDS = ['photos', 'previews', 'other', 'free'];
  const lamp = $derived(of.storage.tone === 'good' ? of.server.tone : of.storage.tone);
</script>

{#snippet places(list: Place[])}
  <ul>
    {#each list as place (place.id)}
      <li data-tone={place.tone}>
        <a class="place" href={place.href}>
          <Machine kind={place.kind} state={place.tone} size={72} />
          <span>
            <strong>{place.name}</strong>
            <Pill tone={place.tone}>{place.status}</Pill>
            {#if place.note}<small>{place.note}</small>{/if}
          </span>
        </a>
      </li>
    {/each}
  </ul>
{/snippet}

{#snippet fact(id: string, icon = false)}
  {@const check = of[id]}
  {@const words = [id === 'server' ? check?.detail : '', check?.note ?? (id === 'server' ? '' : check?.detail)]}
  {#if check}
    <li>
      <a class="fact" class:with-icon={icon} href={check.href}>
        {#if icon}<Icon icon={check.icon} size="1.5rem" aria-hidden />{/if}
        <strong>{$headingName(check.name)}</strong>
        <Pill tone={check.tone}>{check.status}</Pill>
        {#each words.filter(Boolean) as line (line)}<small>{line}</small>{/each}
        {#if check.action}<small class="does">{check.action}</small>{/if}
      </a>
    </li>
  {/if}
{/snippet}

<div class="home">
  <div class="picture">
    <section class="in">
      <h2>{$t('frameleaf_overview_home_arrive')}</h2>
      {@render places(arrivals)}
    </section>

    <section class="server">
      <h2>{$t('frameleaf_overview_home_server')}</h2>
      <div class="box">
        <Machine
          kind="nas"
          size={208}
          state={lamp}
          full={storage && storage.diskSizeRaw > 0 ? storage.diskUseRaw / storage.diskSizeRaw : 0}
        />
        {#if items}
          <p class="holds"><strong>{items}</strong> {$t('frameleaf_overview_items_label')}</p>
        {/if}
        <ul class="facts">{@render fact('files')}{@render fact('server')}</ul>
      </div>
      <div class="drive" data-tone={of.storage.tone}>
        <p>
          <strong>{of.storage.status}</strong>{#if of.storage.note}<span>{of.storage.note}</span>{/if}
        </p>
        {#if storage}
          {#if room}<p>{room}</p>{/if}
          <div
            class="bar"
            role="img"
            aria-label="{$t('frameleaf_overview_storage_meter')}: {Math.round(storage.diskUsagePercentage)}%"
          >
            {#each parts as part (part.id)}<i data-part={part.id} style:flex-grow={part.bytes}></i>{/each}
          </div>
          <dl>
            {#each facts as { label, value, detail }, index (label)}
              <div>
                <dt data-part={PART_IDS[index]}>{label}</dt>
                <dd>{value}</dd>
                {#if detail}<dd class="detail">{detail}</dd>{/if}
              </div>
            {/each}
          </dl>
          <p class="hint">{$t('frameleaf_overview_storage_hint')}</p>
        {/if}
        <a class="fl-control manage" href={of.storage.href}>{$t('frameleaf_overview_manage_storage')}</a>
      </div>
    </section>

    <section class="out">
      <h2>{$t('frameleaf_overview_home_copies')}</h2>
      {@render places(copies)}
      <ul class="beside">{@render fact('backup')}{@render fact('cloud')}</ul>
    </section>
  </div>

  <ul class="rest" aria-label={$t('frameleaf_overview_home_doing')}>
    {@render fact('ai', true)}{@render fact('work', true)}{@render fact('night', true)}{@render fact('studio', true)}
  </ul>
</div>

<style>
  .home {
    --reach: 60px;
    display: grid;
    gap: var(--fl-space-8);
  }
  .picture {
    display: grid;
    grid-template-columns: minmax(200px, 300px) minmax(0, 1fr) minmax(200px, 300px);
    align-items: start;
    column-gap: calc(var(--reach) * 2);
  }
  section {
    min-width: 0;
  }
  h2 {
    margin: 0 0 var(--fl-space-3);
    color: var(--fl-muted);
    font-size: 15px;
    font-weight: 600;
  }
  ul,
  dl {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  p {
    margin: 0;
  }
  small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
    overflow-wrap: anywhere;
  }
  .does {
    color: var(--fl-accent);
    font-weight: 550;
  }
  .place,
  .fact {
    color: var(--fl-text);
    text-decoration: none;
    border-radius: var(--fl-radius-card);
  }
  .place:hover,
  .fact:hover {
    background: var(--fl-panel);
  }
  .place:focus-visible,
  .fact:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .place {
    display: grid;
    grid-template-columns: 72px minmax(0, 1fr);
    align-items: center;
    gap: var(--fl-space-4);
    min-height: 96px;
    padding: var(--fl-space-2) var(--fl-space-3);
  }
  .place > span {
    display: grid;
    justify-items: start;
    gap: var(--fl-space-half);
    min-width: 0;
  }
  .place strong {
    font-size: var(--fl-font-body, 16px);
    font-weight: 600;
  }
  /* The lines: out of each place to a shared one, and from that into the server. */
  .picture li {
    --wire: var(--fl-accent);
    position: relative;
  }
  .picture li[data-tone='off'] {
    --wire: var(--fl-border-strong);
  }
  .picture li[data-tone='warn'] {
    --wire: var(--fl-warning);
  }
  .picture li[data-tone='bad'] {
    --wire: var(--fl-danger);
  }
  li[data-tone]::before,
  li[data-tone]::after,
  .box::before,
  .box::after {
    content: '';
    position: absolute;
    pointer-events: none;
  }
  li[data-tone]::after {
    top: calc(50% - 1px);
    width: var(--reach);
    border-top: 2px solid var(--wire);
  }
  li[data-tone='off']::after,
  li[data-tone='bad']::after {
    border-top-style: dashed;
  }
  li[data-tone]::before {
    top: 0;
    bottom: 0;
    width: 2px;
    background: var(--fl-border-strong);
  }
  li[data-tone]:first-child::before {
    top: 50%;
  }
  li[data-tone]:last-child::before {
    bottom: 50%;
  }
  li[data-tone]:only-child::before {
    display: none;
  }
  .in li::after {
    inset-inline-start: 100%;
  }
  .in li::before {
    inset-inline-start: calc(100% + var(--reach));
  }
  .out li::after {
    inset-inline-end: 100%;
  }
  .out li::before {
    inset-inline-end: calc(100% + var(--reach));
  }
  .box {
    position: relative;
    display: grid;
    justify-items: center;
    gap: var(--fl-space-1);
  }
  .box::before,
  .box::after {
    top: 78px;
    width: calc(50% - 76px + var(--reach));
    height: 2px;
    background: var(--fl-border-strong);
  }
  .box::before {
    inset-inline-end: calc(50% + 76px);
  }
  .box::after {
    inset-inline-start: calc(50% + 76px);
  }
  .holds {
    color: var(--fl-muted);
  }
  .holds strong {
    color: var(--fl-text);
    font-size: 24px;
    font-weight: 650;
    letter-spacing: -0.02em;
  }
  .facts {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: var(--fl-space-1) var(--fl-space-2);
  }
  .fact {
    display: grid;
    justify-items: start;
    align-content: start;
    gap: var(--fl-space-half);
    min-height: 44px;
    padding: var(--fl-space-2) var(--fl-space-3);
  }
  .fact strong {
    font-size: var(--fl-font-callout);
    font-weight: 600;
  }
  .drive {
    display: grid;
    gap: var(--fl-space-3);
    max-width: 720px;
    margin: var(--fl-space-5) auto 0;
  }
  .drive > p {
    display: flex;
    flex-wrap: wrap;
    gap: 0 var(--fl-space-3);
    color: var(--fl-muted);
    font-size: 15px;
  }
  .drive > p strong {
    color: var(--fl-text);
  }
  .drive[data-tone='warn'] > p strong {
    color: var(--fl-warning);
  }
  .drive[data-tone='bad'] > p strong {
    color: var(--fl-danger);
  }
  .drive > .hint {
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  [data-part='photos'] {
    --part: var(--fl-accent);
  }
  [data-part='previews'] {
    --part: color-mix(in srgb, var(--fl-accent) 50%, var(--fl-canvas));
  }
  [data-part='other'] {
    --part: var(--fl-muted);
  }
  [data-part='free'] {
    --part: var(--fl-raised);
  }
  .bar {
    display: flex;
    gap: var(--fl-space-half);
    height: 14px;
    overflow: hidden;
    border-radius: 7px;
  }
  .bar i {
    flex-basis: 0;
    min-width: 3px;
    background: var(--part);
  }
  dl {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 190px), 1fr));
    gap: var(--fl-space-3) var(--fl-space-8);
  }
  dl > div {
    display: grid;
    align-content: start;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 0 var(--fl-space-3);
    font-size: var(--fl-font-callout);
  }
  dt {
    color: var(--fl-muted);
  }
  dt::before {
    content: '';
    display: inline-block;
    width: 10px;
    height: 10px;
    margin-inline-end: var(--fl-space-2);
    background: var(--part);
    border-radius: 3px;
  }
  dt[data-part='free']::before {
    box-shadow: inset 0 0 0 1px var(--fl-border-strong);
  }
  dd {
    margin: 0;
    font-weight: 550;
  }
  .detail {
    grid-column: 1 / -1;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-weight: 400;
  }
  .manage {
    display: inline-flex;
    align-items: center;
    justify-self: start;
    min-height: 40px;
    padding: 0 var(--fl-space-4);
    color: var(--fl-text);
    font-size: var(--fl-font-callout);
    font-weight: 500;
    text-decoration: none;
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .beside {
    margin-top: var(--fl-space-2);
    margin-inline-start: calc(var(--fl-space-16) + var(--fl-space-6));
  }
  .rest {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    padding: var(--fl-space-5) 0;
    border-block: 1px solid var(--fl-border);
  }
  .with-icon {
    grid-template-columns: 24px minmax(0, 1fr);
    column-gap: var(--fl-space-3);
    height: 100%;
  }
  .with-icon > :global(:not(svg)) {
    grid-column: 2;
  }
  .with-icon > :global(svg) {
    grid-row: 1 / span 3;
    color: var(--fl-muted);
  }
  @container kit (max-width: 1180px) {
    .home {
      --reach: 28px;
    }
    .place {
      grid-template-columns: 52px minmax(0, 1fr);
      gap: var(--fl-space-3);
      padding-inline: var(--fl-space-1);
    }
    .place :global(svg) {
      width: 52px;
      height: auto;
    }
    .beside {
      margin-inline-start: var(--fl-space-16);
    }
    .rest {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }
  /* One above the other: the line runs down the page instead. */
  @container kit (max-width: 900px) {
    .picture {
      grid-template-columns: minmax(0, 1fr);
      row-gap: var(--fl-space-16);
    }
    section:not(:last-child) {
      position: relative;
    }
    section:not(:last-child)::after {
      content: '';
      position: absolute;
      top: calc(100% + 10px);
      inset-inline-start: 40px;
      width: 2px;
      height: 44px;
      background: var(--fl-accent);
    }
    li[data-tone]::before,
    li[data-tone]::after,
    .box::before,
    .box::after {
      display: none;
    }
    .drive {
      max-width: none;
    }
  }
  @container kit (max-width: 480px) {
    .rest {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
