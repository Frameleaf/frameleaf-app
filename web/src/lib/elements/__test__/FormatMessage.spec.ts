import '@testing-library/jest-dom/vitest';
import * as testingLibrary from '@testing-library/svelte';
import { tick } from 'svelte';
import * as i18n from 'svelte-i18n';
import type { Translations } from 'svelte-i18n';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import FormattedMessage from '$lib/elements/FormatMessage.svelte';
import FormatTagBWrapper from '$lib/elements/__test__/FormatTagB.svelte';
import type { InterpolationValues } from '$lib/elements/format-message';

const { render, screen } = testingLibrary;
const { locale, waitLocale } = i18n;
const FormatMessage = FormattedMessage;
const FormatTagB = FormatTagBWrapper;
function stripHydrationComments(element: HTMLElement): string {
  return element.getHTML().replaceAll('<!---->', '');
}
const getSanitizedHTML = stripHydrationComments;
// Track IntlMessageFormat instantiations for cache reuse assertions
const { constructors } = vi.hoisted(() => ({ constructors: vi.fn() }));
vi.mock('intl-messageformat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('intl-messageformat')>();
  return {
    ...actual,
    IntlMessageFormat: new Proxy(actual.IntlMessageFormat, {
      construct(target, args, newTarget) {
        constructors();
        return Reflect.construct(target, args, newTarget);
      },
    }),
  };
});

const EN_CATALOG = {
  hello: 'Hello {name}',
  html: 'Hello <b>{name}</b>',
  plural: 'You have <b>{count, plural, one {# item} other {# items}}</b>',
  xss: '<image/src/onerror=prompt(8)>',
  plural_with_html: 'You have {count, plural, other {<b>#</b> items}}',
  select_with_html: 'Item is {status, select, other {<b>disabled</b>}}',
  ordinal_with_html: '{count, selectordinal, other {<b>#th</b>}} item',
  plural_with_apostrophe: "{count, plural, other {Chris''{name} and a '{'brace'}'}}",
  nested_select_with_html: '{count, plural, other {{status, select, on {<b>{name}</b> is on} other {off}}}}',
  plural_with_name: '{count, plural, one {<b>{name}</b> has # item} other {<b>{name}</b> has # items}}',
};

const setupCatalogs = async () => {
  i18n.register('fr', () => Promise.resolve({ hello: 'Bonjour {name}' }));
  i18n.register('en', () => Promise.resolve(EN_CATALOG));
  await i18n.init({ fallbackLocale: 'en' });
  await i18n.waitLocale('en');
};

const TAG_SNIPPET_CASES = [
  { label: 'inline tag wrapper', key: 'html', values: { name: 'test' }, expectedHtml: 'Hello <strong>test</strong>' },
  {
    label: 'plural wrapped in a tag',
    key: 'plural',
    values: { count: 1 },
    expectedHtml: 'You have <strong>1 item</strong>',
  },
  {
    label: 'tag nested inside a plural branch',
    key: 'plural_with_html',
    values: { count: 10 },
    expectedHtml: 'You have <strong>10</strong> items',
  },
  {
    label: 'tag nested inside a select branch',
    key: 'select_with_html',
    values: { status: true },
    expectedHtml: 'Item is <strong>disabled</strong>',
  },
  {
    label: 'tag nested inside a selectordinal branch',
    key: 'ordinal_with_html',
    values: { count: 4 },
    expectedHtml: '<strong>4th</strong> item',
  },
] as const;

