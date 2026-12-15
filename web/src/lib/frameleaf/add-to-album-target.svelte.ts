import { goto } from '$app/navigation';
import { page } from '$app/state';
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
    // Set on arrival, when the person did not go elsewhere meanwhile: leaving the Library clears it.
    if (page.url.pathname.endsWith(Route.photos())) {
      this.current = album;
    }
  }

  clear() {
    this.current = undefined;
  }
}

export const addToAlbumTarget = new AddToAlbumTarget();
