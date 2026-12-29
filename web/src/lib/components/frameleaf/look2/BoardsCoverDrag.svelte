<script lang="ts">
  import { holdsPhotos } from '$lib/frameleaf/photo-drag';

  /**
   * Covers on the page (`data-board-cover`) are dragged and dropped on like their rows in the sidebar, whose own
   * handlers do the work: this only finds the cover under the pointer and marks it.
   */
  let {
    dragId = $bindable(null),
    accepts,
    takes,
    onMove,
    onItemsOver,
    onItemsOut,
    onItems,
  }: {
    /** The collection being moved, from here or from the sidebar. */
    dragId: string | null;
    /** Whether the held collection may go inside this one. */
    accepts: (id: string) => boolean;
    /** Whether the held photos and links may go into this one. */
    takes: (id: string) => boolean;
    onMove: (id: string) => void;
    onItemsOver: (event: DragEvent) => void;
    /** They are over no cover any more. */
    onItemsOut: () => void;
    onItems: (event: DragEvent) => void;
  } = $props();

  let marked: HTMLElement | undefined;
  let isOver = false;
  const coverOf = (event: DragEvent) =>
    event.target instanceof Element
      ? (event.target.closest<HTMLElement>('[data-board-cover]') ?? undefined)
      : undefined;
  const mark = (cover: HTMLElement | undefined) => {
    if (marked !== cover) {
      delete marked?.dataset.land;
      marked = cover;
    }
    if (cover) {
      cover.dataset.land = '';
    }
  };

  const leave = () => {
    mark(undefined);
    if (isOver) {
      isOver = false;
      onItemsOut();
    }
  };

  const start = (event: DragEvent) => {
    const id = coverOf(event)?.dataset.albumId;
    if (!id || !event.dataTransfer) {
      return;
    }
    event.dataTransfer.setData('text/plain', id);
    event.dataTransfer.effectAllowed = 'move';
    dragId = id;
  };
  const over = (event: DragEvent) => {
    const cover = coverOf(event);
    const id = cover?.dataset.albumId;
    if (id && dragId) {
      const isAccepted = accepts(id);
      if (isAccepted) {
        event.preventDefault();
      }
      mark(isAccepted ? cover : undefined);
    } else if (id && holdsPhotos()) {
      isOver = true;
      onItemsOver(event);
      mark(takes(id) ? cover : undefined);
    } else {
      leave();
    }
  };
  const land = (event: DragEvent) => {
    const id = coverOf(event)?.dataset.albumId;
    mark(undefined);
    if (id && dragId) {
      event.preventDefault();
      onMove(id);
    } else if (id && holdsPhotos()) {
      onItems(event);
    }
  };
  const end = () => {
    leave();
    dragId = null;
  };
</script>

<svelte:document ondragstart={start} ondragover={over} ondrop={land} ondragend={end} />
