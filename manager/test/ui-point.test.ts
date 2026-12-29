import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { blocked, clearMissed, refusal, watchForms } from '../ui/src/point.js';

const field = (validity: Partial<ValidityState>, more = {}) =>
  refusal({
    type: 'text',
    value: '',
    min: '',
    max: '',
    minLength: 12,
    validity: validity as ValidityState,
    dataset: {} as DOMStringMap,
    ...more,
  });

test('a refused field says why, in Manager’s own words', () => {
  assert.equal(
    field({ tooShort: true }, { type: 'password', value: 'short' }),
    'Use at least 12 characters. This has 5.',
  );
  assert.equal(
    field({ valueMissing: true }, { type: 'password' }),
    'Enter the password to continue.',
  );
  assert.equal(
    field({ valueMissing: true }, { dataset: { empty: 'Enter your name.' } }),
    'Enter your name.',
  );
  assert.equal(
    field({ typeMismatch: true }),
    'Enter a valid email address, like name@example.com.',
  );
  assert.equal(
    field({ rangeUnderflow: true }, { min: '1024', max: '65535' }),
    'Enter a number from 1024 to 65535.',
  );
});

/** As much of a page as pointing at a missing part needs; the browser walk covers the real one. */
class Part {
  attributes = new Map<string, string>();
  children: Part[] = [];
  parent: Part | null = null;
  textContent = '';
  className = '';
  isConnected = true;
  focused = false;
  type = 'text';
  value = '';
  name = '';
  dataset: Record<string, string> = {};
  validity = { valid: true } as ValidityState;
  constructor(
    readonly order = 0,
    readonly shown = true,
  ) {}
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  append(child: Part) {
    this.children.push(child);
    child.parent = this;
  }
  remove() {
    if (this.parent)
      this.parent.children = this.parent.children.filter((c) => c !== this);
  }
  get parentElement() {
    return this.parent;
  }
  closest(): Part | null {
    return null;
  }
  checkVisibility() {
    return this.shown;
  }
  compareDocumentPosition(other: Part) {
    return other.order > this.order ? 4 : 2;
  }
  matches() {
    return true;
  }
  focus() {
    this.focused = true;
  }
  scrollIntoView() {}
  animate() {}
  get said() {
    return this.children
      .filter((child) => child.className === 'missed-note')
      .map((child) => child.textContent)
      .join();
  }
}

function page(parts: Record<string, Part>) {
  const listeners: Record<string, (event: unknown) => void> = {};
  Object.assign(globalThis, {
    document: {
      body: parts.body ?? new Part(),
      querySelector: (selector: string) => parts[selector] ?? null,
      querySelectorAll: (selector: string) =>
        parts[selector] ? [parts[selector]] : [],
      createElement: () => new Part(),
    },
    matchMedia: () => ({ matches: false }),
    addEventListener: (name: string, run: (event: unknown) => void) =>
      (listeners[name] = run),
  });
  return listeners;
}
afterEach(() => clearMissed());

test('everything that is missing is marked at once, and the first on the page gets the keyboard', () => {
  const box = new Part(2);
  const folder = new Part(1);
  page({ box, folder });
  const needs = { box: true, folder: true };
  const ask = () =>
    blocked(() => [
      [needs.box, 'box', 'Check the box.'],
      [needs.folder, 'folder', 'Choose a folder.'],
    ]);
  assert.equal(ask(), true);
  assert.deepEqual(
    [box.said, folder.said],
    ['Check the box.', 'Choose a folder.'],
  );
  assert.deepEqual([box.focused, folder.focused], [false, true]);
  needs.box = needs.folder = false;
  assert.equal(ask(), false);
  assert.deepEqual([box.said, folder.said], ['', '']);
});

test('a message goes when the value is set in code, and stays for what is still missing', async () => {
  const box = new Part(1);
  const folder = new Part(2);
  page({ box, folder });
  const needs = { box: true, folder: true };
  blocked(() => [
    [needs.box, 'box', 'Check the box.'],
    [needs.folder, 'folder', 'Choose a folder.'],
  ]);
  needs.folder = false;
  await new Promise((done) => setTimeout(done, 400));
  assert.deepEqual([box.said, folder.said], ['Check the box.', '']);
  assert.equal(folder.attributes.has('data-missed'), false);
});

test('a stop is never silent, also when the part is not on the page or not visible', () => {
  const main = new Part();
  page({ '#main': main });
  assert.equal(
    blocked(() => [[true, 'gone', 'Try again.']]),
    true,
  );
  assert.equal(main.said, 'Try again.');
  const footer = new Part();
  page({ hidden: new Part(0, false), '.wizard-footer': footer });
  assert.equal(
    blocked(() => [[true, 'hidden', 'Try again.']]),
    true,
  );
  assert.equal(footer.said, 'Try again.');
});

test('a form says what is wrong with every field, and follows what is typed', async () => {
  const listeners = page({});
  watchForms();
  const refuse = (order: number, more: Partial<Part>) => {
    const host = new Part(order);
    const field = Object.assign(new Part(order), more);
    host.append(field);
    let bubble = true;
    listeners.invalid!({
      target: field,
      preventDefault: () => (bubble = false),
    });
    assert.equal(bubble, false, 'the browser’s own bubble stays away');
    return { host, field };
  };
  const name = refuse(1, {
    validity: { valid: false, valueMissing: true } as ValidityState,
    dataset: { empty: 'Enter a name.' },
  });
  const password = refuse(2, {
    validity: { valid: false, tooShort: true } as ValidityState,
    value: 'short',
    ...{ minLength: 14 },
  });
  await new Promise((done) => setTimeout(done, 10));
  assert.equal(name.host.said, 'Enter a name.');
  assert.equal(password.host.said, 'Use at least 14 characters. This has 5.');
  name.field.validity = { valid: true } as ValidityState;
  password.field.value = 'longer';
  listeners.input!({});
  assert.equal(name.host.said, '');
  assert.equal(password.host.said, 'Use at least 14 characters. This has 6.');
});
