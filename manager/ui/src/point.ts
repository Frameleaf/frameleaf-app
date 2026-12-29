/**
 * Nothing stops a step without a word (FL-2498): every part that is missing says so and lights up, and the first one
 * gets the keyboard. Nothing here changes what a step does; it only runs before one that could not go on.
 */
const FIELD =
  'input:not(:disabled):not([readonly]), select:not(:disabled), textarea:not(:disabled)';

/** Is it missing, the part to light up, and what to say. */
export type Need = [missing: unknown, part: string, text: string];
type Mark = {
  part: Element;
  note: HTMLElement;
  /** What is still wrong, or null once it isn't. */
  why: () => string | null;
};
let marks: Mark[] = [];
let collecting = false;
let timer: ReturnType<typeof setInterval> | undefined;

function unmark({ part, note }: Mark) {
  note.remove();
  part.removeAttribute('data-missed');
}

export function clearMissed() {
  marks.forEach(unmark);
  marks = [];
  clearInterval(timer);
  timer = undefined;
}

/** A message goes when what it asks for is there, whether it was typed, picked or filled in by Manager. */
function follow() {
  marks = marks.filter((mark) => {
    const text = mark.part.isConnected ? mark.why() : null;
    if (text === null) {
      unmark(mark);
      return false;
    }
    if (mark.note.textContent !== text) {
      mark.note.removeAttribute('role'); // it was read out once, not again for every letter
      mark.note.textContent = text;
    }
    return true;
  });
  if (!marks.length) clearMissed();
}

/** The part itself or, when it isn't on the page, something that always is: a message is never lost. */
function partOf(selector: string): Element {
  const part = [...document.querySelectorAll(selector)].at(-1);
  for (
    let fold = part?.closest('details');
    fold;
    fold = fold.parentElement?.closest('details') ?? null
  )
    fold.open = true;
  if (part?.checkVisibility()) return part;
  return (
    [...document.querySelectorAll('dialog[open]')].at(-1) ??
    document.querySelector('.wizard-footer') ??
    document.querySelector('#main') ??
    document.body
  );
}

function mark(part: Element, text: string, why: Mark['why']) {
  if (marks.some((other) => other.part === part)) return;
  const note = document.createElement('span');
  note.className = 'missed-note';
  note.setAttribute('role', 'alert');
  note.textContent = text;
  part.append(note);
  part.setAttribute('data-missed', '');
  marks.push({ part, note, why });
}

/** Goes to the first marked part on the page. */
function show() {
  if (!marks.length) return;
  marks.sort((a, b) =>
    a.part.compareDocumentPosition(b.part) & 4 /* b follows a */ ? -1 : 1,
  );
  const { part, note } = marks[0]!;
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  note.scrollIntoView({ block: 'center', behavior: calm ? 'auto' : 'smooth' });
  (part.matches(FIELD)
    ? (part as HTMLElement)
    : part.querySelector<HTMLElement>(FIELD)
  )?.focus({ preventScroll: true });
  if (!calm)
    for (const each of marks)
      each.part.animate(
        {
          transform: [
            'none',
            'translateX(-8px)',
            'translateX(7px)',
            'translateX(-4px)',
            'none',
          ],
        },
        { duration: 400, easing: 'ease-out' },
      );
  // Values are also set in code, by the folder pickers for one, and that fires no event.
  timer ??= setInterval(follow, 250);
}

/**
 * True when something is still missing; all of it is marked at once, with the fields the form refuses.
 * `needs` is asked again while a message is on the page, so it must read the current values.
 */
export function blocked(needs: () => Need[], form?: string): boolean {
  clearMissed();
  const missing = needs().filter(([is]) => is);
  for (const [, part, text] of missing)
    mark(
      partOf(part),
      text,
      () => needs().find(([is, where]) => is && where === part)?.[2] ?? null,
    );
  collecting = true;
  const refused =
    !!form &&
    document.querySelector<HTMLFormElement>(form)?.checkValidity() === false;
  collecting = false;
  show();
  return missing.length > 0 || refused;
}

/** Why the browser refuses a field, in Manager's own words. */
export function refusal(
  field: Pick<
    HTMLInputElement,
    'type' | 'value' | 'min' | 'max' | 'minLength' | 'validity' | 'dataset'
  >,
): string {
  const { validity } = field;
  if (validity.tooShort)
    return `Use at least ${field.minLength} characters. This has ${field.value.length}.`;
  if (validity.valueMissing)
    return (
      field.dataset.empty ??
      (field.type === 'password'
        ? 'Enter the password to continue.'
        : 'Fill this in to continue.')
    );
  if (validity.typeMismatch)
    return 'Enter a valid email address, like name@example.com.';
  if (validity.rangeUnderflow || validity.rangeOverflow || validity.badInput)
    return `Enter a number from ${field.min} to ${field.max}.`;
  return 'Check this to continue.';
}

/** Takes over the browser's own bubbles, for every form in Manager. */
export function watchForms() {
  let last: HTMLInputElement | undefined;
  addEventListener(
    'invalid',
    (event) => {
      event.preventDefault();
      const field = event.target as HTMLInputElement;
      if (!collecting) {
        // A form reports every field it refuses, one after the other.
        collecting = true;
        clearMissed();
        setTimeout(() => {
          collecting = false;
          last = undefined;
          show();
        });
      }
      // One message for a group of choices, not one for each.
      if (field.type === 'radio' && field.name === last?.name) return;
      last = field;
      mark(
        field.closest('.field, .st-field, .radio-card') ??
          field.parentElement ??
          partOf('#main'),
        refusal(field),
        () => (field.validity.valid ? null : refusal(field)),
      );
    },
    true,
  );
  addEventListener('input', follow);
  addEventListener('change', follow);
}
