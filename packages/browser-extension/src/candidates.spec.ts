// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { collectCandidates, filterCandidates } from './candidates';

beforeEach(() => {
  document.body.innerHTML = '';
  document.head.innerHTML = '';
});

describe('invoked image discovery', () => {
  it('resolves against base but attributes the actual page and deduplicates variants', () => {
    document.head.innerHTML = '<base href="https://cdn.example.com/assets/">';
    document.title = 'Moodboard';
    document.body.innerHTML =
      '<img src="small.jpg" srcset="small.jpg 320w, large.jpg?token=private 1600w"><img src="small.jpg">';
    for (const image of document.querySelectorAll('img'))
      Object.defineProperty(image, 'currentSrc', {
        value: new URL(image.getAttribute('src')!, document.baseURI).href,
      });
    const result = collectCandidates(document);
    expect(result.map((item) => item.url)).toEqual([
      'https://cdn.example.com/assets/large.jpg?token=private',
      'https://cdn.example.com/assets/small.jpg',
    ]);
    expect(result[0]).toMatchObject({
      width: 1600,
      title: 'Moodboard',
      kind: 'image',
    });
    expect(result[0].pageUrl).not.toContain('cdn.example.com');
    expect(new Set(result.map((item) => item.id)).size).toBe(2);
  });
  it('includes available lazy images (over their placeholder) and CSS backgrounds without loading anything', () => {
    document.body.innerHTML =
      '<img src="https://images.example.com/normal.jpg" data-src="https://images.example.com/lazy.jpg"><div style="background-image: url(https://images.example.com/background.png)"></div>';
    Object.defineProperty(document.querySelector('img'), 'currentSrc', {
      value: 'https://images.example.com/current.webp',
    });
    expect(collectCandidates(document).map((item) => item.url)).toEqual(
      expect.arrayContaining([
        'https://images.example.com/lazy.jpg',
        'https://images.example.com/background.png',
      ]),
    );
    document.querySelector('img')!.removeAttribute('data-src');
    expect(collectCandidates(document).map((item) => item.url)).toContain(
      'https://images.example.com/current.webp',
    );
  });
  it('finds direct image links around previews and filters several formats together', () => {
    document.head.innerHTML = '<base href="https://images.example.com/">';
    document.body.innerHTML = `
      <a href="original.JPG?download=1"><picture><img src="preview.webp"></picture></a>
      <a href="gallery"><img src="other.png"></a>
      <a href="https://user:secret@images.example.com/private.jpg"><img src="safe.gif"></a>
      <a href="unrelated.jpg">Unrelated image link</a>
    `;
    for (const image of document.querySelectorAll('img'))
      Object.defineProperty(image, 'currentSrc', { value: '' });
    const candidates = collectCandidates(document);
    expect(candidates.map(({ url }) => url)).toEqual([
      'https://images.example.com/original.JPG?download=1',
      'https://images.example.com/preview.webp',
      'https://images.example.com/other.png',
      'https://images.example.com/safe.gif',
    ]);
    expect(
      filterCandidates(candidates, { formats: ['jpeg', 'png'] }).map(
        ({ url }) => url,
      ),
    ).toEqual([
      'https://images.example.com/original.JPG?download=1',
      'https://images.example.com/other.png',
    ]);
  });

  it('rejects privileged schemes, credentials and oversized inline images', () => {
    for (const url of [
      'javascript:alert(1)',
      'file:///private/photo.jpg',
      'https://user:password@example.com/a.jpg',
      'data:text/html,hello',
      'data:image/png;base64,' + 'a'.repeat(262144),
    ]) {
      const img = document.createElement('img');
      img.src = url;
      document.body.append(img);
    }
    expect(collectCandidates(document)).toEqual([]);
  });
  it('keeps commas in URLs and allows bounded image data', () => {
    document.body.innerHTML =
      '<img srcset="https://example.com/a,b.jpg 1280w, https://example.com/small.jpg 640w"><img src="data:image/png;base64,YQ==">';
    expect(collectCandidates(document).map((item) => item.url)).toEqual(
      expect.arrayContaining([
        'https://example.com/a,b.jpg',
        'data:image/png;base64,YQ==',
      ]),
    );
  });
  it('accepts same-origin blobs only and skips oversized srcsets', () => {
    const origin = new URL(document.URL).origin;
    document.body.innerHTML = `<img src="blob:${origin}/local"><img src="blob:https://other.example.com/foreign"><img src="blob:null/opaque">`;
    const image = document.createElement('img');
    image.setAttribute(
      'srcset',
      ' '.repeat(65537) + 'https://example.com/oversized.jpg 100w',
    );
    document.body.append(image);
    expect(collectCandidates(document).map((item) => item.url)).toEqual([
      `blob:${origin}/local`,
    ]);
  });
  it('uses matching picture sources and finite positive dimension hints', () => {
    document.body.innerHTML =
      '<picture><source srcset="https://example.com/full.avif 2000w"><img src="https://example.com/fallback.jpg" srcset="https://example.com/bad.jpg NaNw, https://example.com/negative.jpg -20w"></picture>';
    const result = collectCandidates(document);
    expect(result[0]).toMatchObject({
      url: 'https://example.com/full.avif',
      width: 2000,
    });
    expect(
      result.find((item) => item.url.endsWith('bad.jpg'))?.width,
    ).toBeUndefined();
    expect(
      result.find((item) => item.url.endsWith('negative.jpg'))?.width,
    ).toBeUndefined();
  });
  it('bounds discovery and rejects unproven dimensions when filtering', () => {
    const fragment = document.createDocumentFragment();
    for (let index = 0; index < 1100; index++) {
      const img = document.createElement('img');
      img.src = `https://example.com/${index}.png`;
      fragment.append(img);
    }
    document.body.append(fragment);
    const result = collectCandidates(document);
    expect(result).toHaveLength(1000);
    expect(filterCandidates(result, { minWidth: 500 })).toEqual([]);
    expect(filterCandidates(result, { formats: ['png'] })).toHaveLength(1000);
    expect(filterCandidates(result, { formats: ['jpeg'] })).toEqual([]);
  });
});

