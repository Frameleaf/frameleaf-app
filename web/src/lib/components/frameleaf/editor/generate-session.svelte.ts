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

  /** The working version before the first try, put back by Discard. */
  private before: string | null | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  /** Reads of the running edit that failed in a row. */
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
        if (!this.source || !this.subject) {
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
  ready = $derived(this.request !== null && this.line.tone !== 'warn' && this.loaded);

  async load() {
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
    if (this.tries.length > 0) {
      await this.discard();
    }
    this.mode = mode;
    this.reset();
  }

  /** Whether there are tries the person has neither saved nor discarded. */
  get unsaved() {
    return this.tries.length > 0;
  }

  setSource(asset: AssetResponseDto | null) {
    this.source = asset;
    this.subject = null;
  }

  /** The person or thing tapped on the other photo, cut out on this server. */
  async pickSubject(x: number, y: number) {
    if (!this.source || this.cutting) {
      return;
    }
    const source = this.source.id;
    this.cutting = true;
    this.error = null;
    try {
      const artifact = await cutAssetGenerativeSubject({
        id: this.asset.id,
        assetGenerativeSubjectDto: { referenceAssetId: source, x, y },
      });
      if (this.source?.id === source) {
        this.subject = { id: artifact.id, x, y };
      }
    } catch (error) {
      if (this.source?.id === source) {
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
    if (this.tries.length === 0 && this.before === undefined) {
      this.before = current;
    }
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
    try {
      const edit = await createAssetGenerativeEdit({
        id: this.asset.id,
        assetGenerativeEditCreateDto: { ...this.request!, seed: randomSeed() },
      });
      this.running = edit;
      this.onVersionsChanged();
      this.poll();
    } catch (error) {
      this.phase = this.tries.length > 0 ? 'result' : 'ready';
      throw error;
    }
  }

  /** The Cloud job was confirmed: its version is `revisionId`; its edit is found and followed. */
  async cloudConfirmed(revisionId: string) {
    this.confirming = false;
    this.phase = 'working';
    this.error = null;
    this.lastFailed = false;
    this.ranOn = 'cloud';
    let edit: AssetGenerativeEditResponseDto | null = null;
    try {
      const { edits } = await getAssetGenerativeEdits({ id: this.asset.id });
      edit = edits.find((item) => item.revisionId === revisionId) ?? null;
    } finally {
      if (!edit) {
        // nothing to follow here; Activity has the job
        this.ranOn = null;
        this.fail();
      }
    }
    if (!edit) {
      return;
    }
    this.running = edit;
    this.onVersionsChanged();
    this.poll();
  }

  private poll() {
    clearTimeout(this.timer);
    if (this.disposed || !this.running) {
      return;
    }
    this.timer = setTimeout(() => void this.read(), GENERATE_POLL_MS);
  }

  private async read() {
    const running = this.running;
    if (!running || this.disposed) {
      return;
    }
    try {
      const edit = await getAssetGenerativeEdit({ id: this.asset.id, editId: running.id });
      this.misses = 0;
      if (this.running?.id !== edit.id) {
        return;
      }
      const status = edit.revision?.status;
      if (!edit.revision || (status && FINISHED.has(status))) {
        this.finish(edit);
        return;
      }
      this.running = edit;
    } catch (error) {
      const status = (error as { status?: number })?.status;
      this.misses += 1;
      // gone or no longer ours: nothing to follow; a server that keeps failing ends it after a while
      if (status === 404 || status === 403 || this.misses >= 20) {
        this.running = null;
        this.misses = 0;
        this.onVersionsChanged();
        this.fail();
        return;
      }
    }
    this.poll();
  }

  private finish(edit: AssetGenerativeEditResponseDto) {
    this.running = null;
    this.onVersionsChanged();
    const status = edit.revision?.status;
    if (status === AssetDevelopRevisionStatus.Rendered) {
      this.tries = [...this.tries, edit];
      this.shown = edit.id;
      this.phase = 'result';
      return;
    }
    if (status === AssetDevelopRevisionStatus.Cancelled) {
      this.phase = this.tries.length > 0 ? 'result' : 'ready';
      return;
    }
    this.error = edit.revision?.error ?? null;
    this.ranOn = edit.destination === 'cloud' ? 'cloud' : this.ranOn;
    this.fail();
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

  async stop() {
    const running = this.running;
    if (!running) {
      return;
    }
    await cancelAssetGenerativeEdit({ id: this.asset.id, editId: running.id });
    this.running = null;
    clearTimeout(this.timer);
    this.phase = this.tries.length > 0 ? 'result' : 'ready';
    this.onVersionsChanged();
  }

  /** Keep the try shown as the working version. */
  async save(): Promise<AssetGenerativeEditResponseDto | null> {
    const edit = this.shownEdit;
    if (!edit) {
      return null;
    }
    await revertAssetDevelop({ id: this.asset.id, assetDevelopRevertDto: { revisionId: edit.revisionId } });
    await this.remove(this.tries.filter((item) => item.id !== edit.id));
    this.reset();
    this.onVersionsChanged();
    return edit;
  }

  /** Put back the version that was working before the first try, and remove the tries. */
  async discard() {
    if (this.tries.length > 0) {
      await revertAssetDevelop({
        id: this.asset.id,
        assetDevelopRevertDto: this.before ? { revisionId: this.before } : {},
      });
      await this.remove(this.tries);
    }
    this.reset();
    this.onVersionsChanged();
  }

  /** Tries that are not kept leave the versions list; one that can't go now (in use) stays as a version. */
  private async remove(edits: AssetGenerativeEditResponseDto[]) {
    await Promise.all(
      edits.map((edit) => deleteAssetGenerativeEdit({ id: this.asset.id, editId: edit.id }).catch(() => undefined)),
    );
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

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
    if (this.unsaved && this.phase !== 'working') {
      void this.discard().catch(() => undefined);
    }
  }
}
