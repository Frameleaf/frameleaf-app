import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { getIntersectionObserverMock } from '$lib/__mocks__/intersection-observer.mock';
import TestWrapper from '$lib/components/TestWrapper.svelte';
import Combobox from './Combobox.svelte';

const options = ['Alpha', 'Beta', 'Alpine'].map((label) => ({ label, value: label }));
let observer: ReturnType<typeof getIntersectionObserverMock>;
beforeEach(() => {
  observer = getIntersectionObserverMock();
  vi.stubGlobal('IntersectionObserver', observer);
  vi.stubGlobal('visualViewport', { height: 800, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('keeps case-insensitive filtering, exact creation matching, selection and clearing', async () => {
  const onSelect = vi.fn();
  render(TestWrapper, {
    component: Combobox,
    componentProps: { label: 'Choice', options, allowCreate: true, defaultFirstOption: true, onSelect },
  });
  const input = screen.getByRole('combobox');
  await fireEvent.focus(input);
  await fireEvent.input(input, { target: { value: 'AL' } });
  expect(screen.getAllByRole('option').map((option) => option.textContent?.trim())).toEqual(['AL', 'Alpha', 'Alpine']);
  await fireEvent.input(input, { target: { value: 'Alpha' } });
  expect(screen.getAllByRole('option')).toHaveLength(1);
  await fireEvent.keyDown(input, { key: 'Enter' });
  expect(onSelect).toHaveBeenLastCalledWith(options[0]);
  await fireEvent.click(screen.getByRole('button', { name: 'clear_value' }));
  expect(onSelect).toHaveBeenLastCalledWith(undefined);
});

it('keeps keyboard selection within a replacement options list', async () => {
  const onSelect = vi.fn();
  const props = { label: 'Choice', options, onSelect };
  const view = render(TestWrapper, { component: Combobox, componentProps: props });
  const input = screen.getByRole('combobox');
  await fireEvent.focus(input);
  await fireEvent.keyDown(input, { key: 'ArrowUp' });
  await waitFor(() => expect(screen.getByRole('option', { name: 'Alpine' })).toHaveAttribute('aria-selected', 'true'));
  await view.rerender({ componentProps: { ...props, options: [options[0]] } });
  await waitFor(() => expect(screen.getByRole('option', { name: 'Alpha' })).toHaveAttribute('aria-selected', 'true'));
  await fireEvent.keyDown(input, { key: 'Enter' });
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(options[0]);
});

it('leaves an empty option list unselected', async () => {
  const onSelect = vi.fn();
  render(TestWrapper, { component: Combobox, componentProps: { label: 'Choice', options: [], onSelect } });
  const input = screen.getByRole('combobox');
  await fireEvent.focus(input);
  await fireEvent.keyDown(input, { key: 'ArrowDown' });
  await fireEvent.keyDown(input, { key: 'Enter' });
  expect(onSelect).not.toHaveBeenCalled();
});

it('ignores an empty observer update and disconnects on teardown', () => {
  const view = render(TestWrapper, { component: Combobox, componentProps: { label: 'Choice', options } });
  const [callback] = observer.mock.calls[0] as unknown as [IntersectionObserverCallback];
  expect(() => callback([], {} as IntersectionObserver)).not.toThrow();
  view.unmount();
  expect(observer.mock.results[0].value.disconnect).toHaveBeenCalledOnce();
});

it('opens on the chosen option, in view, and keeps it when closed unchanged', async () => {
  const zones = ['UTC', 'Europe/Paris', 'America/Edmonton', 'Asia/Tokyo'].map((label) => ({ label, value: label }));
  const onSelect = vi.fn();
  const scrolled = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {});
  render(TestWrapper, {
    component: Combobox,
    componentProps: { label: 'Taken in', options: zones, selectedOption: zones[2], onSelect },
  });
  const input = screen.getByRole<HTMLInputElement>('combobox');
  expect(input.value).toBe('America/Edmonton');

  await fireEvent.focus(input);
  // the field keeps the choice and the list shows every zone with the choice highlighted and scrolled to
  expect(input.value).toBe('America/Edmonton');
  expect(screen.getAllByRole('option')).toHaveLength(4);
  await waitFor(() =>
    expect(screen.getByRole('option', { name: 'America/Edmonton' })).toHaveAttribute('aria-selected', 'true'),
  );
  expect(scrolled.mock.contexts).toContain(screen.getByRole('option', { name: 'America/Edmonton' }));

  await fireEvent.keyDown(input, { key: 'Escape' });
  expect(screen.queryAllByRole('option')).toHaveLength(0);
  expect(input.value).toBe('America/Edmonton');
  expect(onSelect).not.toHaveBeenCalled();

  // typing still searches, and Escape after a search shows the choice again
  await fireEvent.input(input, { target: { value: 'Tok' } });
  expect(screen.getAllByRole('option').map((option) => option.textContent?.trim())).toEqual(['Asia/Tokyo']);
  await fireEvent.keyDown(input, { key: 'Escape' });
  expect(input.value).toBe('America/Edmonton');
});

it('lets Escape reach the dialog once its list is closed, and keeps it only while the list is open (FL-2327)', async () => {
  const reached = vi.fn((event: KeyboardEvent) => event.defaultPrevented);
  document.addEventListener('keydown', reached);
  try {
    render(TestWrapper, { component: Combobox, componentProps: { label: 'Tag to add', options } });
    const input = screen.getByRole('combobox');

    // focus opens the list: the first Escape closes the list only, so the dialog stays
    await fireEvent.focus(input);
    expect(input).toHaveAttribute('aria-expanded', 'true');
    expect(await fireEvent.keyDown(input, { key: 'Escape' })).toBe(false);
    expect(input).toHaveAttribute('aria-expanded', 'false');
    expect(reached).not.toHaveBeenCalled();

    // with the list closed, Escape is neither stopped nor marked handled: a native dialog cancels on it
    expect(await fireEvent.keyDown(input, { key: 'Escape' })).toBe(true);
    expect(reached).toHaveBeenCalledOnce();
    expect(reached).toHaveReturnedWith(false);

    // the same from a control inside the field that is not the text box (the clear button's wrapper)
    expect(await fireEvent.keyDown(input.parentElement!, { key: 'Escape' })).toBe(true);
    expect(reached).toHaveBeenCalledTimes(2);
  } finally {
    document.removeEventListener('keydown', reached);
  }
});
