import { render, screen } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import en from '../../../../../i18n/en.json';
import ActivityStatus from './ActivityStatus.svelte';

it('names the like and comment buttons for screen readers (FL-2121)', async () => {
  addMessages('dev', en);
  const props = { isLiked: null, numberOfComments: 0, numberOfLikes: 0, disabled: false, onFavorite: vi.fn() };
  const { rerender } = render(ActivityStatus, props);
  expect(screen.getByRole('button', { name: 'Like' })).toHaveAttribute('aria-pressed', 'false');
  expect(screen.getByRole('button', { name: 'Comments' })).toBeInTheDocument();

  await rerender({ ...props, isLiked: { id: 'like' } as never, numberOfLikes: 2, numberOfComments: 3 });
  expect(screen.getByRole('button', { name: 'Like, 2' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('button', { name: 'Comments, 3' })).toBeInTheDocument();
});