function formatMessageSuite() {
  beforeAll(setupCatalogs);
  function verifyPlainTextInterpolation() {
    const view = render(FormatMessage, { key: 'hello' as Translations, values: { name: 'test' } });
    expect(view.getByText('Hello test')).toBeInTheDocument();
  }
  function plainInterpolationSuite() {
    it('interpolates values into a plain-text message', verifyPlainTextInterpolation);
  }
  describe('plain text interpolation', plainInterpolationSuite);
  // Cache reuse and reactive recompilation behavior
  it('reuses compiled formatting steps when only interpolation values change', async () => {
    const { rerender } = render(FormatMessage, { key: 'hello' as Translations, values: { name: 'first' } });
    constructors.mockClear();
    await rerender({ key: 'hello' as Translations, values: { name: 'second' } });
    expect(screen.getByText('Hello second')).toBeInTheDocument();
    expect(constructors).not.toHaveBeenCalled();
  });

  it('recompiles when the message key changes', async () => {
    const { container, rerender } = render(FormatTagB, { key: 'hello' as Translations, values: { name: 'first' } });
    await rerender({ key: 'html' as Translations, values: { name: 'second' } });
    expect(getSanitizedHTML(container)).toBe('Hello <strong>second</strong>');
  });

  it('recompiles when the active locale changes', async () => {
    render(FormatMessage, { key: 'hello' as Translations, values: { name: 'test' } });
    try {
      await locale.set('fr');
      await waitLocale('fr');
      await tick();
      expect(screen.getByText('Bonjour test')).toBeInTheDocument();
    } finally {
      await locale.set('en');
      await waitLocale('en');
    }
  });

  it('recovers after missing interpolation values become available', async () => {
    const { rerender } = render(FormatMessage, { key: 'hello' as Translations, values: {} });
    expect(screen.getByText('Hello {name}')).toBeInTheDocument();
    await rerender({ key: 'hello' as Translations, values: { name: 'recovered' } });
    expect(screen.getByText('Hello recovered')).toBeInTheDocument();
  });

  it('keeps interpolation markup as text inside a tag', () => {
    const { container } = render(FormatTagB, { key: 'html' as Translations, values: { name: '<b>literal</b>&' } });
    expect(getSanitizedHTML(container)).toBe('Hello <strong>&lt;b&gt;literal&lt;/b&gt;&amp;</strong>');
  });

  it('uses current plural values and snippet contents on each update', async () => {
    const { container, rerender } = render(FormatTagB, { key: 'plural' as Translations, values: { count: 1 } });
    await rerender({ key: 'plural' as Translations, values: { count: 5 } });
    expect(getSanitizedHTML(container)).toBe('You have <strong>5 items</strong>');
  });
  async function verifyThrowsWhenLocaleEmpty() {
    await i18n.locale.set(undefined);
    try {
      expect(() => render(FormatMessage, { key: '' as Translations })).toThrow();
    } finally {
      await i18n.locale.set('en');
    }
  }
  function verifyRawTemplateFallback() {
    const view = render(FormatMessage, { key: 'hello' as Translations });
    expect(view.getByText('Hello {name}')).toBeInTheDocument();
  }
  function verifyPlainTextWithoutSlot() {
    const view = render(FormatMessage, { key: 'html' as Translations, values: { name: 'test' } });
    expect(view.getByText('Hello test')).toBeInTheDocument();
  }
  function verifyXssEscaping() {
    const view = render(FormatMessage, { key: 'xss' as Translations });
    expect(view.getByText('<image/src/onerror=prompt(8)>')).toBeInTheDocument();
  }
  function verifyMissingKeyFallback() {
    const view = render(FormatMessage, { key: 'invalid.key' as Translations });
    expect(view.getByText('invalid.key')).toBeInTheDocument();
  }
  function verifyTagSnippetCase({
    key,
    values,
    expectedHtml,
  }: {
    key: string;
    values: InterpolationValues;
    expectedHtml: string;
  }) {
    const { container } = render(FormatTagB, { key: key as Translations, values });
    expect(stripHydrationComments(container)).toBe(expectedHtml);
  }
  function fallbackAndSafetySuite() {
    it('throws when no active locale is set', verifyThrowsWhenLocaleEmpty);
    it('falls back to the raw template when required values are omitted', verifyRawTemplateFallback);
    it('renders tag inner text plainly when no matching snippet slot is supplied', verifyPlainTextWithoutSlot);
    it('renders unsafe HTML-like strings as escaped text to prevent XSS', verifyXssEscaping);
    it('falls back to printing the raw message key when no translation exists', verifyMissingKeyFallback);
  }
  function tagSnippetSuite() {
    it.each(TAG_SNIPPET_CASES)('renders $label via the tag snippet', verifyTagSnippetCase);
  }
  describe('fallback and safety handling', fallbackAndSafetySuite);
  describe('ICU formatting with tag snippets', tagSnippetSuite);
  // Nested ICU branch escaping and quoting specs
  it('keeps caller text inside a plural branch as text, never as markup or message syntax', () => {
    const { container } = render(FormatTagB, {
      key: 'plural_with_name' as Translations,
      values: { count: 2, name: '<b>x</b> {oops' },
    });
    expect(getSanitizedHTML(container)).toBe('<strong>&lt;b&gt;x&lt;/b&gt; {oops</strong> has 2 items');
  });

  it('keeps literal apostrophes and quoted braces in a plural branch without losing its arguments', () => {
    render(FormatMessage, { key: 'plural_with_apostrophe' as Translations, values: { count: 2, name: 'N' } });
    expect(screen.getByText("Chris'N and a {brace}")).toBeInTheDocument();
  });

  it('renders tags inside a select nested in a plural as parts', () => {
    const { container } = render(FormatTagB, {
      key: 'nested_select_with_html' as Translations,
      values: { count: 2, status: 'on', name: '<i>x</i>' },
    });
    expect(getSanitizedHTML(container)).toBe('<strong>&lt;i&gt;x&lt;/i&gt;</strong> is on');
  });
}

describe('FormatMessage', formatMessageSuite);