describe('page furniture is left out', () => {
  const urls = () => collectCandidates(document).map((item) => item.url);
  it('drops tracking pixels, icons, logos and menu pictures, and keeps the photos', () => {
    document.body.innerHTML = `
      <img src="https://a.example/pixel.gif" width="1" height="1">
      <img src="https://a.example/small.png" width="32" height="32">
      <img src="https://a.example/brand.png" class="site-logo" width="200" height="60">
      <img src="https://a.example/mark.svg">
      <nav><img src="https://a.example/menu.jpg" width="300" height="200"></nav>
      <header><img src="https://a.example/hero.jpg" width="1200" height="600"></header>
      <img src="https://a.example/photo.jpg" width="800" height="600">
      <img src="https://a.example/iconic-photo.jpg" alt="Iconic" width="300" height="300">
      <img src="https://a.example/unknown.jpg">
      <div class="icon" style="background-image: url(https://a.example/sheet.png)"></div>`;
    expect(urls().sort()).toEqual([
      'https://a.example/hero.jpg',
      'https://a.example/iconic-photo.jpg',
      'https://a.example/photo.jpg',
      'https://a.example/unknown.jpg',
    ]);
  });
  it('keeps a lazy image whose placeholder is tiny, by the size it is shown at', () => {
    document.body.innerHTML =
      '<img src="data:image/gif;base64,R0lGOD" data-src="https://a.example/real.jpg" width="640" height="480">';
    expect(urls()).toEqual(['https://a.example/real.jpg']);
  });
  it('offers one image once, at the largest size the page serves', () => {
    document.body.innerHTML = `
      <picture>
        <source srcset="https://a.example/p-400.webp 400w, https://a.example/p-1600.webp 1600w">
        <img src="https://a.example/p-400.jpg" srcset="https://a.example/p-800.jpg 800w">
      </picture>
      <img src="https://a.example/q.jpg" srcset="https://a.example/q.jpg 1x, https://a.example/q@2x.jpg 2x">`;
    expect(urls().sort()).toEqual([
      'https://a.example/p-1600.webp',
      'https://a.example/q@2x.jpg',
    ]);
  });
});
