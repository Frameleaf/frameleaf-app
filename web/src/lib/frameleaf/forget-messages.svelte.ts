import { untrack } from 'svelte';
import { look } from '$lib/frameleaf/look.svelte';

/**
 * Frameleaf 2.0: a message at a field goes away once the field's value changes, by typing, by a password manager or
 * by code. `fields` gives each one's value and message. A message that comes together with a new value (the page
 * empties a refused password) stays. Call it while the component starts.
 */
export const forgetMessages = <Name extends string>(
  fields: () => Record<Name, [value: unknown, message: string | undefined]>,
  forget: (name: Name) => void,
) => {
  let before: ReturnType<typeof fields> | undefined;
  $effect(() => {
    const now = fields();
    untrack(() => {
      for (const name of Object.keys(now) as Name[]) {
        const [value, message] = now[name];
        if (look.isV2 && message && before && before[name][0] !== value && before[name][1] === message) {
          forget(name);
        }
      }
      before = now;
    });
  });
};
