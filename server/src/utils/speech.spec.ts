import { describe, expect, it } from 'vitest';
import {
  captionWords,
  speechChunks,
  speechExcerpt,
  speechHits,
  speechQuery,
  speechTail,
  speechWindows,
  speechWords,
} from 'src/utils/speech.js';

describe('spoken words indexing', () => {
  it('treats punctuation as literal word boundaries and preserves quoted phrase adjacency', () => {
    expect(speechQuery('HELLO "co-op déjà vu" !cat')).toEqual([['hello'], ['co', 'op', 'déjà', 'vu'], ['cat']]);
    expect(() => speechQuery('"unfinished')).toThrow();
    expect(() => speechQuery(Array.from({ length: 65 }, () => 'a').join(' '))).toThrow();
  });

  it('keeps repeated and late phrase positions bounded without losing boundary phrases', () => {
    const words = Array.from({ length: 17_000 }, (_, i) => ({
      text: i === 16_447 ? 'late' : i === 16_448 ? 'phrase' : 'again',
      startMs: i * 100,
      endMs: i * 100 + 90,
    }));
    const windows = speechWindows(words);
    expect(windows.some((w) => w.tokens.some((t, i) => t === 'late' && w.tokens[i + 1] === 'phrase'))).toBe(true);
    expect(windows.every((w) => w.tokens.length <= 128)).toBe(true);
    expect(windows.at(-1)?.endMs).toBe(1_699_990);
    expect(windows[0].vector).toContain("'again':1,2,3");
  });

  it('offsets and owns overlapping audio words once on original timestamps', () => {
    expect(
      speechWords(
        [
          {
            start: 0,
            end: 4,
            text: 'old new',
            words: [
              { start: 0.5, end: 1.5, text: 'old' },
              { start: 2, end: 3, text: ' new' },
            ],
            type: 'segment',
          },
        ],
        { startMs: 298_000, coreStartMs: 300_000, coreEndMs: 600_000 },
      ),
    ).toEqual([{ text: ' new', startMs: 300_000, endMs: 301_000 }]);
  });

  it('chunks long media and rejects invalid timestamps instead of indexing false seek positions', () => {
    expect([...speechChunks(601_000)]).toEqual([
      { startMs: 0, coreStartMs: 0, coreEndMs: 300_000, endMs: 302_000 },
      { startMs: 298_000, coreStartMs: 300_000, coreEndMs: 600_000, endMs: 601_000 },
      { startMs: 598_000, coreStartMs: 600_000, coreEndMs: 601_000, endMs: 601_000 },
    ]);
    expect(() =>
      speechWords([{ type: 'segment', start: 0, end: 3, text: 'bad', words: [{ start: 3, end: 2, text: 'bad' }] }], {
        startMs: 0,
        coreStartMs: 0,
        coreEndMs: 3000,
      }),
    ).toThrow();
  });
});

it('keeps native smart quotes as phrases and unspaced CJK independent of ASR word segmentation', () => {
  expect(speechQuery('“my fellow americans”')).toEqual([['my', 'fellow', 'americans']]);
});
it('matches unspaced CJK independently of ASR word boundaries', () => {
  expect(speechQuery('北京')).toEqual([['北', '京']]);
  expect(speechWindows([{ text: '北京', startMs: 0, endMs: 200 }])[0].tokens).toEqual(
    speechWindows([
      { text: '北', startMs: 0, endMs: 100 },
      { text: '京', startMs: 100, endMs: 200 },
    ])[0].tokens,
  );
});

it('formats natural excerpts using original spacing and unspaced CJK fragments', () => {
  expect(
    speechExcerpt([
      { text: ' Hello', startMs: 0, endMs: 10 },
      { text: '  world!', startMs: 20, endMs: 30 },
    ]),
  ).toBe('Hello  world!');
  expect(
    speechExcerpt([
      { text: '北', startMs: 0, endMs: 10 },
      { text: '京', startMs: 20, endMs: 30 },
    ]),
  ).toBe('北京');
});

it('starts an extreme-duration recording without allocating all chunk descriptors', () => {
  expect(typeof speechChunks(1).next).toBe('function');
  const chunks = speechChunks(Number.MAX_SAFE_INTEGER);
  expect(chunks.next().value).toMatchObject({ coreStartMs: 0, coreEndMs: 300_000 });
});

it('keeps combining marks within a literal lexical run and recognizes fullwidth phrase quotes', () => {
  expect(speechQuery('नमस्ते')).toEqual([['नमस्ते']]);
});
it('recognizes fullwidth phrase quotes before splitting clauses', () => {
  expect(speechQuery('＂hello world＂')).toEqual([['hello', 'world']]);
});

