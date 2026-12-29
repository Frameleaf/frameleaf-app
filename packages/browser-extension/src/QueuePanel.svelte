<script lang="ts">
  import { onMount, tick } from "svelte";
  import Icon from "./Icon.svelte";
  import { collectionPath, type CollectionChoice } from "./collections";
  import { receiptLink } from "./receipt-link";
  import {
    sendRequest,
    watchConnection,
    type QueueItem,
    type QueueProgress,
  } from "./platform";
  let {
    collections = [],
    unfinished = $bindable(0),
    items = $bindable([]),
  }: {
    collections?: CollectionChoice[];
    unfinished?: number;
    /** The listed items, so the sheet can show how its own capture went. */
    items?: QueueItem[];
  } = $props();
  const uid = Math.random().toString(36).slice(2);
  const empty: QueueProgress = { items: [], unfinished: 0, hasMore: false };
  let queue = $state<QueueProgress>(empty);
  let origin = $state("");
  let error = $state("");
  let action = $state<string | null>(null);
  let now = $state(Date.now());
  let epoch = 0;
  let disposed = false;
  let reading = false;
  let refreshAgain = false;
  $effect(() => {
    unfinished = queue.unfinished;
    items = queue.items;
  });
  async function refresh() {
    if (disposed) return;
    if (reading) {
      refreshAgain = true;
      return;
    }
    reading = true;
    refreshAgain = false;
    const version = ++epoch;
    try {
      const reply = await sendRequest({ type: "queue" });
      if (disposed || version !== epoch) return;
      now = Date.now();
      if (!reply.ok) {
        queue = empty;
        error = reply.error;
        return;
      }
      // A paused connection still lists its waiting items, read-only.
      queue = reply.connection ? (reply.queue ?? empty) : empty;
      origin = reply.connection?.binding.origin ?? "";
      error = queue.error ?? "";
    } catch {
      if (!disposed && version === epoch) {
        queue = empty;
        error =
          "Could not read the saving list. Reopen the extension to try again.";
      }
    } finally {
      reading = false;
      if (refreshAgain && !disposed) {
        refreshAgain = false;
        void refresh();
      }
    }
  }
  onMount(() => {
    disposed = false;
    void refresh();
    const timer = setInterval(() => void refresh(), 1000);
    const stop = watchConnection(() => {
      epoch++;
      queue = empty;
      void refresh();
    });
    return () => {
      disposed = true;
      epoch++;
      clearInterval(timer);
      stop();
    };
  });
  async function change(type: "retry-capture" | "cancel-capture", id: string) {
    epoch++;
    action = id;
    error = "";
    try {
      const reply = await sendRequest({ type, id });
      if (!reply.ok) error = reply.error;
      else await refresh();
    } catch {
      error = "Could not change this item. It stays in your saving list.";
    } finally {
      action = null;
      // the item moved to another group with new buttons: the keyboard goes with it
      await tick();
      if (document.activeElement === document.body)
        document.getElementById(`queue-${uid}-${id}`)?.focus();
    }
  }
  const collectionName = (id: string) =>
    collectionPath(collections, id).at(-1) ?? "your collection";
  const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  function ago(time: number) {
    const minutes = Math.round((time - now) / 60_000);
    if (Math.abs(minutes) < 1)
      return time - now > 5000 ? "in a moment" : "just now";
    if (Math.abs(minutes) < 60) return relative.format(minutes, "minute");
    const hours = Math.round(minutes / 60);
    if (Math.abs(hours) < 24) return relative.format(hours, "hour");
    return relative.format(Math.round(hours / 24), "day");
  }
  const percent = (item: QueueItem) =>
    item.total
      ? Math.min(100, Math.round((item.offset / item.total) * 100))
      : 0;
  const scheduled = (item: QueueItem) =>
    item.state === "queued" && !!item.retryAt && item.retryAt > now;
  function tone(item: QueueItem) {
    if (item.state === "needs-attention" || item.state === "failed")
      return "attention";
    return item.state;
  }
  /**
   * What needs you first, then what is moving, then what is done. A retry that happens by itself is
   * still moving, as the toolbar badge counts it.
   */
  function group(item: QueueItem) {
    if (["saved", "duplicate", "cancelled"].includes(item.state)) return "Done";
    if (item.cancelling) return "Saving";
    return tone(item) === "attention" ? "Needs You" : "Saving";
  }
  const groups = $derived(
    ["Needs You", "Saving", "Done"]
      .map((name) => ({
        name,
        items: queue.items.filter((item) => group(item) === name),
      }))
      .filter(({ items }) => items.length > 0),
  );
