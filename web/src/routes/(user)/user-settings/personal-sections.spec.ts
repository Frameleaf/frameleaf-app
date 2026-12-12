import type { MessageFormatter } from 'svelte-i18n';
import { personalSections } from './personal-sections';

describe('personalSections', () => {
  // FL-2053: Library care → Things to fix → Open re-rendered the overview for a member, whose section list lacked it.
  it('gives every account Things to fix', () => {
    const keys = personalSections(((key: string) => key) as MessageFormatter, { oauth: false }).map(({ key }) => key);
    expect(keys).toContain('repair');
  });
});
