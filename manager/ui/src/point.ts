/**
 * Nothing stops a step without a word (FL-2498): the part that is missing says so, lights up and gets the keyboard.
 * Nothing here changes what a step does; it only runs before one that could not go on.
 */
const FIELD =
  'input:not(:disabled):not([readonly]), select:not(:disabled), textarea:not(:disabled)';

export function clearMissed() {
  for (const part of document.querySelectorAll('[data-missed]')) {
    part.removeAttribute('data-missed');
    part.querySelector(':scope > .missed-note')?.remove();
  }
}

function say(part: Element | null, text: string) {
  clearMissed();
  if (!part) return;
  for (
    let fold = part.closest('details');
    fold;
    fold = fold.parentElement?.closest('details') ?? null
  )
    fold.open = true;
  const note = document.createElement('span');
  note.className = 'missed-note';
  note.setAttribute('role', 'alert');
  note.textContent = text;
  part.append(note);
  part.setAttribute('data-missed', '');
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  part.scrollIntoView({ block: 'center', behavior: calm ? 'auto' : 'smooth' });
  (part.matches(FIELD)
    ? (part as HTMLElement)
    : part.querySelector<HTMLElement>(FIELD)
  )?.focus({ preventScroll: true });
  if (!calm)
    part.animate(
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
}

/** True when something is still missing. Each need: is it missing, the part to light up, and what to say. */
export function blocked(
  ...needs: [missing: unknown, part: string, text: string][]
): boolean {
  const need = needs.find(([missing]) => missing);
  if (need)
    say(
      [...document.querySelectorAll(need[1])].at(-1) ??
        document.querySelector('.wizard-footer'),
      need[2],
    );
  else clearMissed();
  return !!need;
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
  let said = false;
  addEventListener(
    'invalid',
    (event) => {
      event.preventDefault();
      if (said) return; // only the first one: a form reports every field it refuses
      said = true;
      setTimeout(() => (said = false));
      const field = event.target as HTMLInputElement;
      say(
        field.closest('.field, .st-field, .radio-card') ?? field.parentElement,
        refusal(field),
      );
    },
    true,
  );
  addEventListener('input', clearMissed);
  addEventListener('change', clearMissed);
}