</script>

<section aria-label="Saving and saved" class="capture-queue">
  <div aria-live="polite">
    {#if !queue.items.length && !error}<div class="center queue-empty">
        <Icon name="trayFull" size={32} />
        <h3>Nothing is saving right now</h3>
        <p>What you save shows here until it’s done.</p>
      </div>{/if}
    <div class="queue-groups">
      {#each groups as { name, items: listed } (name)}
        <section class="queue-group" aria-labelledby={`queue-${uid}-${name.replace(" ", "-")}`}>
          <h3 id={`queue-${uid}-${name.replace(" ", "-")}`}>{name}</h3>
          <ul class="queue-list">
            {#each listed as item (item.id)}
              {@const link = receiptLink(origin, item)}
              <li
                id={`queue-${uid}-${item.id}`}
                class={tone(item)}
                tabindex="-1"
              >
                <span class="queue-thumb" aria-hidden="true"
                  ><Icon
                    name={item.kind === "link"
                      ? "linkVariant"
                      : item.kind === "media"
                        ? "download"
                        : item.kind === "subscription"
                          ? "rss"
                          : "imageOutline"}
                    size={18}
                  /></span
                >
                <span class="queue-text">
                  <strong class="queue-name">{item.label}</strong>
                  <small class="queue-state">
                    {#if item.cancelling}
                      Cancelling… waiting for your server to confirm.
                    {:else if item.detail}
                      {item.detail}{#if item.state === "saved" || item.state === "failed"}<span
                          >{` · ${ago(item.updatedAt)}`}</span
                        >{/if}
                    {:else if item.state === "uploading"}
                      Saving, {percent(item)}%
                    {:else if item.state === "committing"}
                      Saving, finishing
                    {:else if scheduled(item)}
                      {item.error
                        ? `${item.error} Trying again ${ago(item.retryAt!)}.`
                        : `Trying again ${ago(item.retryAt!)}`}
                    {:else if item.state === "queued"}
                      Waiting for your server
                    {:else if item.state === "needs-attention"}
                      {item.error ?? "Check this item."}
                    {:else if item.state === "failed"}
                      Couldn’t save. {item.error ?? "Your server refused it."}
                    {:else if item.state === "saved"}
                      Saved to {collectionName(item.albumId)}, {ago(
                        item.updatedAt,
                      )}
                    {:else if item.state === "duplicate"}
                      Already in your library, added to {collectionName(
                        item.albumId,
                      )}
                    {:else}
                      Cancelled, nothing was saved
                    {/if}
                  </small>
                  {#if item.state === "uploading" && item.total}<progress
                      max="100"
                      value={percent(item)}
                      aria-label={`Saving ${item.label}`}
                    ></progress>{/if}
                </span>
                <span class="queue-actions">
                  {#if link}<a
                      class="button small icon-only"
                      href={link}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={`Open ${item.label} in Frameleaf`}
                      title="Open in Frameleaf"><Icon name="openInNew" /></a
                    >{/if}
                  {#if item.canRetry}<button
                      type="button"
                      class="small"
                      disabled={!!action}
                      onclick={() => void change("retry-capture", item.id)}
                      >{item.kind === "media"
                        ? "Try again"
                        : "Retry now"}</button
                    >{/if}
                  {#if item.canCancel}<button
                      type="button"
                      class="small"
                      disabled={!!action}
                      aria-label={`${item.kind === "media" && item.state === "uploading" ? "Stop" : "Cancel"} ${item.label}`}
                      onclick={() => void change("cancel-capture", item.id)}
                      >{item.kind === "media" && item.state === "uploading"
                        ? "Stop"
                        : "Cancel"}</button
                    >{/if}
                </span>
              </li>
            {/each}
          </ul>
        </section>
      {/each}
    </div>
    {#if queue.hasMore}<p class="hint">
        Showing the first 100 waiting items. More appear as these finish.
      </p>{/if}
  </div>
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  {#if queue.items.some((item) => item.kind === "media" || item.kind === "subscription")}
    <p class="hint">
      Downloads are done by your Library, not this browser, so nothing large is
      kept here.
    </p>
  {/if}
  <p class="hint">
    Saving keeps going if you close this window or the browser. Finished items
    are listed for a while, then tidied away.
  </p>
</section>
