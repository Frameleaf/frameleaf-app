import {
  changeDraft,
  createDraft,
  initialRecipe,
  normalizeRecipe,
  toServerRecipe,
  undoDraft,
} from '$lib/frameleaf/editor-draft';
import {
  addRedactStroke,
  appendPoint,
  normalizeRedactions,
  recipeStrokePoints,
  redactionsToCleanup,
  undoRedactStroke,
  type EditorRedaction,
} from '$lib/frameleaf/redact';

const stroke = (x = 0.5) => ({ points: [[x, 0.5]] as [number, number][], radius: 0.03 });
const options = (patch = {}) => ({
  style: 'blur' as const,
  strength: 50,
  otherCleanup: 0,
  points: 0,
  newId: () => `r-${Math.random().toString(36).slice(2, 8)}`,
  ...patch,
});

describe('Redact brush (FL-828)', () => {
  it('reads only the Redact operations of a recipe, with defaults filled', () => {
    const redactions = normalizeRedactions([
      { id: 'p', method: 'pixelate', region: { x: 0, y: 0, w: 0.1, h: 0.1 } },
      { id: 'r', method: 'redact', strokes: [{ points: [[2, -1]], radius: 9 }] },
      { id: 'r', method: 'redact', strokes: [] },
    ]);
    expect(redactions).toEqual([
      { id: 'r', style: 'blur', strength: 50, enabled: true, strokes: [{ points: [[1, 0]], radius: 0.5 }] },
    ]);
  });

  it('keeps every other Clean Up operation and unknown fields when sending', () => {
    const raw = [
      { id: 'h', method: 'heal', region: { x: 0, y: 0, w: 0.1, h: 0.1 }, source: { dx: 0.1, dy: 0 } },
      { id: 'r', method: 'redact', strokes: [{ points: [[0.5, 0.5]], radius: 0.03 }], future: 1 },
      { id: 'gone', method: 'redact', strokes: [{ points: [[0.2, 0.2]], radius: 0.03 }] },
    ];
    const redactions = normalizeRedactions(raw)
      .filter((item) => item.id !== 'gone')
      .map((item) => ({ ...item, style: 'solid' as const }));
    expect(redactionsToCleanup(raw, redactions)).toEqual([
      raw[0],
      {
        id: 'r',
        method: 'redact',
        enabled: true,
        style: 'solid',
        strength: 50,
        strokes: [{ points: [[0.5, 0.5]], radius: 0.03, erase: false }],
        future: 1,
      },
    ]);
    // no cleanup before and none now: the key stays out of the recipe
    expect(redactionsToCleanup(undefined, [])).toBeUndefined();
  });

  it('adds strokes to the last operation while style and strength match, otherwise starts one', () => {
    let redactions: EditorRedaction[] = [];
    redactions = addRedactStroke(redactions, stroke(0.1), options())!;
    redactions = addRedactStroke(redactions, stroke(0.2), options())!;
    expect(redactions).toHaveLength(1);
    expect(redactions[0].strokes).toHaveLength(2);
    redactions = addRedactStroke(redactions, stroke(0.3), options({ style: 'solid' }))!;
    expect(redactions.map((item) => [item.style, item.strokes.length])).toEqual([
      ['blur', 2],
      ['solid', 1],
    ]);
    expect(undoRedactStroke(redactions).map((item) => item.strokes.length)).toEqual([2]);
    expect(undoRedactStroke(undoRedactStroke(undoRedactStroke(redactions)))).toEqual([]);
  });

  it('refuses a stroke when the recipe is full', () => {
    expect(addRedactStroke([], stroke(), options({ points: 4096 }))).toBeNull();
    expect(addRedactStroke([], stroke(), options({ otherCleanup: 32 }))).toBeNull();
  });

  it('counts stroke points in masks and Clean Up', () => {
    expect(
      recipeStrokePoints({
        masks: [
          {
            strokes: [
              {
                points: [
                  [0, 0],
                  [1, 1],
                ],
              },
            ],
          },
        ],
        cleanup: [{ strokes: [{ points: [[0, 0]] }] }, { region: {} }],
      }),
    ).toBe(3);
  });

  it('skips points closer than the step and stops at 512', () => {
    expect(appendPoint([[0.5, 0.5]], [0.5001, 0.5], 0.01)).toEqual([[0.5, 0.5]]);
    expect(appendPoint([[0.5, 0.5]], [0.6, 0.5], 0.01)).toHaveLength(2);
    const full = Array.from({ length: 512 }, (_, index) => [index / 1000, 0] as [number, number]);
    expect(appendPoint(full, [0.9, 0.9], 0)).toHaveLength(512);
  });

  it('round-trips through the editor draft, undo included, and leaves recipes without Redact alone', () => {
    const wire = {
      version: 1,
      contrast: 10,
      cleanup: [{ id: 'p', method: 'pixelate', region: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 } }],
    };
    let draft = createDraft(wire);
    expect(toServerRecipe(draft.recipe).cleanup).toEqual(wire.cleanup);
    const redactions = addRedactStroke(draft.recipe.redactions, stroke(), options({ newId: () => 'r-1' }))!;
    draft = changeDraft(draft, { redactions });
    expect(toServerRecipe(draft.recipe).cleanup).toEqual([
      wire.cleanup[0],
      expect.objectContaining({ id: 'r-1', method: 'redact', style: 'blur', strength: 50 }),
    ]);
    // a draft kept without its own redactions reads them from its stored recipe
    const { redactions: _, ...older } = normalizeRecipe(toServerRecipe(draft.recipe), true);
    expect(normalizeRecipe({ ...older, opaqueRecipe: toServerRecipe(draft.recipe) }, false).redactions).toHaveLength(1);
    draft = undoDraft(draft);
    expect(toServerRecipe(draft.recipe).cleanup).toEqual(wire.cleanup);
    expect(toServerRecipe(createDraft({ version: 1 }).recipe)).not.toHaveProperty('cleanup');
  });

  it("never sends the editor's own redactions field, only cleanup", () => {
    // a draft started from the defaults (not the wire) builds its envelope from the editor's fields
    let draft = createDraft(initialRecipe(), false);
    draft = changeDraft(draft, {
      redactions: addRedactStroke([], stroke(), options({ newId: () => 'r-1' }))!,
    });
    const wire = toServerRecipe(draft.recipe);
    expect(wire).not.toHaveProperty('redactions');
    expect(wire.cleanup).toEqual([expect.objectContaining({ id: 'r-1', method: 'redact' })]);
    // an envelope kept with a stale copy doesn't bring it back
    const stale = normalizeRecipe({ ...draft.recipe, opaqueRecipe: { version: 1, redactions: ['old'] } }, false);
    expect(toServerRecipe(stale)).not.toHaveProperty('redactions');
  });
});
