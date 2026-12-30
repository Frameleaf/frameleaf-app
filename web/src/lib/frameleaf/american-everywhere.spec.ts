import { readdirSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import en from '$i18n/en.json';
import { AGREED } from '$lib/frameleaf/american';
import { american } from '$lib/frameleaf/studio/american-words';

const messages = (from: object, path = ''): [string, string][] =>
  Object.entries(from).flatMap(([key, value]) =>
    typeof value === 'string' ? [[path + key, value] as [string, string]] : messages(value, `${path}${key}.`),
  );
/** Every message that reads otherwise in 2.0, but what somebody agrees to. */
const british = messages(en).flatMap(([key, text]) => (american(text) === text || AGREED.test(key) ? [] : [key]));
const isBritish = new Set(british);

const files = new Map(
  readdirSync('src', { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.(svelte|ts)$/.test(file) && !/\.spec\.ts$|^test-data|__mocks__/.test(file))
    .map((file) => [file, readFileSync(`src/${file}`, 'utf8')]),
);

/** Names such a message: by its key, or by the start and the end of one put together. */
const isNamed = (name: string) => {
  if (!name.includes('${')) {
    return isBritish.has(name);
  }
  const [start, ...rest] = name.split(/\$\{[^}]*\}/);
  return start.length > 5 && british.some((key) => key.startsWith(start) && key.endsWith(rest.at(-1)!));
};
const holds = (text: string) => {
  for (const [, name] of text.matchAll(/['"`]([\w.$-]+(?:\$\{[^}]*\}[\w.-]*)*)['"`]/g)) {
    if (isNamed(name)) {
      return true;
    }
  }
  return false;
};

const importsOf = (file: string, text: string) =>
  [...text.matchAll(/(?:import|export) (?!type )(?:(\w+)|\{([^}]*)\}|\*) from '((?:\$lib|\.)[^']*)'/g)].flatMap(
    ([, whole, names, from]) => {
      const path = from.startsWith('$lib/') ? `lib/${from.slice(5)}` : posix.join(posix.dirname(file), from);
      const found = [path, `${path}.ts`, path.replace(/\.js$/, '.ts'), `${path}/index.ts`].find((at) => files.has(at));
      return found
        ? (names?.split(',') ?? [whole ?? '*'])
            .map((name) => name.trim())
            .filter((name) => name && !name.startsWith('type '))
            .map((name) => ({ from: found, name: name.split(' as ', 1)[0], as: name.split(' as ').at(-1)! }))
        : [];
    },
  );
const imports = new Map([...files].map(([file, text]) => [file, importsOf(file, text)]));

const PLAIN_T = /import \{[^}]*\bt\b[^}]*\} from 'svelte-i18n'/;
const SAYS_ITSELF = /import \{[^}]*\bt\b[^}]*\} from '(svelte-i18n|\$lib\/frameleaf\/american)'/;
/** `$t(` followed by something other than a key written out. */
const SAYS_A_KEY = /\bt\(\s*[^'"`\s]/;
/** Endings that American English writes otherwise, and the words that keep them. */
const LOOKS_BRITISH =
  /our(s|ed|ing|ite|able)?$|tre(s|d)?$|ogue[sd]?$|(i|y)s(e|es|ed|er|ing|ation|able|ably)$|ll(ed|ing)$|(lic|def|off|pret)ence|^(grey|tyre|kerb|cheque|whilst|learnt|spelt|fulfil$|practise|enrol(?!l))/;
const BOTH = new Set(
  [
    'your yours our hour hours four tour perhour dialogue',
    'raise raising rise sunrise sunrises precise promise noise denoise surprise otherwise disable',
    'billed billing called calling culling enrolled filled filling installed installing rolling scrolling selling spelling',
    // Said only where somebody agrees to it.
    'fulfil',
  ]
    .join(' ')
    .split(' '),
);

/** What a module declares that leads to such a message, directly or through another module. */
const declared = new Map(
  [...files]
    // One that says its messages itself is looked at like a page.
    .filter(([file, text]) => file.endsWith('.ts') && !SAYS_ITSELF.test(text))
    .map(([file, text]) => [
      file,
      text.split(/^(?=(?:export )?(?:async )?(?:const|let|function|class)\b)/m).flatMap((part) => {
        const name = /^(?:export )?(?:async )?(?:const|let|function|class) (\w+)/.exec(part)?.[1];
        return name ? [{ name, part, words: [...new Set(part.match(/\w+/g))] }] : [];
      }),
    ]),
);
const leads = new Map(
  [...declared].map(([file, all]) => [file, new Set(all.filter(({ part }) => holds(part)).map(({ name }) => name))]),
);
for (let grown = true; grown;) {
  grown = false;
  for (const [file, all] of declared) {
    const names = leads.get(file)!;
    const known = new Set(names);
    for (const { from, name, as } of imports.get(file)!) {
      if (leads.get(from)?.has(name)) {
        known.add(as);
      }
    }
    for (const { name, words } of all) {
      if (!names.has(name) && words.some((word) => known.has(word))) {
        names.add(name);
        grown = true;
      }
    }
  }
}

/** Data and stores that only hold such a name; whoever shows it is found by its own words. */
const HOLDERS = new Set([
  'categoryColour',
  'creatorsDownloads',
  'creatorsStore',
  'filterFieldEntityIds',
  'followAddress',
  'loadCommandCatalogue',
  'loadFilterPanelOptions',
  'railSession',
  'refreshAlbumTrees',
  'resolveWorkflowReferences',
  'runningJobsSession',
  'searchLists',
  'searchWorkflowReferences',
]);
/** What a photographer's client sees has one look, so it keeps its wording. */
const CLIENT_PAGES = /\/(Photography(Client|ContractSign|InvoicePay|Pay)|PrintClientCheckout)\.svelte$/;

describe('American spelling in Frameleaf 2.0 (FL-2499)', () => {
  it('has every message it would respell said through the American t', () => {
    expect(british.length).toBeGreaterThan(400);
    const plain = [...files].flatMap(([file, text]) => {
      if (!PLAIN_T.test(text) || CLIENT_PAGES.test(file)) {
        return [];
      }
      const handed = imports.get(file)!.some(({ from, name }) => leads.get(from)?.has(name) && !HOLDERS.has(name));
      return holds(text) || (handed && SAYS_A_KEY.test(text)) ? [file] : [];
    });
    expect(plain, "import { t } from '$lib/frameleaf/american' in these").toEqual([]);
  });

  it('knows every British word there is', () => {
    const words = new Set(
      messages(en).flatMap(
        ([, text]) =>
          american(text)
            .toLowerCase()
            .match(/[a-z]+/g) ?? [],
      ),
    );
    const left = [...words].filter((word) => LOOKS_BRITISH.test(word) && !BOTH.has(word));
    expect(left).toEqual([]);
  });
});
