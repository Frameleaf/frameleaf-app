import { getAssetInfo } from '@frameleaf/sdk';
import { throttle } from 'lodash-es';
import type { Unsubscriber } from 'svelte/store';
import { authManager } from '$lib/managers/auth-manager.svelte';
import type { TimelineManager } from '$lib/managers/timeline-manager/timeline-manager.svelte';
import type { PendingChange, TimelineAsset } from '$lib/managers/timeline-manager/types';
import { websocketEvents, type AssetLocalEffectsV1 } from '$lib/stores/websocket';
import { toTimelineAsset } from '$lib/utils/timeline-util';

/** Above this threshold, restores refresh the timeline instead of fetching each asset individually. */
export const RESTORE_FETCH_LIMIT = 25;

const LIVE_BATCH_THROTTLE_MS = 2500;
const SEQUENCE_PATTERN = /^[1-9][0-9]{0,18}$/;
const MAX_LOCAL_EFFECT_ASSETS = 100;

type QueuedAssetChange = {
  generation: number;
  change: PendingChange;
};

export class WebsocketSupport {
  #pending = new Map<string, QueuedAssetChange>();
  #assetGenerations = new Map<string, number>();
  #streamSequences = new Map<string, bigint>();
  #connectionGeneration = 0;
  #unsubscribers: Unsubscriber[] = [];
  #manager: TimelineManager;

  #flushPending = throttle(() => {
    const added: TimelineAsset[] = [];
    const updated: TimelineAsset[] = [];
    const removed: string[] = [];

    for (const [id, { generation, change }] of this.#pending) {
      if (this.#assetGenerations.get(id) !== generation) {
        continue;
      }
      if (change.type === 'add') {
        added.push(...change.values);
      } else if (change.type === 'update') {
        updated.push(...change.values);
      } else {
        removed.push(...change.values);
      }
    }

    if (added.length > 0) {
      this.#manager.upsertAssetsFromLiveEvent(added);
    }
    if (updated.length > 0) {
      this.#manager.upsertAssetsFromLiveEvent(updated);
    }
    if (removed.length > 0) {
      this.#manager.removeAssets(removed);
    }

    this.#pending.clear();
  }, LIVE_BATCH_THROTTLE_MS);

  constructor(timelineManager: TimelineManager) {
    this.#manager = timelineManager;
  }

  connectWebsocketEvents(): void {
    this.#unsubscribers.push(
      websocketEvents.on('on_upload_success', (asset) => {
        this.#enqueue({ type: 'add', values: [toTimelineAsset(asset)] });
      }),
      websocketEvents.on('on_asset_update', (asset) => {
        this.#enqueue({ type: 'update', values: [toTimelineAsset(asset)] });
      }),
      websocketEvents.on('on_asset_trash', (ids) => {
        this.#enqueue({ type: 'trash', values: ids });
      }),
      websocketEvents.on('on_asset_delete', (id: string) => {
        this.#enqueue({ type: 'delete', values: [id] });
      }),
      websocketEvents.on('on_asset_hidden', (id: string) => {
        this.#enqueue({ type: 'delete', values: [id] });
      }),
      websocketEvents.on('on_asset_restore', (ids) => {
        void this.#handleRestore(ids);
      }),
      websocketEvents.on('AssetLocalEffectsV1', (bundle) => {
        void this.#handleLocalEffects(bundle);
      }),
    );
  }

  disconnectWebsocketEvents(): void {
    for (const unsubscribe of this.#unsubscribers) {
      unsubscribe();
    }
    this.#unsubscribers = [];
    this.#connectionGeneration++;
    this.#flushPending.cancel();
    this.#pending.clear();
    this.#assetGenerations.clear();
    this.#streamSequences.clear();
  }

  #bumpAssetGeneration(id: string): number {
    this.#manager.invalidateLiveProjection();
    const generation = (this.#assetGenerations.get(id) ?? 0) + 1;
    this.#assetGenerations.set(id, generation);
    this.#pending.delete(id);
    return generation;
  }

  #enqueue(change: PendingChange): void {
    if (change.type === 'add' || change.type === 'update') {
      for (const asset of change.values) {
        const generation = this.#bumpAssetGeneration(asset.id);
        this.#pending.set(asset.id, { generation, change: { type: change.type, values: [asset] } });
      }
    } else {
      for (const id of change.values) {
        const generation = this.#bumpAssetGeneration(id);
        this.#pending.set(id, { generation, change: { type: change.type, values: [id] } });
      }
    }
    this.#flushPending();
  }

  async #handleRestore(ids: string[]): Promise<void> {
    if (ids.length === 0) {
      return;
    }

    if (ids.length > RESTORE_FETCH_LIMIT) {
      for (const id of ids) {
        this.#bumpAssetGeneration(id);
      }
      await this.#manager.refresh();
      return;
    }

    const connection = this.#connectionGeneration;
    const targets = ids.map((id) => ({ id, generation: this.#bumpAssetGeneration(id) }));

    await Promise.all(
      targets.map(async ({ id, generation }) => {
        const asset = await getAssetInfo({ ...authManager.params, id }).catch(() => undefined);
        if (connection !== this.#connectionGeneration || this.#assetGenerations.get(id) !== generation) {
          return;
        }
        if (asset && !asset.isTrashed) {
          this.#pending.set(id, { generation, change: { type: 'add', values: [toTimelineAsset(asset)] } });
          this.#flushPending();
        }
      }),
    );
  }

  async #handleLocalEffects(bundle: AssetLocalEffectsV1): Promise<void> {
    if (
      !SEQUENCE_PATTERN.test(bundle.sequence) ||
      !bundle.streamEpoch ||
      bundle.assetIds.length > MAX_LOCAL_EFFECT_ASSETS
    ) {
      return;
    }

    const sequence = BigInt(bundle.sequence);
    const connection = this.#connectionGeneration;
    const targets: Array<{ id: string; key: string; generation: number }> = [];

    for (const id of new Set(bundle.assetIds)) {
      const key = `${bundle.streamEpoch}:${id}`;
      if ((this.#streamSequences.get(key) ?? 0n) >= sequence) {
        continue;
      }
      this.#streamSequences.set(key, sequence);
      targets.push({ id, key, generation: this.#bumpAssetGeneration(id) });
    }

    if (targets.length > RESTORE_FETCH_LIMIT) {
      await this.#manager.refresh();
      return;
    }

    await Promise.all(
      targets.map(async ({ id, key, generation }) => {
        const asset = await getAssetInfo({ ...authManager.params, id }).catch(() => undefined);
        if (
          connection !== this.#connectionGeneration ||
          this.#streamSequences.get(key) !== sequence ||
          this.#assetGenerations.get(id) !== generation
        ) {
          return;
        }
        const change: PendingChange =
          asset && !asset.isTrashed
            ? { type: 'update', values: [toTimelineAsset(asset)] }
            : { type: 'trash', values: [id] };
        this.#pending.set(id, { generation, change });
        this.#flushPending();
      }),
    );
  }
}
