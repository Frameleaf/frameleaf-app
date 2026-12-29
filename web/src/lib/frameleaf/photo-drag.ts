/**
 * Photos dragged out of a grid onto an album in the sidebar, which adds them to it. The ids travel here, not in
 * the drag's data: a page may read that only on drop, and the album rows must know what is over them before.
 */
let selection: (() => string[] | undefined) | undefined;
let refused: (() => void) | undefined;
/** Files what the grid holds besides photos (Boards' saved links) into an album. */
let filer: ((keys: string[], albumId: string) => Promise<void>) | undefined;
let dragged: string[] | null = null;
/** A month or a year being dragged: what is in it is asked for only when it lands on an album. */
let period: (() => Promise<string[]>) | null = null;

/** For styles: the page is told a moment after the drag starts, so nothing changes under the pointer first. */
const tellPage = () => setTimeout(() => holdsPhotos() && (document.documentElement.dataset.photosHeld = ''), 0);

/** The grid on screen says what is selected; returns its undo, for when it leaves. */
export const providePhotoSelection = (
  get: () => string[] | undefined,
  onRefused?: () => void,
  file?: (keys: string[], albumId: string) => Promise<void>,
) => {
  selection = get;
  refused = onRefused;
  filer = file;
  return () => {
    if (selection === get) {
      selection = undefined;
      refused = undefined;
      filer = undefined;
    }
  };
};

/** Dragging a selected photo takes the whole selection; any other photo goes alone. */
export const startPhotoDrag = (event: DragEvent, assetId: string) => {
  const selected = selection ? selection() : [];
  if (!selected) {
    // a selection that cannot be listed (every match, not all of them loaded): Add to album takes it whole
    event.preventDefault();
    dragged = null;
    refused?.();
    return;
  }
  dragged = selected.includes(assetId) ? [...selected] : [assetId];
  hold(event, dragged.length);
};

const hold = (event: DragEvent, count: number) => {
  tellPage();
  if (event.dataTransfer) {
    // copy into an album in the sidebar, or move within an album's own order (FL-869)
    event.dataTransfer.effectAllowed = 'copyMove';
    // a type of its own: a browser needs some data to start a drag, and text would be typed into a field it lands on
    event.dataTransfer.setData('application/x-frameleaf-photos', String(count));
  }
};

/** Dragging a whole month or year (its card) takes everything in it. */
export const startPeriodDrag = (event: DragEvent, count: number, load: () => Promise<string[]>) => {
  period = load;
  hold(event, count);
};

export const endPhotoDrag = () => {
  dragged = null;
  period = null;
  delete document.documentElement.dataset.photosHeld;
};

/** Photos are being dragged, one by one or as a whole period. */
export const holdsPhotos = () => !!dragged || !!period;

/** Everything held, read from the server first for a whole period. */
export const heldPhotos = async (): Promise<string[]> => dragged ?? (await period?.()) ?? [];

/** The grid's own way to put these into an album, when photos alone are not all there is. */
export const heldFiler = (keys: string[]) => (keys.some((key) => key.startsWith('bookmark:')) ? filer : undefined);

export const draggedPhotos = () => dragged;
