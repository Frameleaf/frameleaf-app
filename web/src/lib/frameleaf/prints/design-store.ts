import type { PrintDesignStoreResponseDto } from '@frameleaf/sdk';
import { getBaseUrl } from '@frameleaf/sdk';

/* The print store (FL-2552): products, sizes and prices of one country, as Cloud sends them through this server. */

export type DesignStore = PrintDesignStoreResponseDto;
export type StoreProduct = DesignStore['products'][number];
export type StoreVariant = StoreProduct['variants'][number];
export type StoreValue = StoreProduct['options'][number]['values'][number];
export type DesignArea = StoreVariant['areas'][number];
export type StoreSort = 'pop' | 'low' | 'high';

/** The categories that have something, in Cloud's order, which is the approved one. */
export const orderedCategories = (store: DesignStore) =>
  store.categories.filter(({ id }) => store.products.some(({ category }) => category === id));

export function fromPrice({ variants }: StoreProduct) {
  const prices = variants.map(({ price }) => price);
  const price = Math.min(...prices);
  return { price, varies: Math.max(...prices) > price };
}

/** A choice's name, and the same in the other unit when it has one. */
export const valueLabel = ({ label, imperialLabel }: StoreValue, unitSystem: string): string[] =>
  !imperialLabel || imperialLabel === label
    ? [label]
    : unitSystem === 'metric'
      ? [label, imperialLabel]
      : [imperialLabel, label];

export const chosenVariant = ({ variants }: StoreProduct, id: string | undefined) =>
  variants.find((variant) => variant.id === id) ?? variants[0];

/** The variant after one choice changes: the one that keeps most of the others. */
export function pickOption({ variants }: StoreProduct, now: StoreVariant, option: string, value: string) {
  const same = (variant: StoreVariant) =>
    Object.entries(now.options).filter(([id, was]) => id !== option && variant.options[id] === was).length;
  const made = variants.filter((variant) => variant.options[option] === value);
  return made.sort((a, b) => same(b) - same(a))[0] ?? now;
}

/** The choices of a variant in words: "16 × 24 in, White". */
export const variantLabel = (product: StoreProduct, variant: StoreVariant, unitSystem: string) =>
  product.options
    .flatMap(({ id, values }) => {
      const value = values.find((entry) => entry.id === variant.options[id]);
      return value ? [valueLabel(value, unitSystem)[0]] : [];
    })
    .join(', ');

export function searchProducts(store: DesignStore, query: string, sort: StoreSort, category?: string) {
  const categories = orderedCategories(store);
  const words = query.trim().toLowerCase();
  const found = categories.flatMap(({ id, name }) =>
    store.products.filter(
      (product) =>
        product.category === id &&
        (!category || id === category) &&
        `${product.name} ${product.blurb} ${name}`.toLowerCase().includes(words),
    ),
  );
  const way = { pop: 0, low: 1, high: -1 }[sort];
  return way ? found.sort((a, b) => (fromPrice(a).price - fromPrice(b).price) * way) : found;
}

export const productPictureUrl = (id: string, country: string) =>
  `${getBaseUrl()}/prints/pictures/${encodeURIComponent(id)}?country=${encodeURIComponent(country)}`;
