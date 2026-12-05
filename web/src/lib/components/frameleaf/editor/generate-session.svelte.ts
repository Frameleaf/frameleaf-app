/**
 * FL-945: everything the Generate tool holds for the open photo, shared by its panel and its stage overlays. A run
 * makes a generative edit on this server or, after the Cloud estimate is confirmed, on Frameleaf Cloud (FL-906); each
 * result is a new version beside the original, which never changes. Tries are versions too: Save keeps the one shown
 * as the working version and removes the others; Discard puts back the version that was current before the first try
 * and removes them all.
 */
import {
  AssetDevelopRevisionStatus,
  AssetGenerativeEditMode,
  cancelAssetGenerativeEdit,
  createAssetGenerativeEdit,
  cutAssetGenerativeSubject,
  deleteAssetGenerativeEdit,
  estimateAssetGenerativeEdit,
  getAssetGenerativeEdit,
  getAssetGenerativeEdits,
  revertAssetDevelop,
  type AssetGenerativeEditCreateDto,
  type AssetGenerativeEditResponseDto,
  type AssetResponseDto,
  type CloudMlJobEstimateResponseDto,
} from '@frameleaf/sdk';
import {
  DESCRIBE_MAX_CHARS,
  EXTEND_ASPECTS,
  LIGHT_PRESETS,
  MAX_TRIES,
  clampPlacement,
  extendBox,
  extendSides,
  parseCustomAspect,
  runLine,
  type ExtendAspectId,
  type GenDestination,
  type GenMode,
  type Placement,
} from '$lib/frameleaf/generative';

export type GenPhase = 'ready' | 'working' | 'result' | 'failed';

/** How often a running edit is read again. */
export const GENERATE_POLL_MS = 1500;
/** After this many failed reads in a row the server is asked less often, never given up on: the edit still exists. */
const MISSES_BEFORE_BACKOFF = 20;
const BACKOFF_POLL_MS = GENERATE_POLL_MS * 10;
const FINISHED = new Set<string>([
  AssetDevelopRevisionStatus.Rendered,
  AssetDevelopRevisionStatus.Failed,
  AssetDevelopRevisionStatus.Cancelled,
]);

const randomSeed = () => Math.floor(Math.random() * 2_147_483_647);

export class GenerateSession {
  mode = $state<GenMode>('describe');
  phase = $state<GenPhase>('ready');
  destinations = $state<GenDestination[]>([]);
  loaded = $state(false);

  words = $state('');
  light = $state<string | null>(null);
  lightWords = $state('');
  aspect = $state<ExtendAspectId>('4:5');
  custom = $state('3:2');
  offset = $state(0);

  source = $state<AssetResponseDto | null>(null);
  subject = $state<{ id: string; x: number; y: number } | null>(null);
  cutting = $state(false);
  place = $state<Placement>({ x: 0.35, y: 0.35, w: 0.3, h: 0.45 });

  tries = $state<AssetGenerativeEditResponseDto[]>([]);
  shown = $state<string | null>(null);
  running = $state<AssetGenerativeEditResponseDto | null>(null);
  /** Where the last run went: decides the failure copy. */
  ranOn = $state<'local' | 'cloud' | null>(null);
  error = $state<string | null>(null);
  /** The last try failed while earlier ones are still shown. */
  lastFailed = $state(false);
  compare = $state(false);
  /** The Cloud estimate dialog is open for the request in hand. */
  confirming = $state(false);

  /** A confirmed Cloud job that can't be looked up right now: how it is going is not known, but it is still asked. */
  cloudUnknown = $state(false);

  /** Tries removed by Save or Discard that could not be removed yet; Retry asks again. */
  cleanupFailed = $state(false);

  /** The working version before the first accepted try, put back by Discard. */
  private before: string | null | undefined;
  /** The working version when the try in hand was asked for; it becomes `before` once that try is accepted. */
  private candidate: string | null = null;
  /** Unsaved tries not shown as results (failed, stopped, or not removed yet), removed with the others. */
  private spent: string[] = [];
  /** Edits already settled, so a result seen by both Stop and the poll counts once. */
  private settled = new Set<string>();
  /** A confirmed Cloud job whose edit is still being looked up. */
  private cloudRevision: string | null = null;
  /** Stop was asked for before the Cloud job's edit was found: it is stopped once it is. */
  private stopWanted = false;
  /** Generate was left: a Cloud job confirmed after that is stopped and removed when it arrives. */
  private away = false;
  /** Successful lookups in a row that no longer list the confirmed Cloud job: it was removed elsewhere. */
  private absent = 0;
  private exitTimer: ReturnType<typeof setTimeout> | undefined;
  /** Bumped each time Generate opens: a retry asked for by an earlier leave never acts after that. */
  private opened = 0;
  /** The opening the last leave belongs to; its deferred cleanup runs only while Generate has not opened since. */
  private closedAt = 0;
  /** A local edit asked for whose answer has not come back yet. */
  private creating = false;
  /** Save, Discard and leaving run one after another, so they never act on the same try at once. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Leaving Generate or the editor: once nothing is running, everything unsaved is removed. */
  private closing = false;
  /** The editor is gone: nothing is told about version changes any more. */
  private silent = false;
  /** Bumped by each new photo for Move in, so a cut-out of an earlier choice is dropped. */
  private selection = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Reads of the running edit (or lookups of a Cloud one) that failed in a row. */
  private misses = 0;

