import { describe, expect, it } from 'vitest';
import { emptyFilterPanelOptions } from '$lib/frameleaf/search-options';
import { labelOptions } from '$lib/frameleaf/search-words';

describe('labelOptions (FL-2484)', () => {
  it('names people and pets without a name in words, never by their id', () => {
    const { nameFor } = labelOptions(
      ((key: string) => key) as never,
      'en',
      {
        ...emptyFilterPanelOptions(),
        people: [
          { id: 'p1', name: '' },
          { id: 'p2', name: 'Jamie' },
        ],
      } as never,
      {},
    );
    expect(nameFor!('personIds', 'p1')).toBe('no_name');
    expect(nameFor!('personIds', 'p2')).toBe('Jamie');
    expect(nameFor!('personIds', 'not-listed')).toBe('no_name');
    expect(nameFor!('petIds', 'x')).toBe('frameleaf_pets_unnamed');
    expect(nameFor!('city', 'Banff')).toBeUndefined();
  });
});
