import { printsApi, type PrintLine, type PrintQuote } from '$lib/frameleaf/prints/api';

/**
 * Asks the server for a quote a moment after the last change, dropping answers to older questions.
 * Prices, print quality and what can't be printed are always the server's. `value` may be a moment old while a
 * quantity or size changes; `current` says it answers exactly what was asked last, which paying needs.
 */
export class QuoteRequest {
  value = $state<PrintQuote>();
  current = $state(false);
  failed = $state(false);
  loading = $state(false);
  #timer: ReturnType<typeof setTimeout> | undefined;
  #controller: AbortController | undefined;
  #last = '';
  #things = '';

  readonly #delay: number;

  constructor(delay = 250) {
    this.#delay = delay;
  }

  ask(body: {
    items: PrintLine[];
    speedId?: string;
    country?: string;
    providerId?: 'delivery' | 'walgreens';
    fulfillmentMode?: 'delivery' | 'pickup';
  }) {
    const key = JSON.stringify(body);
    if (key === this.#last) {
      return;
    }
    this.#last = key;
    this.current = false;
    this.failed = false;
    // Lines are read by their place, so prices never stay beside another line when one comes or goes.
    const things = body.items.map((item) => item.projectId ?? item.assetId).join(',');
    if (things !== this.#things) {
      this.#things = things;
      this.value = undefined;
    }
    clearTimeout(this.#timer);
    this.#controller?.abort();
    if (body.items.length === 0) {
      this.loading = false;
      this.value = undefined;
      return;
    }
    this.#timer = setTimeout(() => void this.#run(body), this.#delay);
  }

  /** Asks again now, for a retry. */
  retry() {
    const body = this.#last ? (JSON.parse(this.#last) as Parameters<QuoteRequest['ask']>[0]) : undefined;
    this.#last = '';
    if (body) {
      this.current = false;
      this.failed = false;
      clearTimeout(this.#timer);
      void this.#run(body);
      this.#last = JSON.stringify(body);
    }
  }

  async #run(body: {
    items: PrintLine[];
    speedId?: string;
    country?: string;
    providerId?: 'delivery' | 'walgreens';
    fulfillmentMode?: 'delivery' | 'pickup';
  }) {
    this.#controller?.abort();
    const controller = new AbortController();
    this.#controller = controller;
    this.loading = true;
    try {
      const quote = await printsApi.quote(body, controller.signal);
      if (!controller.signal.aborted) {
        this.value = quote;
        // a question asked since is still waiting for its own answer
        this.current = JSON.stringify(body) === this.#last;
        this.failed = false;
      }
    } catch {
      if (!controller.signal.aborted) {
        this.failed = true;
      }
    } finally {
      if (this.#controller === controller) {
        this.loading = false;
      }
    }
  }
}
