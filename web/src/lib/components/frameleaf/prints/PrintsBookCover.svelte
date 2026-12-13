<script lang="ts">
  import type { BookDocument } from '$lib/frameleaf/prints/api';
  import type { PrintPhoto } from '$lib/frameleaf/prints/photos';

  /** The book's cover (mock `Cover`): its photo and title; a hard cover shows a spine. */
  let {
    book,
    photo,
    shape,
    small = false,
  }: { book: BookDocument; photo: PrintPhoto | undefined; shape: number; small?: boolean } = $props();
</script>

<div
  class="pb-cover"
  class:is-soft={book.cover === 'soft'}
  class:is-hard={book.cover === 'hard'}
  class:is-small={small}
  style:aspect-ratio={String(shape)}
>
  {#if photo}<img src={small ? photo.thumb : photo.image} alt="" />{/if}
  <b>{book.title}</b>
</div>
