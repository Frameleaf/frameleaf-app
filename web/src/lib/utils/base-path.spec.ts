import { apiBase, appOrigin, appPath, basePath, withBase } from '$lib/utils/base-path';

describe('base path (FL-962)', () => {
  it('is empty at the root, where every address is unchanged', () => {
    expect(basePath).toBe('');
    expect(withBase('/albums')).toBe('/albums');
    expect(appPath('/albums')).toBe('/albums');
    expect(apiBase()).toBe('/api');
  });

  it('puts app addresses under the base path', () => {
    expect(withBase('/albums/1?x=1', '/photos')).toBe('/photos/albums/1?x=1');
    expect(withBase('/', '/photos')).toBe('/photos/');
    // a route named like the base path is still one level below it
    expect(withBase('/photos', '/photos')).toBe('/photos/photos');
  });

  it('leaves full and protocol-relative addresses alone', () => {
    expect(withBase('https://example.com/x', '/photos')).toBe('https://example.com/x');
    expect(withBase('//example.com/x', '/photos')).toBe('//example.com/x');
    expect(withBase('relative', '/photos')).toBe('relative');
  });

  it('reads the app path back from the page address', () => {
    expect(appPath('/photos/albums/1', '/photos')).toBe('/albums/1');
    expect(appPath('/photos/photos/abc', '/photos')).toBe('/photos/abc');
    expect(appPath('/photos', '/photos')).toBe('/');
    expect(appPath('/photosx/a', '/photos')).toBe('/photosx/a');
  });

  it("names this app's own web address and API", () => {
    expect(appOrigin('/photos')).toBe(`${location.origin}/photos`);
    expect(apiBase('/photos')).toBe('/photos/api');
  });
});
