import { fireEvent, render, screen, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import en from '$i18n/en.json';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { videoSeek } from '$lib/frameleaf/video-seek.svelte';
import CreatorWatch from './CreatorWatch.svelte';
import { creatorFixture, itemFixture } from './creators.fixture';

beforeEach(() => {
  addMessages('dev', en);
});

const captioned = itemFixture({
  captions: [
    { language: 'en', automatic: false },
    { language: 'fr', automatic: true },
  ],
  chapters: [
    { startMs: 0, title: 'Layout' },
    { startMs: 190_000, title: 'First bent' },
  ],
});

describe('CreatorWatch (FL-1900)', () => {
  it('plays the saved file with a caption track per language, the creator’s chosen first', () => {
    const { container } = render(CreatorWatch, {
      item: captioned,
      creator: creatorFixture(),
      onClose: vi.fn(),
      onChange: vi.fn(),
    });
    const tracks = [...container.querySelectorAll('track')];
    expect(tracks.map((track) => track.getAttribute('src'))).toEqual([
      expect.stringMatching(/\/media-creators\/items\/asset-1\/creators\/creator-1\/captions\/0$/),
      expect.stringMatching(/\/media-creators\/items\/asset-1\/creators\/creator-1\/captions\/1$/),
    ]);
    const choice = screen.getByRole('radiogroup', { name: 'Captions' });
    expect(choice).toHaveTextContent('French (automatic)');
    expect(screen.getByRole('radio', { name: 'English' })).toBeChecked();
    expect(screen.getByRole('button', { name: 'Turn captions off' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('jumps to a chapter and marks it as playing', async () => {
    render(CreatorWatch, { item: captioned, creator: creatorFixture(), onClose: vi.fn(), onChange: vi.fn() });
    const list = screen.getByRole('complementary', { name: 'Chapters and what’s said' });
    const chapter = within(list).getByRole('button', { name: /First bent/ });
    await fireEvent.click(chapter);
    expect(chapter).toHaveAttribute('aria-current', 'true');
  });

  it('says a video had no captions or chapters, and goes back to the creator', async () => {
    const onClose = vi.fn();
    render(CreatorWatch, { item: itemFixture(), creator: creatorFixture(), onClose, onChange: vi.fn() });
    expect(screen.getByText(/had no captions on/)).toBeInTheDocument();
    expect(screen.getByText('The creator didn’t add chapters to this video.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Turn captions on' })).toBeDisabled();
    expect(screen.queryByRole('searchbox')).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: creatorFixture().name }));
    expect(onClose).toHaveBeenCalled();
    expect(sdkMock.updateMediaWatch).not.toHaveBeenCalled();
  });

  it('starts at the moment Library search found, and says search finds words in every saved video (FL-1901)', async () => {
    videoSeek.request('asset-1', 222_000);
    const { container } = render(CreatorWatch, {
      item: { ...captioned, position: 30 },
      creator: creatorFixture(),
      onClose: vi.fn(),
      onChange: vi.fn(),
    });
    const video = container.querySelector('video')!;
    await fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(222);
    expect(videoSeek.pending).toBeNull();
    await fireEvent.input(screen.getByRole('searchbox'), { target: { value: 'tenon' } });
    expect(screen.getByText('Library search finds words in every saved video too.')).toBeInTheDocument();
  });
});
