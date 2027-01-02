import { printErrorCode, type PrintProject, type PrintProjectUpdate } from '$lib/frameleaf/prints/api';

/*
 * Autosave for a book or calendar draft (FL-1068): "Saved to Your projects as you work." Each change waits a
 * moment (about 800 ms) so typing a caption sends one save, and saves never overlap. Every save names the
 * revision it was made on; when the server answers 409 `revision` the draft was changed somewhere else (another
 * device or tab), so saving stops until the person picks "Load the newer version" or "Keep my changes".
 */

export type AutosaveStatus = 'idle' | 'pending' | 'saving' | 'saved' | 'failed' | 'conflict';
export type AutosaveBody = Omit<PrintProjectUpdate, 'revision'>;

export type AutosaveOptions<Body extends object> = {
  revision: number;
  save: (body: NoInfer<Body> & { revision: number }) => Promise<PrintProject>;
  load: () => Promise<PrintProject>;
  /** The server's answer to a save: the new revision, price and warnings. The edited document stays the page's. */
  onSaved?: (project: PrintProject) => void;
  onStatus?: (status: AutosaveStatus) => void;
  delay?: number;
};

export class ProjectAutosave<Body extends object = AutosaveBody> {
  #revision: number;
  #status: AutosaveStatus = 'idle';
  #pending: Body | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #running: Promise<void> | null = null;
  #options: AutosaveOptions<Body>;

  constructor(options: AutosaveOptions<Body>) {
    this.#options = options;
    this.#revision = options.revision;
  }

  get revision() {
    return this.#revision;
  }
  get status() {
    return this.#status;
  }
  /** True while a change is waiting to be saved, on its way, or could not be saved. */
  get unsaved() {
    return this.#pending !== null || this.#running !== null;
  }

  #set(status: AutosaveStatus) {
    this.#status = status;
    this.#options.onStatus?.(status);
  }

  /** The document changed: save it after a short pause. While in conflict it is kept, not sent. */
  schedule(body: Body) {
    this.#pending = body;
    clearTimeout(this.#timer);
    if (this.#status === 'conflict') {
      return;
    }
    this.#set('pending');
    this.#timer = setTimeout(() => void this.flush(), this.#options.delay ?? 800);
  }

  /** Saves what is waiting now, after any save already on its way. */
  async flush(): Promise<void> {
    clearTimeout(this.#timer);
    while (this.#running) {
      await this.#running;
    }
    if (!this.#pending || this.#status === 'conflict') {
      return;
    }
    const body = this.#pending;
    this.#pending = null;
    this.#set('saving');
    this.#running = this.#send(body);
    await this.#running;
    this.#running = null;
    if (this.#pending && this.#status === 'saving') {
      await this.flush();
    }
  }

  async #send(body: Body) {
    try {
      const project = await this.#options.save({ revision: this.#revision, ...body });
      this.#revision = project.revision;
      this.#options.onSaved?.(project);
      if (!this.#pending) {
        this.#set('saved');
      }
    } catch (error) {
      // A newer change made meanwhile wins over the one that failed.
      this.#pending ??= body;
      this.#set(printErrorCode(error) === 'revision' ? 'conflict' : 'failed');
    }
  }

  /** "Load the newer version": these edits are dropped and the server's draft comes back. */
  async loadNewer(): Promise<PrintProject> {
    clearTimeout(this.#timer);
    const latest = await this.#options.load();
    this.#pending = null;
    this.#revision = latest.revision;
    this.#set('idle');
    return latest;
  }

  /** "Keep my changes": take the newest revision, then save this document over it. */
  async keepMine(): Promise<void> {
    const latest = await this.#options.load();
    this.#revision = latest.revision;
    this.#set(this.#pending ? 'pending' : 'idle');
    await this.flush();
  }

  /** Try a failed save again now. */
  retry(): Promise<void> {
    return this.flush();
  }

  /** Leaving without the changes that are waiting: they are never sent. */
  discard() {
    clearTimeout(this.#timer);
    this.#pending = null;
  }

  /** The page is closing: send what is waiting, unless it is in conflict. */
  dispose() {
    clearTimeout(this.#timer);
    if (this.#pending && this.#status !== 'conflict') {
      void this.flush();
    }
  }
}
