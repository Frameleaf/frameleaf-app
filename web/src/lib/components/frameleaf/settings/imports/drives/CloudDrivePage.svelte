<script lang="ts">
  /**
   * One cloud drive's page (FL-1016; the approved prototype's `CloudDrive`): Connect, Choose folders,
   * Check, Import, and the connected drive afterwards. The address says where the person is
   * (`?section=cloud-drive&source=…&connection=…&run=…&step=…`), so any screen can be sent as a link
   * and the browser's back button works. Which of Check, Review, Importing and Finished shows is not
   * in the address: it is the run's real state on the server, asked again while a job is at work.
   *
   * Everything here is the signed-in account's own; the server refuses another person's connection.
   */
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import Spinner from '$lib/components/frameleaf/Spinner.svelte';
  import DriveChecking from '$lib/components/frameleaf/settings/imports/drives/DriveChecking.svelte';
  import DriveConnected from '$lib/components/frameleaf/settings/imports/drives/DriveConnected.svelte';
  import DriveConnectForm from '$lib/components/frameleaf/settings/imports/drives/DriveConnectForm.svelte';
  import DriveDone from '$lib/components/frameleaf/settings/imports/drives/DriveDone.svelte';
  import DriveFolders from '$lib/components/frameleaf/settings/imports/drives/DriveFolders.svelte';
  import DriveGooglePicked from '$lib/components/frameleaf/settings/imports/drives/DriveGooglePicked.svelte';
  import DriveImporting from '$lib/components/frameleaf/settings/imports/drives/DriveImporting.svelte';
  import DriveLabel from '$lib/components/frameleaf/settings/imports/drives/DriveLabel.svelte';
  import DriveReview from '$lib/components/frameleaf/settings/imports/drives/DriveReview.svelte';
  import DriveSignIn from '$lib/components/frameleaf/settings/imports/drives/DriveSignIn.svelte';
  import DriveStepper from '$lib/components/frameleaf/settings/imports/drives/DriveStepper.svelte';
  import SmugMugConnectForm from '$lib/components/frameleaf/settings/imports/drives/SmugMugConnectForm.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import PageHeading from '$lib/components/frameleaf/settings/kit/PageHeading.svelte';
  import {
    cloudDriveUrl,
    DRIVE_SOURCES,
    driveIdentity,
    isDriveId,
    isRunWorking,
    needsAttention,
    runProblem,
    runScreen,
    type DriveStep,
  } from '$lib/frameleaf/cloud-drives';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import {
    controlImportConnectionRun,
    deleteImportConnection,
    getImportConnection,
    getImportConnectionRun,
    getImportConnectionRunItems,
    getImportConnectionRuns,
    scanImportConnection,
    setImportConnectionRoots,
    startImportConnectionRun,
    TakeoutControlAction,
    TakeoutItemState,
    TakeoutPhase,
    TakeoutState,
    updateImportConnection,
    type ImportConnectionResponseDto,
    type TakeoutItemResponseDto,
    type TakeoutResponseDto,
  } from '@frameleaf/sdk';
  import { tick, untrack } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  /** How often a run at work is asked how far it is. */
  let { pollMs = 2500 }: { pollMs?: number } = $props();

  /** Files that could not be added, listed on Review and Finished. */
  const LISTED = 20;
  const STEPS: readonly DriveStep[] = ['connect', 'folders', 'connected'];

  const query = $derived(page.url.searchParams);
  const connectionId = $derived(query.get('connection') ?? undefined);
  const runId = $derived(query.get('run') ?? undefined);
  const step = $derived(STEPS.find((value) => value === query.get('step')));

  let connection = $state<ImportConnectionResponseDto>();
  let run = $state<TakeoutResponseDto>();
  let runs = $state<TakeoutResponseDto[]>([]);
  let unreadable = $state<TakeoutItemResponseDto[]>([]);
  /** They could not be read. */
  let unlisted = $state(false);
  /** The drive or the run could not be opened at all. */
  let missing = $state(false);
  /** What the server said about the last thing pressed. */
  let failed = $state<string>();
  let busy = $state(false);
  let albums = $state(untrack(() => query.get('albums') !== 'off'));
  let daily = $state(true);

  /** The drive the address names, once it has loaded: while it is asked for, the one before it is not shown. */
  const current = $derived(connection?.id === connectionId ? connection : undefined);
  const sourceId = $derived(current?.provider ?? query.get('source'));
  const source = $derived(isDriveId(sourceId) ? DRIVE_SOURCES[sourceId] : undefined);
  const hub = commandCenterUrl('backup');

  const screen = $derived(run ? runScreen(run) : undefined);
  /** What shows: a step from the address, a run's screen, or nothing until the drive has answered. */
  const view = $derived.by(() => {
    if (!source || missing) {
      return;
    }
    if (!connectionId) {
      return 'connect';
    }
    if (!current) {
      return;
    }
    if (step) {
      return step;
    }
    return runId && run?.id === runId ? screen : undefined;
  });

  const title = $derived.by(() => {
    if (!source) {
      return $t('frameleaf_drive_page_title');
    }
    if (source.id !== 'webdav') {
      return source.name;
    }
    if (!current) {
      return source.titleKey ? $t(source.titleKey) : source.name;
    }
    return driveIdentity(current).nextcloud ? 'Nextcloud' : $t('frameleaf_drive_webdav_server');
  });
  const stepperAt = $derived(
    { connect: 0, folders: 1, checking: 2, review: 2, importing: 3, done: 4, stopped: 4, connected: 4 }[
      view ?? 'connect'
    ],
  );

  const go = (params: Parameters<typeof cloudDriveUrl>[0], replaceState = false) =>
    goto(cloudDriveUrl({ source: source?.id, ...params }), { replaceState });

  const said = (error: unknown) => (failed = getServerErrorMessage(error) ?? $t('frameleaf_drive_failed'));

  /** Bumped by every list asked for, so an older answer never replaces a newer one. */
  let listed = 0;
  const listUnreadable = async (id: string, of: TakeoutResponseDto) => {
    const mine = ++listed;
    unlisted = false;
    if (of.counts.failed === 0) {
      unreadable = [];
      return;
    }
    try {
      const answer = await getImportConnectionRunItems({
        id,
        runId: of.id,
        state: TakeoutItemState.Failed,
        limit: LISTED,
      });
      if (mine === listed && run?.id === of.id) {
        unreadable = answer?.items ?? [];
      }
    } catch {
      if (mine === listed && run?.id === of.id) {
        unreadable = [];
        unlisted = true;
      }
    }
  };

  /** Bumped by every load, so an answer for an address the person has left is dropped. */
  let asked = 0;
  /** The run the address named last. */
  let named: string | undefined;
  /** What was chosen on each review since: the address keeps only what the check was started with. */
  const albumChoices = new Map<string, boolean>();
  const load = async (id: string | undefined, wantedRun: string | undefined, wantedStep: DriveStep | undefined) => {
    const mine = ++asked;
    failed = undefined;
    missing = false;
    const naming = wantedStep ? undefined : wantedRun;
    if (naming && naming !== named && (albumChoices.has(naming) || query.has('albums'))) {
      // Each check keeps its own album choice, so going back to one brings it back.
      albums = albumChoices.get(naming) ?? query.get('albums') !== 'off';
    }
    named = naming;
    if (!id) {
      connection = run = undefined;
      runs = [];
      return;
    }
    try {
      const drive = await getImportConnection({ id });
      if (mine !== asked) {
        return;
      }
      if (!drive) {
        missing = true;
        return;
      }
      const opened = connection?.id !== drive.id;
      // Asked for before the drive shows, so a late answer never undoes an album choice made meanwhile.
      let list: TakeoutResponseDto[] | undefined;
      const needed = wantedStep === 'connected' || (!wantedStep && !wantedRun);
      if (needed || opened) {
        try {
          list = (await getImportConnectionRuns({ id })) ?? [];
        } catch (error) {
          // Everything but the drive's own page can do without knowing the last import.
          if (needed) {
            throw error;
          }
        }
        if (mine !== asked) {
          return;
        }
      }
      const imported = list?.find(({ phase }) => phase === TakeoutPhase.Importing || phase === TakeoutPhase.Completed);
      if (opened) {
        // On until the person has started an import, which saves their choice even if no file came in.
        // When the imports could not be read, what is saved stands.
        daily = drive.dailyCheck || (!!list && drive.importedItems === 0 && !imported);
      }
      connection = drive;
      if (list) {
        runs = list;
      }
      if (list && (wantedStep || !wantedRun)) {
        // Checking again starts from the choice made for the last import.
        albums = imported?.options.albums ?? albums;
        if (!wantedStep) {
          // Opened from the hub: back to what needs the person, or to the first step still to do.
          const latest = list[0];
          await (latest && needsAttention(latest)
            ? go({ connection: id, run: latest.id }, true)
            : go({ connection: id, step: drive.lastScanAt || list.length > 0 ? 'connected' : 'folders' }, true));
        }
        return;
      }
      if (wantedRun && !wantedStep) {
        const found = await getImportConnectionRun({ id, runId: wantedRun });
        if (mine !== asked) {
          return;
        }
        if (!found) {
          missing = true;
          return;
        }
        if (run?.id !== found.id) {
          unreadable = [];
        }
        run = found;
        await listUnreadable(id, found);
      }
    } catch {
      if (mine === asked) {
        missing = true;
      }
    }
  };
  $effect(() => {
    const [id, wantedRun, wantedStep] = [connectionId, runId, step];
    untrack(() => void load(id, wantedRun, wantedStep));
    return () => void asked++;
  });

  // A run at work is asked again until it stops; the page then shows what it came to.
  let polling = false;
  const poll = async () => {
    if (polling || !connection || !run || step) {
      return;
    }
    polling = true;
    const [id, was, mine] = [connection.id, run, asked];
    try {
      const now = await getImportConnectionRun({ id, runId: was.id });
      if (!now || run?.id !== was.id || mine !== asked) {
        return;
      }
      run = now;
      if (!isRunWorking(now)) {
        await listUnreadable(id, now);
        // The count of photos brought in, the last check and a sign-in that ran out are the drive's.
        const drive = await getImportConnection({ id });
        // The person may have opened another drive meanwhile.
        if (mine !== asked) {
          return;
        }
        connection = drive ?? connection;
      }
    } catch {
      // The next ask says; a server that is away for a moment is not an import that failed.
    } finally {
      polling = false;
    }
  };
  const working = $derived(!!run && !step && isRunWorking(run));
  $effect(() => {
    if (!working) {
      return;
    }
    const timer = setInterval(() => void poll(), pollMs);
    return () => clearInterval(timer);
  });

  // The page is for one drive. Opened without one (from settings search), the Import page lists them.
  $effect(() => {
    if (!connectionId && !isDriveId(query.get('source'))) {
      untrack(() => void goto(hub, { replaceState: true }));
    }
  });

  // A cancelled import has nothing more to show: the drive's own page says what came in.
  $effect(() => {
    if (view === 'stopped' && connection) {
      const id = connection.id;
      untrack(() => void go({ connection: id, step: 'connected' }, true));
    }
  });

  /** One thing pressed at a time; what the server refuses is said on the page. */
  const act = async (work: () => Promise<unknown>) => {
    if (busy) {
      return;
    }
    busy = true;
    failed = undefined;
    try {
      await work();
    } catch (error) {
      said(error);
    } finally {
      busy = false;
    }
  };

  /** After a new sign-in: carry on with what had stopped, or go to the next step. */
  const signedIn = async (id: string, renewed: boolean) => {
    if (!renewed) {
      await go({ connection: id, step: 'folders' });
      return;
    }
    await act(async () => {
      const list = (await getImportConnectionRuns({ id })) ?? [];
      const latest = list[0];
      if (latest?.state === TakeoutState.Failed && latest.phase === 'importing') {
        await startImportConnectionRun({ id, runId: latest.id, takeoutOptionsDto: latest.options });
        await go({ connection: id, run: latest.id });
      } else if (latest?.state === TakeoutState.Failed) {
        const next = await scanImportConnection({ id });
        await go({ connection: id, run: next.id });
      } else {
        await go({ connection: id, step: 'connected' });
      }
    });
    if (failed) {
      // Opening the drive's page clears what was said, so it is said again there.
      const reason = failed;
      await go({ connection: id, step: 'connected' });
      await tick();
      failed = reason;
    }
  };

  const check = (roots?: string[]) =>
    act(async () => {
      const id = connection!.id;
      if (roots) {
        const saved = await setImportConnectionRoots({ id, importConnectionRootsDto: { roots } });
        if (connectionId !== id) {
          return;
        }
        connection = saved;
      }
      const next = await scanImportConnection({ id });
      if (connectionId !== id) {
        return;
      }
      run = next;
      await go({ connection: id, run: next.id, albums });
    });

  /** Whether the drive it was saved for is still the one shown. */
  const saveDaily = async (value: boolean) => {
    const id = connection!.id;
    if (connection!.dailyCheck !== value) {
      const saved = await updateImportConnection({ id, importConnectionUpdateDto: { dailyCheck: value } });
      if (connectionId !== id) {
        return false;
      }
      connection = saved;
    }
    daily = value;
    return true;
  };

  /** Show what a run came to, unless the person has opened another meanwhile. */
  const show = (next: TakeoutResponseDto) => {
    if (runId === next.id) {
      run = next;
    }
  };

  /** Carry on with the run, or try what failed again, with the choices it was started with. */
  const startImport = () =>
    act(async () =>
      show(
        await startImportConnectionRun({
          id: connection!.id,
          runId: run!.id,
          takeoutOptionsDto: run!.options,
        }),
      ),
    );

  const control = (action: TakeoutControlAction) =>
    act(async () =>
      show(
        await controlImportConnectionRun({
          id: connection!.id,
          runId: run!.id,
          takeoutControlDto: { action },
        }),
      ),
    );

  const fix = () => go({ connection: connection!.id, step: 'connect' });
  /** Back from the folders: to the drive's page once it has been checked, to the hub before that. */
  const leaveFolders = () =>
    connection?.lastScanAt ? go({ connection: connection.id, step: 'connected' }) : goto(hub);
  const chooseFolders = () => go({ connection: connection!.id, step: 'folders' });
