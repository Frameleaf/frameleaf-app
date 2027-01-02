import {
  chosenVariant,
  fromPrice,
  orderedCategories,
  pickOption,
  searchProducts,
  valueLabel,
  type StoreProduct,
} from './design-store';
import { storeFixture } from './design-store.fixture';

describe('the print store', () => {
  const store = storeFixture();
  const mug = store.products.find(({ id }) => id === 'mug') as StoreProduct;

  it('keeps Cloud’s order of categories, and leaves out empty ones', () => {
    const categories = [{ id: 'pets', name: 'Pets' }, ...store.categories];
    expect(orderedCategories({ ...store, categories }).map(({ id }) => id)).toEqual(['prints', 'wall', 'mugs']);
  });

  it('finds the lowest price, and says whether there is more than one', () => {
    expect(fromPrice(mug)).toEqual({ price: 1500, varies: true });
    expect(fromPrice({ ...mug, variants: mug.variants.slice(0, 1) })).toEqual({ price: 1500, varies: false });
  });

  it('shows inches first where people use them, and the other unit beside it', () => {
    const size = { id: '60x90', label: '60 × 90 cm', imperialLabel: '24 × 36 in' };
    expect(valueLabel(size, 'imperial')).toEqual(['24 × 36 in', '60 × 90 cm']);
    expect(valueLabel(size, 'dual')).toEqual(['24 × 36 in', '60 × 90 cm']);
    expect(valueLabel(size, 'metric')).toEqual(['60 × 90 cm', '24 × 36 in']);
    expect(valueLabel({ id: 'm', label: 'M' }, 'metric')).toEqual(['M']);
  });

  it('keeps the other choices when one changes, unless they are not made together', () => {
    const white11 = chosenVariant(mug, 'mug-11-white');
    expect(white11.id).toBe('mug-11-white');
    expect(pickOption(mug, white11, 'size', '15').id).toBe('mug-15-white');
    expect(pickOption(mug, chosenVariant(mug, 'mug-11-blue'), 'size', '15').id).toBe('mug-15-white');
    expect(chosenVariant(mug, 'gone').id).toBe('mug-11-white');
  });

  it('searches names, descriptions and categories, and sorts by price', () => {
    const ids = (query: string, sort: 'pop' | 'low' | 'high' = 'pop') =>
      searchProducts(store, query, sort).map(({ id }) => id);
    expect(ids('MUG')).toEqual(['mug']);
    expect(ids('wall art')).toEqual(['canvas']);
    expect(ids('', 'low')).toEqual(['prints', 'mug', 'canvas']);
    expect(ids('', 'high')).toEqual(['canvas', 'mug', 'prints']);
    expect(ids('nothing')).toEqual([]);
  });
});
