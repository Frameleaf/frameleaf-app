import { ClassificationMediaType, ClassificationRuleAction, type ClassificationRuleResponseDto } from '@frameleaf/sdk';
import { render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import en from '../../../../../i18n/en.json';
import SmartAlbumReevaluateDialog from './SmartAlbumReevaluateDialog.svelte';

const rule = {
  id: 'rule-1',
  personIds: [],
  tagIds: [],
  mediaType: ClassificationMediaType.Video,
  visualQueries: [],
  threshold: 0.25,
  action: ClassificationRuleAction.Add,
  archive: false,
  enabled: true,
} as unknown as ClassificationRuleResponseDto;

const plan = (matched: number) => ({
  matched,
  added: 0,
  removed: 0,
  assetIds: [],
  items: [],
  durable: false,
  truncated: false,
});

/** FL-2240: the count and its verb come from one ICU plural, so they agree in every language. */
describe('SmartAlbumReevaluateDialog', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    addMessages('dev', en);
  });

  it.each([
    [1, '1 item', '1 item matches right now.'],
    [3, '3 items', '3 items match right now.'],
  ])('says how many items match for %i', async (matched, bold, sentence) => {
    sdkMock.planClassificationRule.mockResolvedValue(plan(matched) as never);
    render(SmartAlbumReevaluateDialog, {
      rule,
      sources: { people: [], tags: [] } as never,
      open: true,
      onApplied: vi.fn(),
    });

    await waitFor(() => expect(screen.getByText(bold).tagName).toBe('STRONG'));
    expect(screen.getByText(bold).parentElement).toHaveTextContent(sentence);
  });
});
