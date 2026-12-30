// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';

it('follows the browser’s light or dark theme while a page is open', async () => {
  const dark = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal('matchMedia', () => dark);
  const theme = './theme'; // a page script, not a module
  await import(/* @vite-ignore */ theme);
  const root = document.documentElement.classList;
  expect(root.contains('dark')).toBe(true);
  dark.matches = false;
  dark.dispatchEvent(new Event('change'));
  expect(root.contains('dark')).toBe(false);
  vi.unstubAllGlobals();
});
