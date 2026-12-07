import { render } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import type { WorkflowDraft } from '$lib/frameleaf/workflows';
import { emptyDraft } from '$lib/frameleaf/workflows';
import en from '../../../../../../i18n/en.json';
import AutomationConditions from './AutomationConditions.svelte';

vi.mock('$lib/managers/plugin-manager.svelte', () => ({
  pluginManager: { methods: [], triggers: [], eventTriggers: [], ready: () => Promise.resolve() },
}));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { value: { smartSearch: true } },
}));

const withWords = (maxDistance: number): WorkflowDraft => ({
  ...emptyDraft(),
  source: { filter: {}, semantic: { query: 'dog', maxDistance } },
});

describe('AutomationConditions', () => {
  beforeEach(() => addMessages('dev', en));

  it('does not report a change when the suggested closeness is the one already there', async () => {
    const onChange = vi.fn();
    const { rerender } = render(AutomationConditions, {
      draft: withWords(0.4),
      methods: [],
      problems: [],
      timezone: 'UTC',
      adoptStoredWords: true,
      onChange,
    });
    await rerender({ suggestion: { query: 'dog', suggested: 0.4, loosest: 0.5 } });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('takes a suggested closeness that differs from the current one', async () => {
    const onChange = vi.fn();
    const { rerender } = render(AutomationConditions, {
      draft: withWords(0.4),
      methods: [],
      problems: [],
      timezone: 'UTC',
      adoptStoredWords: true,
      onChange,
    });
    await rerender({ suggestion: { query: 'dog', suggested: 0.9, loosest: 0.95 } });
    expect(onChange).toHaveBeenCalledOnce();
    expect(onChange.mock.calls[0][0].source.semantic.maxDistance).toBe(0.9);
  });
});
