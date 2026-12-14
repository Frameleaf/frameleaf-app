/**
 * FL-1393: which of a ranked search's results are close matches.
 *
 * A search by meaning ranks every photo, so its results never end: after the photos that show what
 * was asked for come the ones that only resemble it. Distances mean different things for each
 * model and each search, so the line is drawn from the search's own numbers: a result is close
 * while it sits in the first part of the way from the best-looking result to what an unrelated
 * photo of the library scores for the same search (`SearchRepository.getUnrelatedSearchDistance`).
 *
 * Both ends of that line are how photos look (`visualDistance`). What is held against the line is
 * the distance a result was ranked by (`searchDistance`), which is lower when the photo's own
 * words name the search. So a photo that names the words counts as close, and its bonus never
 * moves the line: the photos that simply look right stay close too.
 *
 * The share was read off real searches (SigLIP ViT-B-16-384, two demo libraries of about 85 photos,
 * one of them nearly all mountain lakes): at 0.3 "lake" kept 27 lakes of that library's 83 results
 * and no campsites, "dog" kept every dog, "birthday cake" the nine cakes, "sunset" four sunsets.
 * It cannot tell that nothing matches; `textSearchLine` does.
 */
export const CLOSE_MATCH_SHARE = 0.3;

export type RankedDistances = { searchDistance: number; visualDistance: number };

/**
 * How many leading results are close matches, given the results in rank order and what an
 * unrelated photo scores. Undefined when nothing can be said: no results, no unrelated distance,
 * or a best-looking result no closer than an unrelated photo.
 */
export const countCloseMatches = (results: RankedDistances[], unrelated: number | null): number | undefined => {
  if (unrelated === null || results.length === 0) {
    return undefined;
  }
  const best = Math.min(...results.map(({ visualDistance }) => visualDistance));
  if (!(best < unrelated)) {
    return undefined;
  }
  const limit = best + CLOSE_MATCH_SHARE * (unrelated - best);
  const firstLoose = results.findIndex(({ searchDistance }) => searchDistance > limit);
  return firstLoose === -1 ? results.length : firstLoose;
};

/**
 * FL-1439: words that name nothing, encoded like a search. However close their nearest frame
 * gets is how close a frame can be without matching anything, so a frame only counts while it is
 * closer than every one of them gets. Several, because one nonsense phrase can land oddly near a
 * picture (SigLIP ViT-B-16-384 on two demo libraries: "zxqv blorf" came within 0.946 and 0.956,
 * the others 0.97 to 1.0, while real matches sat at 0.90 to 0.93 and words the library does not
 * show, giraffe or skyscraper, at 0.95 to 1.0).
 */
export const NONSENSE_SEARCH_TEXTS = ['zxqv blorf', 'qwpoe vnmz', 'asdf jkl'];

/**
 * FL-1439: the distance a video frame must stay under to match a search, or undefined when no
 * frame does. The photo rule (`CLOSE_MATCH_SHARE` of the way from the best frame to an unrelated
 * one, when the index is big enough to say what unrelated is) and never as far as nonsense gets,
 * which the photo rule alone cannot tell.
 */
export const frameMatchLimit = (
  best: number | undefined,
  unrelated: number | null,
  nonsense: number | null,
): number | undefined => {
  if (best === undefined || nonsense === null || !(best < nonsense)) {
    return undefined;
  }
  return unrelated !== null && best < unrelated
    ? Math.min(nonsense, best + CLOSE_MATCH_SHARE * (unrelated - best))
    : nonsense;
};

/** How near a search got: its best-looking photo, and what an unrelated photo scores for it. */
export type SearchReach = { nearest: number; unrelated: number };

/**
 * FL-2114: where a ranked search ends. A result counts while it was ranked within
 * `max(atLeast, CLOSE_MATCH_SHARE of the way from the best look to unrelated)`, and, when
 * `bestUnder` is set, nothing counts by its looks unless the best look is under that.
 */
export type SearchLine = { unrelated: number; atLeast: number; bestUnder?: number };

/**
 * FL-2114: the line of a typed search, drawn from what nonsense words (`NONSENSE_SEARCH_TEXTS`)
 * score in the same library. A fixed score cannot do it: distances differ by model, and by word
 * ("woman" ranks real portraits at 0.97, farther than nonsense gets to a lake).
 *
 * What tells them apart is how far the best photo stands out: twice its distance less the unrelated
 * distance, lower being better. A search finds nothing unless it beats the best nonsense. Past
 * that, results end no later than nonsense reaches (or the close-match line, when it is farther).
 *
 * Measured with SigLIP ViT-B-16-384 on 80 demo photos and on 323 varied household photos, with 37
 * made-up words and 128 real ones. Made-up words found nothing 33 and 26 times ("zzzzqqq" both
 * times; "zzz" did find the sleeping people). "dog" kept 6 and 29 photos, "tent" 3 and 18, "sunset"
 * 5 and 15, "lake" 44 and 97. A plain distance floor let "zzzzqqq" through and lost "woman",
 * "people" and "man". The cost: a few words that name how a picture was made, or one small thing in
 * it ("document", "screenshot", "car" for one distant truck), can find nothing by looks.
 */
export const textSearchLine = (unrelated: number | null, nonsense: SearchReach[]): SearchLine | undefined => {
  if (unrelated === null || nonsense.length === 0) {
    return undefined;
  }
  const standsOut = Math.min(...nonsense.map((reach) => 2 * reach.nearest - reach.unrelated));
  return {
    unrelated,
    atLeast: Math.min(...nonsense.map(({ nearest }) => nearest)),
    bestUnder: (standsOut + unrelated) / 2,
  };
};

/**
 * FL-2114: photos similar to a photo end halfway to an unrelated one. Measured on the same 80 demo
 * photos: a dog kept the four other photos of dogs, a family on a trail the other seven, and a photo
 * unlike any other only its nearest few (the close-match share, when halfway finds none).
 */
export const SIMILAR_PHOTO_SHARE = 0.5;

export const similarSearchLine = (unrelated: number | null): SearchLine | undefined =>
  unrelated === null ? undefined : { unrelated, atLeast: SIMILAR_PHOTO_SHARE * unrelated };

/** FL-2114: whether a typed search says anything: punctuation alone encodes like an empty search. */
export const hasSearchWords = (text: string) => /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(text);
