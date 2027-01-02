import { LookFeature } from '@frameleaf/sdk';
import { commandPageIcon, PAGE_ICONS } from '$lib/frameleaf/page-icons';

describe('page icons', () => {
  it('has one for every page 2.0 can show', () => {
    for (const id of Object.values(LookFeature)) {
      expect(PAGE_ICONS, id).toHaveProperty(id);
    }
  });

  it('finds the icon of a page search offers', () => {
    expect(commandPageIcon('pages:rail:favorites')).toBe('favorites');
    expect(commandPageIcon('pages:primary:pro')).toBe('boards');
    expect(commandPageIcon('pages:sent-out')).toBe('sentOut');
    expect(commandPageIcon('pages:admin:queues')).toBeUndefined();
    expect(commandPageIcon('settings:people')).toBeUndefined();
  });
});
