<script lang="ts">
  import { normalizedFaceBox } from '$lib/frameleaf/people';
  import type { PeopleRow } from '$lib/frameleaf/people-rows';
  import { petThumbnailFocus } from '$lib/frameleaf/pets';
  import { getAssetMediaUrl, getPeopleThumbnailUrl } from '$lib/utils';
  import { AssetMediaSize, getFaces, getPerson } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiAccountOutline, mdiPawOutline } from '@mdi/js';

  /**
   * A person's or pet's picture, filling whatever shape it is given. `large` draws a person from their featured photo,
   * because the face thumbnail is only 250px across; the server names that photo only when it may be shown here.
   */
  let { row, large = false }: { row: PeopleRow; large?: boolean } = $props();

  const src = $derived(
    row.person
      ? getPeopleThumbnailUrl(row.person)
      : row.pet?.featuredAssetId
        ? getAssetMediaUrl({
            id: row.pet.featuredAssetId,
            size: large ? AssetMediaSize.Preview : AssetMediaSize.Thumbnail,
            cacheKey: row.pet.updatedAt,
          })
        : '',
  );
  let failed = $state<string>();
  let portrait = $state.raw<{ of: string; style: string }>();

  $effect(() => {
    const personId = large ? row.person?.id : undefined;
    const of = src;
    if (!personId || portrait?.of === of) {
      return;
    }
    let current = true;
    void (async () => {
      try {
        const { featuredAssetId } = await getPerson({ id: personId });
        const face =
          featuredAssetId && (await getFaces({ id: featuredAssetId })).find(({ person }) => person?.id === personId);
        const box = face && normalizedFaceBox(face);
        if (!box || !face) {
          return;
        }
        const photo = getAssetMediaUrl({ id: featuredAssetId, size: AssetMediaSize.Preview });
        const picture = new Image();
        picture.src = photo;
        await picture.decode();
        if (current) {
          // The face takes under half the width, and the photo always covers a tile 15 wide and 16 high.
          const shape = face.imageWidth / face.imageHeight;
          const across = Math.max(1, (shape * 16) / 15, 0.45 / box.width);
          const down = ((across / shape) * 15) / 16;
          const at = (middle: number, scale: number, to: number) =>
            scale <= 1 ? 50 : Math.max(0, Math.min(1, (middle * scale - to) / (scale - 1))) * 100;
          const x = at(box.x + box.width / 2, across, 0.5);
          const y = at(box.y + box.height / 2, down, 0.42);
          portrait = {
            of,
            style: `background-image:url("${photo}");background-size:${across * 100}% auto;background-position:${x}% ${y}%`,
          };
        }
      } catch {
        // The face thumbnail stays.
      }
    })();
    return () => {
      current = false;
    };
  });
</script>

{#if portrait && portrait.of === src}
  <span class="fl2-pp-crop" style={portrait.style}></span>
{:else if src && failed !== src}
  <img
    {src}
    alt=""
    loading="lazy"
    draggable="false"
    style:object-position={row.pet ? petThumbnailFocus(row.pet.species) : undefined}
    onerror={() => (failed = src)}
  />
{:else}
  <span class="fl2-pp-blank"
    ><Icon icon={row.pet ? mdiPawOutline : mdiAccountOutline} size="26" aria-hidden={true} /></span
  >
{/if}
