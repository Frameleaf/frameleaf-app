// ponytail: apart from pets.ts on purpose. That module is in chunks most routes load up front; these
// are only for the review panel, and the bundle budget counts every byte Studio loads.
import { PetSpecies, type PetCandidateResponseDto } from '@frameleaf/sdk';

/**
 * FL-1880: recognition finds each animal, so a proposal's region is one animal; a proposal from the
 * whole-photo reading (a species the detector does not know, an older worker) covers the photo.
 */
type CandidateRegion = Pick<
  PetCandidateResponseDto,
  'boundingBoxX1' | 'boundingBoxY1' | 'boundingBoxX2' | 'boundingBoxY2' | 'imageWidth' | 'imageHeight'
>;

export const candidatePlacesAnimal = (c: CandidateRegion): boolean =>
  c.imageWidth > 0 &&
  c.imageHeight > 0 &&
  c.boundingBoxX2 > c.boundingBoxX1 &&
  c.boundingBoxY2 > c.boundingBoxY1 &&
  (c.boundingBoxX2 - c.boundingBoxX1) * (c.boundingBoxY2 - c.boundingBoxY1) < 0.95 * c.imageWidth * c.imageHeight;

const percent = (value: number) => `${Math.round(value * 10_000) / 100}%`;

/** Where the animal is on its photo, as CSS for an outline laid over the photo. */
export const animalOutline = (c: CandidateRegion) => ({
  left: percent(c.boundingBoxX1 / c.imageWidth),
  top: percent(c.boundingBoxY1 / c.imageHeight),
  width: percent((c.boundingBoxX2 - c.boundingBoxX1) / c.imageWidth),
  height: percent((c.boundingBoxY2 - c.boundingBoxY1) / c.imageHeight),
});

/**
 * The animal alone: the photo as a CSS background placed so a `size` px square shows a square cut
 * from the animal's region, towards the head for a dog or cat (the same bias as `petThumbnailFocus`).
 */
export const animalCrop = (c: CandidateRegion, size: number, species?: string | null) => {
  const width = c.boundingBoxX2 - c.boundingBoxX1;
  const height = c.boundingBoxY2 - c.boundingBoxY1;
  const side = Math.min(width, height);
  const high = species === PetSpecies.Dog || species === PetSpecies.Cat ? 0.2 : 0.5;
  const scale = size / side;
  const px = (value: number) => `${Math.round(value * scale * 100) / 100}px`;
  return {
    backgroundSize: `${px(c.imageWidth)} ${px(c.imageHeight)}`,
    backgroundPosition: `${px(-(c.boundingBoxX1 + (width - side) / 2))} ${px(-(c.boundingBoxY1 + (height - side) * high))}`,
  };
};
