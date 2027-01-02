import type { DesignArea, DesignStore, StoreProduct } from '$lib/frameleaf/prints/design-store';

/** A small print store for specs. */
export const areaFixture = (extra: Partial<DesignArea> = {}): DesignArea => ({
  id: 'front',
  widthMm: 200,
  heightMm: 250,
  bleedMm: 4,
  safeMm: 4,
  shape: 'rect',
  pages: 1,
  ...extra,
});

const product = (extra: Partial<StoreProduct> & Pick<StoreProduct, 'id'>): StoreProduct => ({
  name: extra.id,
  blurb: '',
  category: 'prints',
  designer: 'flat',
  fileKind: 'jpeg',
  canTurn: true,
  options: [],
  variants: [],
  pictures: [],
  ...extra,
});
const variant = (id: string, options: Record<string, string>, price: number, extra = {}) => ({
  id,
  options,
  price,
  minQuantity: 1,
  areas: [areaFixture()],
  pictureId: null,
  ...extra,
});

export const storeFixture = (extra: Partial<DesignStore> = {}): DesignStore => ({
  countryCode: 'CA',
  currency: 'CAD',
  unitSystem: 'dual',
  countries: [
    { code: 'CA', name: 'Canada', currency: 'CAD', unitSystem: 'dual', pickupAvailable: false },
    { code: 'DE', name: 'Germany', currency: 'EUR', unitSystem: 'metric', pickupAvailable: false },
  ],
  categories: [
    { id: 'prints', name: 'Prints' },
    { id: 'wall', name: 'Wall art' },
    { id: 'mugs', name: 'Mugs and drinkware' },
  ],
  products: [
    product({
      id: 'canvas',
      name: 'Canvas print',
      blurb: 'Stretched on a wooden frame.',
      category: 'wall',
      options: [
        {
          id: 'size',
          label: 'Size',
          values: [
            { id: '40x60', label: '40 × 60 cm', imperialLabel: '16 × 24 in' },
            { id: '60x90', label: '60 × 90 cm', imperialLabel: '24 × 36 in' },
          ],
        },
      ],
      variants: [
        variant('canvas-40x60', { size: '40x60' }, 6500, { areas: [areaFixture({ widthMm: 400, heightMm: 600 })] }),
        variant('canvas-60x90', { size: '60x90' }, 9900, { areas: [areaFixture({ widthMm: 600, heightMm: 900 })] }),
      ],
    }),
    product({
      id: 'mug',
      name: 'Photo mug',
      category: 'mugs',
      designer: 'wrap',
      canTurn: false,
      options: [
        {
          id: 'size',
          label: 'Size',
          values: [
            { id: '11', label: '325 ml', imperialLabel: '11 oz' },
            { id: '15', label: '440 ml', imperialLabel: '15 oz' },
          ],
        },
        {
          id: 'colour',
          label: 'Colour',
          values: [
            { id: 'white', label: 'White', hex: '#ffffff' },
            { id: 'blue', label: 'Blue', hex: '#1f4e9c' },
          ],
        },
      ],
      variants: [
        variant('mug-11-white', { size: '11', colour: 'white' }, 1500, {
          areas: [areaFixture({ id: 'wrap', widthMm: 230, heightMm: 95 })],
        }),
        variant('mug-11-blue', { size: '11', colour: 'blue' }, 1700, {
          areas: [areaFixture({ id: 'wrap', widthMm: 230, heightMm: 95 })],
        }),
        variant('mug-15-white', { size: '15', colour: 'white' }, 1900, {
          areas: [areaFixture({ id: 'wrap', widthMm: 230, heightMm: 110 })],
        }),
      ],
    }),
    product({
      id: 'prints',
      name: 'Photo prints',
      category: 'prints',
      options: [
        {
          id: 'size',
          label: 'Size',
          values: [{ id: '20x25', label: '20 × 25 cm', imperialLabel: '8 × 10 in' }],
        },
      ],
      variants: [variant('prints-20x25', { size: '20x25' }, 400)],
    }),
  ],
  ...extra,
});
