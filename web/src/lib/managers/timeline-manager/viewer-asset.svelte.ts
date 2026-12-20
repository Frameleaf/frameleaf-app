import type { CommonPosition } from '$lib/utils/layout-utils';
import type { TimelineMonth } from './timeline-month.svelte';
import type { TimelineAsset } from './types';

type FlowHost = {
  month: TimelineMonth;
  owner: TimelineMonth;
};

const positionsMatch = (a: CommonPosition | undefined, b: CommonPosition | undefined): boolean =>
  a === b ||
  (Boolean(a && b) && a!.top === b!.top && a!.left === b!.left && a!.width === b!.width && a!.height === b!.height);

export class ViewerAsset {
  #position: CommonPosition | undefined = $state.raw();
  #host: FlowHost | undefined = $state.raw();
  asset: TimelineAsset = $state() as TimelineAsset;
  id: string = $derived(this.asset.id);

  constructor(asset: TimelineAsset) {
    this.asset = asset;
  }

  /**
   * Position relative to the first row of the asset's own month. Tiles laid out inside a
   * later month's continuous flow are translated back into their owner month's coordinate
   * space so scrolling, anchoring, and viewport culling stay uniform.
   */
  get position(): CommonPosition | undefined {
    const pos = this.#position;
    const host = this.#host;
    if (!pos || !host) {
      return pos;
    }
    const deltaTop = host.month.top + host.month.groupHeaderHeight - (host.owner.top + host.owner.groupHeaderHeight);
    return { ...pos, top: pos.top + deltaTop };
  }

  set position(next: CommonPosition | undefined) {
    if (!this.#host && positionsMatch(this.#position, next)) {
      return;
    }
    this.#position = next;
    this.#host = undefined;
  }

  /** Host month rendering this tile when carried across a month flow boundary. */
  get flowHost(): TimelineMonth | undefined {
    return this.#host?.month;
  }

  /** Coordinates relative to the host month's first row when carried in a flow. */
  get flowPosition(): CommonPosition | undefined {
    return this.#host ? this.#position : undefined;
  }

  /** Places this tile in a later host month's flow using coordinates relative to `host`. */
  placeInFlow(host: TimelineMonth, owner: TimelineMonth, position: CommonPosition): void {
    if (this.#host?.month === host && this.#host.owner === owner && positionsMatch(this.#position, position)) {
      return;
    }
    this.#position = position;
    this.#host = { month: host, owner };
  }
}
