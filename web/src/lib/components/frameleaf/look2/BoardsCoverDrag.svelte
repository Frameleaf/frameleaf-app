<script lang="ts">
  import { holdsPhotos } from '$lib/frameleaf/photo-drag';

  /**
   * Covers on the page (`data-board-cover`) are dragged and dropped on like their rows in the sidebar, whose own
   * handlers do the work: this only finds the cover under the pointer and marks it.
   */
  let {
    dragId = $bindable(null),
    accepts,
    onMove,
    onItemsOver,
    onItems,
  }: {
    /** The collection being moved, from here or from the sidebar. */
    dragId: string | null;
    /** Whether the held collection may go inside this one. */
    accepts: (id: string) => boolean;
    onMove: (id: string) => void;
    onItemsOver: (event: DragEvent) => void;
    onItems: (event: DragEvent) => void;
  } = $props();

  let marked: HTMLElement | undefined;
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
      const takes = accepts(id);
      if (takes) {
        event.preventDefault();
      }
      mark(takes ? cover : undefined);
    } else if (id && holdsPhotos()) {
      onItemsOver(event);
      mark(event.dataTransfer?.dropEffect === 'copy' ? cover : undefined);
    } else {
      mark(undefined);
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
    mark(undefined);
    dragId = null;
  };
</script>

<svelte:document ondragstart={start} ondragover={over} ondrop={land} ondragend={end} />
