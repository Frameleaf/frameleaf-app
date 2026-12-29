/** The words en.json and the Studio editor still spell the British way, and how 2.0 spells them (owner, 2026-12-27). */
const WORDS: readonly [RegExp, string][] = [
  [/(c)olour/gi, 'olor'],
  [/(f)avourit/gi, 'avorit'],
  [/(c)ancelled/gi, 'anceled'],
  [/\b(c)entred\b/gi, 'entered'],
  [/\b(c)entre\b/gi, 'enter'],
  [/\b(g)rey\b/gi, 'ray'],
  [/(s)tabilis/gi, 'tabiliz'],
  [/(a)nalys(?=e[ds]?\b|ing\b)/gi, 'nalyz'],
];

export const american = (text: string) => {
  for (const [british, word] of WORDS) {
    text = text.replace(british, (_, first: string) => first + word);
  }
  return text;
};
