import { goto } from '$app/navigation';
import { Route } from '$lib/route';

/**
 * The album "Add photos, Select from library" is adding to (FL-2121). The Library shows its name and the
 * selection bar's "Add to album" button adds straight to it, until the person is done or leaves the Library.
 */
class AddToAlbumTarget {
  current = $state.raw<{ id: string; name: string }>();

  /** Opens the Library to pick photos for this album. */
  async pick(album: { id: string; name: string }) {
    await goto(Route.photos());
    // Set on arrival: leaving the Library clears it.
    this.current = album;
  }

  clear() {
    this.current = undefined;
  }
}

export const addToAlbumTarget = new AddToAlbumTarget();
