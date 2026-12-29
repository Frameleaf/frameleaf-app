import { type BoardsChoices, boardsCovers, chooseBoards } from 'src/utils/boards-library.js';

const at = '2026-12-29T10:00:00.000Z';
/** parent > child > grandchild */
const places: Record<string, { inside: string[]; above: string[] }> = {
  parent: { inside: ['child', 'grandchild'], above: [] },
  child: { inside: ['grandchild'], above: ['parent'] },
  grandchild: { inside: [], above: ['child', 'parent'] },
};
const choose = (...steps: [string, boolean][]) => {
  let choices: BoardsChoices = {};
  for (const [id, shown] of steps) choices = chooseBoards(choices, id, shown, at, places[id]);
  return choices;
};
const shownOf = (choices: BoardsChoices) =>
  Object.fromEntries(Object.entries(choices).map(([id, { shown }]) => [id, shown]));

describe('chooseBoards', () => {
  it('stores a choice and drops it when it is taken back', () => {
    expect(choose(['parent', true])).toEqual({ parent: { shown: true, at } });
    expect(choose(['parent', true], ['parent', false])).toEqual({});
  });

  it('brings back a choice inside that a wider one had replaced', () => {
    expect(shownOf(choose(['child', true], ['parent', true]))).toEqual({ parent: true });
    expect(shownOf(choose(['child', true], ['parent', true], ['parent', false]))).toEqual({ child: true });
    expect(shownOf(choose(['child', true], ['parent', true], ['parent', true], ['parent', false]))).toEqual({
      child: true,
    });
  });

  it('keeps one collection out of a shown one, and back in again', () => {
    expect(shownOf(choose(['parent', true], ['child', false]))).toEqual({ parent: true, child: false });
    expect(shownOf(choose(['parent', true], ['child', false], ['child', true]))).toEqual({
      parent: true,
      child: true,
    });
    expect(choose(['parent', true], ['child', false], ['child', true], ['parent', false])).toEqual({});
  });

  it('does not bring back a choice that was changed since', () => {
    expect(choose(['child', true], ['parent', true], ['child', false], ['parent', false])).toEqual({});
  });

  it('stores showing again inside a shown one, for its later time, but not hiding what is not shown', () => {
    expect(shownOf(choose(['parent', true], ['grandchild', true]))).toEqual({ parent: true, grandchild: true });
    expect(choose(['parent', true], ['grandchild', true], ['parent', false])).toEqual({});
    expect(choose(['child', false])).toEqual({});
  });

  it('clears what is shown inside when nothing was chosen for the whole', () => {
    expect(choose(['grandchild', true], ['parent', false])).toEqual({});
  });
});

describe('boardsCovers', () => {
  it('takes one picture from each collection inside first, then its own, each once', () => {
    const covers = boardsCovers(
      [
        { id: 'a', parentId: null },
        { id: 'b', parentId: 'a' },
        { id: 'c', parentId: 'a' },
        { id: 'd', parentId: 'c' },
        { id: 'lost', parentId: 'not-visible' },
      ],
      new Map([
        ['a', ['1', '2', '3', '4']],
        ['b', ['2', '5']],
        ['d', ['6']],
      ]),
      4,
    );
    expect(covers.get('a')).toEqual(['2', '6', '1', '3']);
    expect(covers.get('b')).toEqual(['2', '5']);
    expect(covers.get('c')).toEqual(['6']);
    expect(covers.get('lost')).toEqual([]);
  });
});
