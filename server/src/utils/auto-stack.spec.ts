import type { AutoStackCandidate, AutoStackScores } from 'src/repositories/stack.repository.js';
import { autoStackScore, groupAutoStacks, pickBestFrame } from 'src/utils/auto-stack.js';

const at = (seconds: number) => new Date(Date.UTC(2026, 11, 5, 12, 0, 0) + seconds * 1000);
const frame = (id: string, seconds: number, extra: Partial<AutoStackCandidate> = {}): AutoStackCandidate => ({
  id,
  fileCreatedAt: at(seconds),
  autoStackId: null,
  partitionKey: 'Canon:R5',
  prevSimilarity: 0.98,
  ...extra,
});
const scores = (id: string, seconds: number, extra: Partial<AutoStackScores> = {}): AutoStackScores => ({
  id,
  fileCreatedAt: at(seconds),
  technicalScore: null,
  aestheticScore: null,
  eyeScore: null,
  ...extra,
});

describe(groupAutoStacks.name, () => {
  it('stacks a 10-frame burst as one', () => {
    const burst = Array.from({ length: 10 }, (_, index) => frame(`f${index}`, index * 0.2));
    expect(groupAutoStacks(burst)).toEqual([burst.map(({ id }) => id)]);
  });

  it('cuts a chain at a gap over 2 seconds', () => {
    expect(groupAutoStacks([frame('a', 0), frame('b', 1), frame('c', 5), frame('d', 6)])).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
  });

  it('cuts a chain where the next shot does not look alike, or is not compared yet', () => {
    expect(
      groupAutoStacks([
        frame('a', 0),
        frame('b', 1),
        frame('c', 2, { prevSimilarity: 0.9 }),
        frame('d', 3),
        frame('e', 4, { prevSimilarity: null }),
      ]),
    ).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
  });

  it('never mixes cameras, libraries or Locked with normal photos', () => {
    expect(
      groupAutoStacks([
        frame('a', 0),
        frame('b', 1, { partitionKey: 'Canon:R5::timeline:true' }),
        frame('c', 1.5, { partitionKey: 'Sony:A7' }),
      ]),
    ).toEqual([]);
  });

  it("trusts the camera's burst id over time and likeness", () => {
    expect(
      groupAutoStacks([
        frame('a', 0, { autoStackId: 'burst', prevSimilarity: null }),
        frame('b', 9, { autoStackId: 'burst', prevSimilarity: 0.1 }),
      ]),
    ).toEqual([['a', 'b']]);
  });
});

describe(pickBestFrame.name, () => {
  it('weighs technical 0.4, eyes 0.35 and aesthetic 0.25', () => {
    expect(autoStackScore(scores('a', 0, { technicalScore: 1, eyeScore: 0, aestheticScore: 0 }))).toBeCloseTo(0.4);
    expect(
      pickBestFrame([
        scores('sharp', 0, { technicalScore: 0.9, eyeScore: 0.1, aestheticScore: 0.5 }),
        scores('eyes-open', 1, { technicalScore: 0.8, eyeScore: 0.9, aestheticScore: 0.5 }),
      ]),
    ).toBe('eyes-open');
  });

  it('takes the earliest frame on a tie, and when nothing is scored', () => {
    expect(
      pickBestFrame([scores('late', 2, { technicalScore: 0.5 }), scores('early', 1, { technicalScore: 0.5 })]),
    ).toBe('early');
    expect(pickBestFrame([scores('late', 2), scores('early', 1)])).toBe('early');
  });

  it('prefers a scored frame to one not scored yet', () => {
    expect(pickBestFrame([scores('early', 1), scores('late', 2, { technicalScore: 0.1 })])).toBe('late');
  });
});