  constructor(
    readonly asset: { id: string; width: number; height: number },
    private readonly onVersionsChanged: () => void,
  ) {}

  line = $derived(runLine(this.mode, this.destinations));
  photoAspect = $derived.by(() =>
    this.asset.width > 0 && this.asset.height > 0 ? this.asset.width / this.asset.height : 1.5,
  );
  customAspect = $derived(parseCustomAspect(this.custom));
  target = $derived.by(() => {
    if (this.aspect === 'custom') {
      return this.customAspect ? this.customAspect.w / this.customAspect.h : null;
    }
    const item = EXTEND_ASPECTS.find((entry) => entry.id === this.aspect)!;
    return item.w / item.h;
  });
  box = $derived(this.target ? extendBox(this.photoAspect, this.target, this.offset) : null);
  lightPreset = $derived(LIGHT_PRESETS.find((item) => item.id === this.light) ?? null);
  shownEdit = $derived(this.tries.find((edit) => edit.id === this.shown) ?? null);

  /** What the run would ask for, or null while the tool is not ready. */
  request = $derived.by((): Omit<AssetGenerativeEditCreateDto, 'seed'> | null => {
    switch (this.mode) {
      case 'describe': {
        const prompt = this.words.trim().slice(0, DESCRIBE_MAX_CHARS);
        return prompt.length > 2 ? { mode: AssetGenerativeEditMode.Instruct, prompt } : null;
      }
      case 'extend': {
        const sides = this.box ? extendSides(this.box) : null;
        return sides ? { mode: AssetGenerativeEditMode.Extend, prompt: '', extend: sides } : null;
      }
      case 'light': {
        const typed = this.lightWords.trim();
        if (typed) {
          return { mode: AssetGenerativeEditMode.Relight, prompt: typed.slice(0, DESCRIBE_MAX_CHARS) };
        }
        const preset = this.lightPreset;
        return preset
          ? {
              mode: preset.mode === 'sky' ? AssetGenerativeEditMode.Sky : AssetGenerativeEditMode.Relight,
              prompt: preset.prompt,
            }
          : null;
      }
      case 'move': {
        // while a new subject is being cut out, the one in hand is about to be replaced
        if (!this.source || !this.subject || this.cutting) {
          return null;
        }
        const { x, y, w, h } = clampPlacement(this.place);
        return {
          mode: AssetGenerativeEditMode.Transfer,
          prompt: '',
          placement: [x, y, w, h],
          referenceAssetId: this.source.id,
          referenceMaskArtifactId: this.subject.id,
        };
      }
      default: {
        return null;
      }
    }
  });
  /** Save, Discard or a leave's cleanup in progress: what it removes is decided when it ends. */
  settling = $state(0);
  // not while a Cloud confirmation is still on its way, nor while tries are being kept or removed: a run made then
  // would be counted with the tries on their way out
  ready = $derived(
    this.request !== null && this.line.tone !== 'warn' && this.loaded && !this.confirming && this.settling === 0,
  );

  async load() {
    // Generate is open again: the page is in use, so a pending exit retry must not discard what is made now; the
    // next leave cleans up whatever is still unsaved
    this.opened += 1;
    clearTimeout(this.exitTimer);
    try {
      const { generativeDestinations } = await getAssetGenerativeEdits({ id: this.asset.id });
      this.destinations = generativeDestinations;
    } finally {
      this.loaded = true;
    }
  }

  /** Switch tool; tries not saved are discarded first, so no unsaved try stays the working version. */
  async setMode(mode: GenMode) {
    if (this.phase === 'working' || mode === this.mode) {
      return;
    }
    if (this.unsaved) {
      await this.discard();
    }
    this.mode = mode;
    this.reset();
  }

