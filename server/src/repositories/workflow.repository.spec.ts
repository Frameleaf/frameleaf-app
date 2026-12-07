import { saveCancelsRuns } from 'src/repositories/workflow.repository.js';
import { toDefinition } from 'src/utils/workflow-definition.js';

describe('which saves cancel a workflow’s runs on the library (FL-1970)', () => {
  const definition = toDefinition({ trigger: 'AssetChanged', source: { filter: {} }, steps: [] });
  const changed = toDefinition({
    trigger: 'AssetChanged',
    source: { filter: { isFavorite: { eq: true } } },
    steps: [],
  });

  it('keeps a one-time run when a workflow that is off is saved off with the same definition', () => {
    expect(saveCancelsRuns({ enabled: false, definition }, { enabled: false }, { definition })).toBe(false);
    expect(
      saveCancelsRuns({ enabled: false, definition }, { enabled: false }, { definition: structuredClone(definition) }),
    ).toBe(false);
  });

  it('cancels when the workflow is switched off', () => {
    expect(saveCancelsRuns({ enabled: true, definition }, { enabled: false })).toBe(true);
  });

  it('cancels when what the workflow does changes', () => {
    expect(saveCancelsRuns({ enabled: false, definition }, { enabled: false }, { definition: changed })).toBe(true);
    expect(saveCancelsRuns({ enabled: true, definition: null }, {}, { definition })).toBe(true);
  });

  it('keeps runs for a save that changes neither', () => {
    expect(saveCancelsRuns({ enabled: true, definition }, { enabled: true, name: 'Renamed' })).toBe(false);
  });
});