</script>

<KitPage>
  <PageHeading
    overline={$t('frameleaf_settings_area_backup')}
    title={view === 'connected' || !source ? title : $t('frameleaf_drive_import_from', { values: { name: title } })}
    description={view === 'connected'
      ? $t('frameleaf_drive_connected_description')
      : $t('frameleaf_drive_page_description')}
    back={{ href: hub, label: $t('frameleaf_settings_area_backup') }}
  >
    {#snippet tag()}
      <DriveLabel>{$t('frameleaf_drive_beta')}</DriveLabel>
    {/snippet}
  </PageHeading>

  {#if view && view !== 'connected' && view !== 'stopped'}
    <DriveStepper at={stepperAt} />
  {/if}

  {#if failed}
    <Notice tone="warn" title={$t('frameleaf_drive_failed')}>{failed}</Notice>
  {/if}

  {#if !source || missing}
    <Notice tone="warn" title={$t('frameleaf_drive_missing_title')}>
      {$t('frameleaf_drive_missing_body')}
    </Notice>
  {:else if view === 'connect'}
    {#if source.id === 'smugmug'}
      {#key connection?.id}
        <SmugMugConnectForm {connection} onConnected={(id) => signedIn(id, !!connection)} />
      {/key}
    {:else if source.signIn}
      <!-- Another drive's sign-in starts afresh: the one left behind must not go on waiting here. -->
      {#key `${source.id} ${connection?.id}`}
        <DriveSignIn {source} connectionId={connection?.id} onConnected={(id) => signedIn(id, !!connection)} />
      {/key}
    {:else}
      <DriveConnectForm {connection} onConnected={(saved) => signedIn(saved.id, !!connection)} />
    {/if}
  {:else if view === 'folders' && connection}
    {#if source.picks}
      <DriveGooglePicked
        {source}
        {connection}
        bind:albums
        {busy}
        onChanged={(fresh) => {
          if (connection?.id === fresh.id) {
            connection = fresh;
          }
        }}
        onBack={leaveFolders}
        onNext={() => check()}
      />
    {:else}
      {#key connection.id}
        <DriveFolders {source} {connection} bind:albums {busy} onBack={leaveFolders} onNext={(roots) => check(roots)} />
      {/key}
    {/if}
  {:else if view === 'checking' && connection && run}
    <DriveChecking
      {source}
      {connection}
      {run}
      problem={runProblem(run, connection)}
      {busy}
      onFix={fix}
      onRetry={() => check()}
      onBack={chooseFolders}
    />
  {:else if view === 'review' && connection && run}
    <DriveReview
      {source}
      {connection}
      {run}
      {unreadable}
      bind:albums={
        () => albums,
        (value) => {
          albums = value;
          albumChoices.set(run!.id, value);
        }
      }
      bind:daily
      {busy}
      onBack={chooseFolders}
      onImport={() =>
        act(async () => {
          const [id, reviewed] = [connection!.id, run!.id];
          if (!(await saveDaily(daily)) || runId !== reviewed) {
            return;
          }
          show(await startImportConnectionRun({ id, runId: reviewed, takeoutOptionsDto: { albums } }));
        })}
      onFinish={() =>
        act(async () => {
          if (await saveDaily(daily)) {
            await go({ connection: connection!.id, step: 'connected' });
          }
        })}
    />
  {:else if view === 'importing' && connection && run}
    <DriveImporting
      {source}
      {connection}
      {run}
      {busy}
      onPause={() => control(TakeoutControlAction.Pause)}
      onResume={() => control(TakeoutControlAction.Resume)}
      onCancel={async () => {
        show(
          await controlImportConnectionRun({
            id: connection!.id,
            runId: run!.id,
            takeoutControlDto: { action: TakeoutControlAction.Cancel },
          }),
        );
      }}
      onFix={fix}
      onRetry={() => startImport()}
    />
  {:else if view === 'done' && connection && run}
    <DriveDone
      {source}
      {connection}
      {run}
      failed={unreadable}
      {unlisted}
      {busy}
      onDaily={(value) => act(() => saveDaily(value))}
      onRetry={() => startImport()}
      onList={() => listUnreadable(connection!.id, run!)}
      onOpen={() => go({ connection: connection!.id, step: 'connected' })}
      onFinish={() => goto(hub)}
    />
  {:else if view === 'connected' && connection}
    <DriveConnected
      {source}
      {connection}
      {runs}
      {busy}
      onCheck={() => check()}
      onChange={chooseFolders}
      onDaily={(value) => act(() => saveDaily(value))}
      onFix={fix}
      onDisconnect={async () => {
        await deleteImportConnection({ id: connection!.id });
        await goto(hub);
      }}
    />
  {:else}
    <div class="loading"><Spinner label={$t('loading')} delay={300} /></div>
  {/if}
</KitPage>

<style>
  .loading {
    display: grid;
    place-items: center;
    min-height: 240px;
  }
</style>
