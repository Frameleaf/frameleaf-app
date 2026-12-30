/** The words en.json and the Studio editor still spell the British way, and how 2.0 spells them (owner, 2026-12-27). */
const WORDS: readonly [RegExp, string][] = [
  [/(c)olour/gi, 'olor'],
  [/(f)avourit/gi, 'avorit'],
  [/\b(c)entred\b/gi, 'entered'],
  [/\b(c)entre\b/gi, 'enter'],
  [/(catalog)ue/gi, ''],
  [/\b(g)rey\b/gi, 'ray'],
  [/\b(l)icence/gi, 'icense'],
  [/\b(e)nrol(?!l)/gi, 'nroll'],
  [/(recogn|organ|personal|color|stabil|minim|optim|custom|categor|synchron)is(?=e|ing|ation|abl)/gi, 'iz'],
  [/(anal)ys(?=e\b|ed|ing)/gi, 'yz'],
  [/(cance|labe|mode)ll(?=ed|ing)/gi, 'l'],
  [/(neighb)our/gi, 'or'],
];

export const american = (text: string) => {
  for (const [british, word] of WORDS) {
    text = text.replace(british, (_, first: string) => first + word);
  }
  return text;
};
