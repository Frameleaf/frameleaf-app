import * as testingLibrary from '@testing-library/svelte';
import userEventLib from '@testing-library/user-event';
import { tick as flushSvelte } from 'svelte';
import { describe, expect, it } from 'vitest';
import FocusTrapFixture from '$lib/actions/__test__/FocusTrapTest.svelte';
import { setDefaultTabbleOptions as configureTabbable } from '$lib/utils/focus-util';

const { render, screen } = testingLibrary;
const tick = flushSvelte;
configureTabbable({ displayCheck: 'none' });

const mountFocusTrap = async (props: { show: boolean; active?: boolean; initialFocus?: 'first' | 'container' }) => {
  const view = render(FocusTrapFixture, props);
  await flushSvelte();
  return view;
};

function focusTrapSuite() {
  const actor = userEventLib.setup();
  function initialFocusAndWrappingSuite() {
    it('moves focus to the first tabbable child when active', async () => {
      await mountFocusTrap({ show: true });
      expect(document.activeElement).toBe(screen.getByTestId('one'));
    });
    // FL-2304: the viewer starts on itself, not on its first control (Close), so Space is its own.
    it('focuses the container itself when asked, and Tab then goes to the first control', async () => {
      await mountFocusTrap({ show: true, initialFocus: 'container' });
      expect(document.activeElement).toBe(screen.getByTestId('trap'));
      await actor.keyboard('{Tab}');
      expect(document.activeElement).toBe(screen.getByTestId('one'));
    });
    it('leaves focus on document.body when mounted inactive', async () => {
      await mountFocusTrap({ show: true, active: false });
      expect(document.activeElement).toBe(document.body);
    });
    it('wraps backward tabbing from the first control to the last control', async () => {
      await mountFocusTrap({ show: true });
      await actor.keyboard('{Shift}{Tab}{/Shift}');
      expect(document.activeElement).toBe(screen.getByTestId('three'));
    });
    it('wraps forward tabbing from the last control back to the first control', async () => {
      await mountFocusTrap({ show: true });
      screen.getByTestId('three').focus();
      await actor.keyboard('{Tab}');
      expect(document.activeElement).toBe(screen.getByTestId('one'));
    });
  }
  describe('initial focus and tab wrapping', initialFocusAndWrappingSuite);
  // Sentinel focusability and ARIA visibility behavior
  describe('the sentinels', () => {
    const SENTINELS = { start: '[data-focus-trap="start"]', end: '[data-focus-trap="end"]' } as const;
    const sentinel = (which: 'start' | 'end') => document.querySelector<HTMLElement>(SENTINELS[which])!;
    const onSentinel = () =>
      document.activeElement instanceof HTMLElement && !!document.activeElement.dataset.focusTrap;

    // Left tabbable they were two invisible stops in whatever an inactive trap wraps (the library
    // rail on desktop).
    it('are no tab stops, and are kept from assistive technology, while the trap is inactive', async () => {
      render(FocusTrapFixture, { show: true, active: false });
      await tick();

      for (const which of ['start', 'end'] as const) {
        expect(sentinel(which)).toHaveAttribute('tabindex', '-1');
        expect(sentinel(which)).toHaveAttribute('aria-hidden', 'true');
      }
      const stops: (string | undefined)[] = [];
      for (let step = 0; step < 4; step++) {
        await actor.tab();
        expect(onSentinel()).toBe(false);
        stops.push((document.activeElement as HTMLElement).dataset.testid ?? document.activeElement?.textContent ?? '');
      }
      // Open, the two controls inside, then out again: nothing in between.
      expect(stops.slice(0, 3)).toEqual(['Open', 'one', 'three']);
      for (let step = 0; step < 3; step++) {
        await actor.tab({ shift: true });
        expect(onSentinel()).toBe(false);
      }
    });

    it('catch focus once a trap created inactive is activated, and stop when it is deactivated', async () => {
      const { rerender } = render(FocusTrapFixture, { show: true, active: false });
      await tick();

      await rerender({ active: true });
      await tick();
      for (const which of ['start', 'end'] as const) {
        expect(sentinel(which)).toHaveAttribute('tabindex', '0');
        // a tabbable node is never hidden from assistive technology
        expect(sentinel(which)).toHaveAttribute('aria-hidden', 'false');
      }
      expect(document.activeElement).toEqual(screen.getByTestId('one'));
      await actor.tab({ shift: true });
      expect(document.activeElement).toEqual(screen.getByTestId('three'));
      await actor.tab();
      expect(document.activeElement).toEqual(screen.getByTestId('one'));

      await rerender({ active: false });
      await tick();
      for (const which of ['start', 'end'] as const) {
        expect(sentinel(which)).toHaveAttribute('tabindex', '-1');
        expect(sentinel(which)).toHaveAttribute('aria-hidden', 'true');
      }
      await actor.tab({ shift: true });
      expect(onSentinel()).toBe(false);
    });

    it('never hold focus or draw a ring in an active trap', async () => {
      render(FocusTrapFixture, { show: true });
      await tick();

      for (const shift of [true, true, false, false, false]) {
        await actor.tab({ shift });
        expect(onSentinel()).toBe(false);
      }
      expect(sentinel('start').style.outline).toContain('none');
      expect(sentinel('end').style.outline).toContain('none');
    });
  });
  // Trigger focus restoration when closing the trap
  function focusRestorationSuite() {
    it('returns focus to the trigger control after closing the trap', async () => {
      render(FocusTrapFixture, { show: false });
      const triggerButton = screen.getByText('Open');
      await actor.click(triggerButton);
      await flushSvelte();
      expect(document.activeElement).toBe(screen.getByTestId('one'));
      screen.getByText('Close').click();
      await flushSvelte();
      expect(document.activeElement).toBe(triggerButton);
    });
  }
  describe('focus restoration', focusRestorationSuite);
}

describe('focusTrap', focusTrapSuite);