  /** Whether there are tries the person has neither saved nor discarded. */
  get unsaved() {
    return this.tries.length > 0 || this.spent.length > 0;
  }

  setSource(asset: AssetResponseDto | null) {
    this.selection += 1;
    this.source = asset;
    this.subject = null;
  }

  /** The person or thing tapped on the other photo, cut out on this server. */
  async pickSubject(x: number, y: number) {
    if (!this.source || this.cutting) {
      return;
    }
    const source = this.source.id;
    const selection = this.selection;
    this.cutting = true;
    this.error = null;
    try {
      const artifact = await cutAssetGenerativeSubject({
        id: this.asset.id,
        assetGenerativeSubjectDto: { referenceAssetId: source, x, y },
      });
      if (this.selection === selection) {
        this.subject = { id: artifact.id, x, y };
      }
    } catch (error) {
      if (this.selection === selection) {
        this.subject = null;
      }
      throw error;
    } finally {
      this.cutting = false;
    }
  }

  /** Start the edit: on this server at once, or the Cloud estimate first. `current` is the working version now. */
  async start(current: string | null) {
    if (!this.ready || this.tries.length >= MAX_TRIES) {
      return;
    }
    // provisional until the try is accepted: a refused one leaves no baseline behind
    this.candidate = current;
    this.away = false;
    if (this.line.runsOn === 'cloud') {
      this.confirming = true;
      return;
    }
    await this.runHere();
  }

  /** The Cloud estimate for the request in hand; the dialog confirms it. */
  estimate(modelSku: string | null): Promise<CloudMlJobEstimateResponseDto> {
    return estimateAssetGenerativeEdit({
      id: this.asset.id,
      assetGenerativeEditEstimateDto: {
        ...this.request!,
        destinationId: this.line.destinationId!,
        ...(modelSku && { modelSku }),
      },
    });
  }

  private async runHere() {
    this.phase = 'working';
    this.error = null;
    this.lastFailed = false;
    this.ranOn = 'local';
    this.creating = true;
    let edit: AssetGenerativeEditResponseDto;
    try {
      edit = await createAssetGenerativeEdit({
        id: this.asset.id,
        assetGenerativeEditCreateDto: { ...this.request!, seed: randomSeed() },
      });
    } catch (error) {
      this.creating = false;
      this.phase = this.tries.length > 0 ? 'result' : 'ready';
      this.afterSettle();
      throw error;
    }
    this.creating = false;
    this.accepted();
    // left while it was being asked for: follow() stops it, and it is cleaned up once it settles
    this.follow(edit);
  }

  /** The Cloud job was confirmed: its version is `revisionId`; its edit is looked up and followed. */
  async cloudConfirmed(revisionId: string) {
    this.confirming = false;
    this.phase = 'working';
    this.error = null;
    this.lastFailed = false;
    this.ranOn = 'cloud';
    this.accepted();
    this.cloudRevision = revisionId;
    this.stopWanted = false;
    this.misses = 0;
    this.absent = 0;
    // confirmed after Generate was left: stopped once found, and cleaned up once it settles
    this.closing ||= this.away;
    await this.locate();
  }

  /** The Cloud dialog closed without a job: a leave that waited for it cleans up now. */
  confirmDismissed() {
    this.confirming = false;
    this.afterSettle();
  }

  private accepted() {
    if (this.before === undefined) {
      this.before = this.candidate;
    }
  }

