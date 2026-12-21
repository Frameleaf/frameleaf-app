import { fireEvent, render } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import StarRatingControl from '$lib/elements/StarRating.svelte';

const StarRating = StarRatingControl;

const mountRating = (readOnly: boolean) => render(StarRating, { count: 3, rating: 2, readOnly, onRating: vi.fn() });

function queryRadios(view: ReturnType<typeof mountRating>) {
  return view.getAllByRole('radio') as HTMLInputElement[];
}

function queryStarLabels(view: ReturnType<typeof mountRating>) {
  return view.getAllByTestId('star') as HTMLLabelElement[];
}

function verifyInteractiveStars() {
  const view = mountRating(false);

  const wrapper = view.getByTestId('star-container');
  expect(wrapper.className).toBe('flex flex-row');

  const radios = queryRadios(view);
  const starLabels = queryStarLabels(view);
  const screenReaderTexts = view.getAllByText('rating_count');

  expect(radios).toHaveLength(3);
  expect(starLabels).toHaveLength(3);
  expect(screenReaderTexts).toHaveLength(3);
  // clearing belongs to whoever shows the stars (the viewer's rating row has its own Clear)
  expect(view.queryByRole('button')).toBeNull();

  expect(radios.map((input) => input.checked)).toEqual([false, true, false]);

  for (let idx = 0; idx < radios.length; idx += 1) {
    const input = radios[idx];
    expect(input.id).toBe(starLabels[idx].htmlFor);
    expect(input.name).toBe('stars');
    expect(input.value).toBe(String(idx + 1));
    expect(input.disabled).toBe(false);
    expect(input.className).toBe('sr-only');
  }

  // Check the label attributes: the set stars carry `filled` (the viewer's warm star colour).
  for (let idx = 0; idx < starLabels.length; idx += 1) {
    const labelEl = starLabels[idx];
    expect(labelEl.className).toBe(idx < 2 ? 'cursor-pointer filled' : 'cursor-pointer');
    expect(labelEl.tabIndex).toBe(-1);
  }
}

function verifyReadOnlyStars() {
  const view = mountRating(true);

  const radios = queryRadios(view);
  const starLabels = queryStarLabels(view);

  expect(radios).toHaveLength(3);
  expect(starLabels).toHaveLength(3);
  expect(view.queryByRole('button')).toBeNull();
  expect(radios.map((input) => input.checked)).toEqual([false, true, false]);

  for (let idx = 0; idx < radios.length; idx += 1) {
    expect(radios[idx].id).toBe(starLabels[idx].htmlFor);
    expect(radios[idx].disabled).toBe(true);
  }

  for (let idx = 0; idx < starLabels.length; idx += 1) {
    expect(starLabels[idx].className).toBe(idx < 2 ? 'filled' : '');
  }
}

async function verifyPendingRatingCanceledOnUnmount() {
  vi.useFakeTimers();

  const onRating = vi.fn();
  const component = render(StarRating, { rating: 2, onRating });

  try {
    await fireEvent.change(component.getAllByRole('radio')[3], { target: { checked: true } });
    component.unmount();
    await vi.advanceTimersByTimeAsync(300);
    expect(onRating).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
}

function starRatingSuite() {
  it('renders interactive star radio inputs, linked labels, and filled states', verifyInteractiveStars);

  it('disables star inputs and drops pointer cursors in read-only mode', verifyReadOnlyStars);

  it('cancels a pending rating when the control is removed', verifyPendingRatingCanceledOnUnmount);
}

describe('StarRating', starRatingSuite);