it('bounds checkpoint overlap even when a worker emits only punctuation', () => {
  expect(speechTail(Array.from({ length: 1000 }, () => ({ text: '.', startMs: 0, endMs: 1 })))).toEqual([]);
});

describe('captionWords', () => {
  it('times each cue word within its cue, drops markup and indexes rolled-up lines once', () => {
    const vtt = [
      'WEBVTT',
      'Kind: captions',
      '',
      '1',
      '00:03:42.000 --> 00:03:44.000 align:start position:0%',
      'Watch the <c.colorE5E5E5>tenon</c>',
      '',
      '00:03:44.000 --> 00:03:46.000',
      'Watch the tenon',
      'on the left post &amp; sill.',
      '',
      'NOTE not a cue',
    ].join('\r\n');
    const words = captionWords(vtt, true);
    expect(words.map((word) => word.text)).toEqual([
      'Watch',
      ' the',
      ' tenon',
      ' on',
      ' the',
      ' left',
      ' post',
      ' &',
      ' sill.',
    ]);
    expect(words[2]).toEqual({ text: ' tenon', startMs: 223_333, endMs: 224_000 });
    expect(words[3].startMs).toBe(224_000);
    const hits = speechHits(speechWindows(words)[0], speechQuery('"left post"'));
    expect(hits).toEqual([expect.objectContaining({ startMs: 224_667 })]);
  });

  it('keeps a line said again in a cue of its own, and the space after punctuation', () => {
    const vtt = [
      'WEBVTT',
      '',
      '00:00:01.000 --> 00:00:02.000',
      'Hello, world!',
      '',
      '00:00:02.000 --> 00:00:02.010',
      'Hello, world!',
      '',
      '00:00:05.000 --> 00:00:06.000',
      'Yes.',
      '',
      '00:00:07.000 --> 00:00:08.000',
      'Yes.',
      '',
      '00:00:09.000 --> 00:00:10.000',
      'Yes.',
      'No.',
      '',
      '00:00:10.000 --> 00:00:11.000',
      'No.',
    ].join('\n');
    const words = captionWords(vtt, true);
    expect(speechExcerpt(words)).toBe('Hello, world! Yes. Yes. Yes. No. No.');
    expect(speechHits(speechWindows(words)[0], speechQuery('yes')).map((hit) => hit.startMs)).toEqual([
      5000, 7000, 9000,
    ]);
  });

  it('keeps every line of a creator’s own captions, which never roll up', () => {
    const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nYes.\n\n00:00:02.000 --> 00:00:03.000\nYes.\nNo.';
    expect(speechExcerpt(captionWords(vtt))).toBe('Yes. Yes. No.');
    expect(speechExcerpt(captionWords(vtt, true))).toBe('Yes. No.');
  });

  it('keeps a repeat in automatic captions that the site timed word by word as new speech', () => {
    // The shape of a site's automatic captions: each new line carries its words' times, then rolls up plain.
    const vtt = [
      'WEBVTT',
      'Kind: captions',
      'Language: en',
      '',
      '00:00:01.000 --> 00:00:02.990 align:start position:0%',
      ' ',
      'yes<00:00:01.500><c> it</c><00:00:01.800><c> is</c>',
      '',
      '00:00:02.990 --> 00:00:03.000 align:start position:0%',
      'yes it is',
      ' ',
      '',
      '00:00:03.000 --> 00:00:04.990 align:start position:0%',
      'yes it is',
      'yes<00:00:03.500><c> it</c><00:00:03.800><c> is</c>',
      '',
      '00:00:04.990 --> 00:00:05.000 align:start position:0%',
      'yes it is',
      ' ',
      '',
      '00:00:05.000 --> 00:00:06.990 align:start position:0%',
      '<00:00:05.000><c>yes</c><00:00:05.500><c> it</c><00:00:05.800><c> is</c>',
      'right',
    ].join('\n');
    const words = captionWords(vtt, true);
    expect(speechExcerpt(words)).toBe('yes it is yes it is yes it is right');
    expect(speechHits(speechWindows(words)[0], speechQuery('"yes it is"')).map((hit) => hit.startMs)).toEqual([
      1000, 3000, 5000,
    ]);
  });

  it('reads hour-long times and ignores a file with no cues', () => {
    expect(captionWords('WEBVTT\n\n01:02:03.004 --> 01:02:04.004\nlate')).toEqual([
      { text: 'late', startMs: 3_723_004, endMs: 3_724_004 },
    ]);
    expect(captionWords('WEBVTT\n\nNOTE nothing')).toEqual([]);
  });
});