  /** Find the confirmed Cloud job's edit; the job exists, so a failed lookup is asked again, never sent again. */
  private async locate() {
    const revisionId = this.cloudRevision;
    if (!revisionId) {
      return;
    }
    try {
      const { edits } = await getAssetGenerativeEdits({ id: this.asset.id });
      const edit = edits.find((item) => item.revisionId === revisionId);
      if (edit && this.cloudRevision === revisionId) {
        this.cloudRevision = null;
        this.cloudUnknown = false;
        this.follow(edit);
        return;
      }
      // the list was read and the job is not on it: five reads in a row, and it was removed elsewhere
      if (!edit && this.cloudRevision === revisionId && ++this.absent >= 5) {
        this.cloudRevision = null;
        this.cloudUnknown = false;
        this.misses = 0;
        this.fail();
        this.afterSettle();
        return;
      }
    } catch {
      // asked again below; a failed read says nothing about whether the job is listed
      this.absent = 0;
    }
    if (this.cloudRevision !== revisionId) {
      return;
    }
    this.misses += 1;
    // a few misses are a hiccup; more and the panel says it can't tell how the edit is going
    this.cloudUnknown = this.misses >= 3;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.locate(), this.delay());
  }

  private delay() {
    return this.misses >= MISSES_BEFORE_BACKOFF ? BACKOFF_POLL_MS : GENERATE_POLL_MS;
  }

  private follow(edit: AssetGenerativeEditResponseDto) {
    this.running = edit;
    this.misses = 0;
    this.changed();
    // followed first, so a Stop that fails still sees how it ends
    this.poll();
    if (this.closing || this.stopWanted) {
      this.stopAgain();
    }
  }

  /** Stop asked for before it could be sent, or that failed: sent now, and again at the next read if it fails. */
  private stopAgain() {
    this.stopWanted = false;
    const id = this.running?.id;
    void this.stop().catch(() => {
      // only for the same edit: a failure that arrives after another one started never stops that one
      if (id && this.running?.id === id) {
        this.stopWanted = true;
      }
    });
  }

  private poll() {
    clearTimeout(this.timer);
    if (!this.running) {
      return;
    }
    this.timer = setTimeout(() => void this.read(), this.delay());
  }

  private async read() {
    const running = this.running;
    if (!running) {
      return;
    }
    try {
      const edit = await getAssetGenerativeEdit({ id: this.asset.id, editId: running.id });
      // an answer about an edit no longer followed (settled by Stop, another started since) changes nothing
      if (this.running?.id !== running.id) {
        return;
      }
      this.misses = 0;
      if (this.settle(edit)) {
        return;
      }
      this.running = edit;
      if (this.stopWanted) {
        this.stopAgain();
      }
    } catch (error) {
      if (this.running?.id !== running.id) {
        return;
      }
      const status = (error as { status?: number })?.status;
      this.misses += 1;
      // gone or no longer ours: nothing to follow; a server that keeps failing is asked less often, never dropped
      if (status === 404 || status === 403) {
        this.running = null;
        this.misses = 0;
        this.changed();
        this.fail();
        this.afterSettle();
        return;
      }
    }
    this.poll();
  }

  /** Take a finished edit, once; false while it is still being made. */
  private settle(edit: AssetGenerativeEditResponseDto) {
    const status = edit.revision?.status;
    if (edit.revision && !(status && FINISHED.has(status))) {
      return false;
    }
    if (this.settled.has(edit.id)) {
      return true;
    }
    this.settled.add(edit.id);
    clearTimeout(this.timer);
    this.running = null;
    this.changed();
    if (status === AssetDevelopRevisionStatus.Rendered) {
      this.tries = [...this.tries, edit];
      this.shown = edit.id;
      this.phase = 'result';
    } else if (status === AssetDevelopRevisionStatus.Cancelled) {
      this.spent.push(edit.id);
      this.phase = this.tries.length > 0 ? 'result' : 'ready';
    } else {
      this.spent.push(edit.id);
      this.error = edit.revision?.error ?? null;
      this.ranOn = edit.destination === 'cloud' ? 'cloud' : this.ranOn;
      this.fail();
    }
    this.afterSettle();
    return true;
  }

  /** A failed run: with earlier tries the result stays, with the failure said there. */
  private fail() {
    if (this.tries.length > 0) {
      this.lastFailed = true;
      this.phase = 'result';
    } else {
      this.phase = 'failed';
    }
  }

  /** Stop the running try. One that finished first is kept as a try; one still stopping is followed until it ends. */
  async stop() {
    const running = this.running;
    if (!running) {
      // a Cloud job still being looked up is stopped as soon as it is found
      this.stopWanted = this.cloudRevision !== null;
      return;
    }
    const edit = await cancelAssetGenerativeEdit({ id: this.asset.id, editId: running.id });
    if (this.running?.id !== running.id || this.settle(edit)) {
      return;
    }
    this.running = edit;
    this.poll();
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    this.settling += 1;
    const run = this.queue.then(task).finally(() => (this.settling -= 1));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Keep the try shown as the working version; the other tries are removed. Null when none is shown any more. */
  save(): Promise<AssetGenerativeEditResponseDto | null> {
    return this.serial(async () => {
      const edit = this.shownEdit;
      if (!edit) {
        return null;
      }
      await revertAssetDevelop({ id: this.asset.id, assetDevelopRevertDto: { revisionId: edit.revisionId } });
      this.spent.push(...this.tries.filter((item) => item.id !== edit.id).map((item) => item.id));
      this.reset();
      await this.cleanup();
      this.changed();
      return edit;
    });
  }

  /** Put back the version that was working before the first try, then remove every try. */
  discard() {
    return this.serial(() => this.discardNow());
  }

  private async discardNow() {
    if (this.tries.length > 0) {
      // first, so no try is the working version when it is removed; only while one of them is, so a version made
      // current elsewhere meanwhile stays the working version
      const onlyIfCurrent = this.tries.map((item) => item.revisionId);
      try {
        await revertAssetDevelop({
          id: this.asset.id,
          assetDevelopRevertDto: { ...(this.before && { revisionId: this.before }), onlyIfCurrent },
        });
      } catch (error) {
        // the version before was removed meanwhile: the original is put back instead
        if (!this.before || (error as { status?: number })?.status !== 404) {
          throw error;
        }
        await revertAssetDevelop({ id: this.asset.id, assetDevelopRevertDto: { onlyIfCurrent } });
      }
    }
    this.spent.push(...this.tries.map((item) => item.id));
    this.reset();
    await this.cleanup();
    this.changed();
  }

  /** Ask again to remove the tries that could not be removed. */
  retryCleanup() {
    return this.serial(async () => {
      await this.cleanup();
      this.changed();
    });
  }

  /** Remove the unsaved tries; one that can't go now stays listed for Retry (and for the next Save or Discard). */
  private async cleanup() {
    const ids = [...new Set(this.spent)];
    const results = await Promise.allSettled(
      ids.map((editId) => deleteAssetGenerativeEdit({ id: this.asset.id, editId })),
    );
    const removed = new Set(
      ids.filter((_, index) => {
        const result = results[index];
        return result.status === 'fulfilled' || (result.reason as { status?: number })?.status === 404;
      }),
    );
    // only what was removed goes: a try that failed or stopped meanwhile stays listed
    this.spent = this.spent.filter((id) => !removed.has(id));
    this.cleanupFailed = this.spent.length > 0;
  }

  /**
   * Leaving Generate (or the editor): the one way out. A try still running is stopped first; once nothing can replace
   * the working version any more, the version before the first try is put back and every unsaved try removed.
   */
  close() {
    // the opening this leave belongs to: if Generate opens again meanwhile, its retries stand down
    const opened = this.opened;
    this.closedAt = opened;
    // after a Save or Discard in progress, so what it kept or removed is seen
    return this.serial(async () => {
      // Generate opened again while this leave waited its turn: nothing of the earlier visit is left to clean up here
      if (opened !== this.opened) {
        return;
      }
      this.closing = true;
      this.away = true;
      if (this.running) {
        await this.stop();
        return;
      }
      // a run still being asked for (here or on Frameleaf Cloud) is cleaned up once its answer is in
      if (this.cloudRevision || this.creating || this.confirming) {
        return;
      }
      this.closing = false;
      if (!this.unsaved) {
        return;
      }
      try {
        await this.discardNow();
      } catch (error) {
        // as when a run ends after leaving: asked again, since the editor may be gone and nobody can press Retry
        this.retryExit(opened);
        throw error;
      }
      if (this.unsaved) {
        this.retryExit(opened);
      }
    });
  }

  private retryExit(opened: number) {
    if (opened !== this.opened) {
      return;
    }
    clearTimeout(this.exitTimer);
    this.exitTimer = setTimeout(() => this.discardOnExit(opened), BACKOFF_POLL_MS);
  }

  private afterSettle() {
    if (this.closing && !this.running && !this.cloudRevision && !this.creating && !this.confirming) {
      this.closing = false;
      this.discardOnExit(this.closedAt);
    }
  }

  /**
   * Nobody is left to press Retry: a failed put-back or removal is asked again until it succeeds, for as long as the
   * page is open. ponytail: held in the page only; a server-side record of unsaved tries would outlive a closed tab.
   */
  private discardOnExit(opened: number) {
    // Generate opened again since this leave: what is unsaved now is cleaned up by the next leave
    if (opened !== this.opened) {
      return;
    }
    clearTimeout(this.exitTimer);
    const again = () => {
      this.retryExit(opened);
    };
    // checked again when its turn comes: Generate may have opened while it waited behind a Save or Discard
    this.serial(() => (opened === this.opened ? this.discardNow() : Promise.resolve()))
      .then(() => {
        if (this.unsaved) {
          again();
        }
      })
      .catch(again);
  }

  private changed() {
    if (!this.silent) {
      this.onVersionsChanged();
    }
  }

  private reset() {
    this.phase = 'ready';
    this.tries = [];
    this.shown = null;
    this.compare = false;
    this.error = null;
    this.lastFailed = false;
    this.before = undefined;
  }

  /** The editor closed: what is unsaved is cleaned up as on leaving Generate, without telling the editor. */
  dispose() {
    this.silent = true;
    void this.close().catch(() => undefined);
  }
}
