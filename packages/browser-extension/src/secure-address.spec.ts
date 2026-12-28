import { describe, expect, it, vi } from 'vitest';
import {
  findSecureAddress,
  isSecureAddressOf,
  plainHomeAddress,
} from './secure-address';

const plain = 'http://192.168.1.10:2283';
const secure = 'https://192-168-1-10.abc123.frameleaf.net:2443';
const server = (localHttps: unknown, ping: () => Promise<Response>) =>
  vi.fn(async (url: string | URL | Request) =>
    String(url).endsWith('/api/server/config')
      ? Response.json({ frameleaf: { localHttps } })
      : ping(),
  );
const answers = async () => new Response();

describe('the secure address at home (FL-2476)', () => {
  it.each([
    ['192.168.1.10:2283', plain],
    ['http://192.168.1.10:2283/', plain],
    ['http://10.0.0.5/frameleaf/api', 'http://10.0.0.5/frameleaf'],
    ['172.31.0.2', 'http://172.31.0.2'],
  ])('reads %s as a home address', (typed, expected) => {
    expect(plainHomeAddress(typed)).toBe(expected);
  });
  it.each([
    'https://192.168.1.10:2283',
    'nas.local:2283',
    'photos.example.com',
    '172.32.0.2',
    '8.8.8.8',
    '127.0.0.1:2283',
    'http://user:secret@192.168.1.10',
    'http://192.168.1.10.evil.example',
    '',
  ])('leaves %s alone', (typed) => {
    expect(plainHomeAddress(typed)).toBeNull();
  });
  it('knows its own server’s secure address and no other', () => {
    expect(isSecureAddressOf(secure, plain)).toBe(true);
    for (const other of [
      'https://192-168-1-11.abc123.frameleaf.net:2443',
      'https://192-168-1-10.abc123.evil.example:2443',
      'https://192-168-1-10.evil.example/.frameleaf.net',
      'https://192-168-1-10.frameleaf.net:2443',
      'http://192-168-1-10.abc123.frameleaf.net:2443',
      `${secure}/other`,
      'https://photos.example',
    ])
      expect(isSecureAddressOf(other, plain)).toBe(false);
    expect(isSecureAddressOf(secure, 'https://192.168.1.10:2283')).toBe(false);
  });
  it('finds the secure address, keeping the path, and checks it answers', async () => {
    const fetch = server(
      { suffix: 'abc123.frameleaf.net', port: 2443 },
      answers,
    );
    expect(await findSecureAddress(`${plain}/library`, fetch)).toEqual({
      state: 'found',
      origin: `${secure}/library`,
    });
    expect(String(fetch.mock.calls[1][0])).toBe(
      `${secure}/library/api/server/ping`,
    );
  });
  it('says when the network blocks it, when there is none and when nothing answers', async () => {
    const refused = () => Promise.reject(new TypeError('Failed to fetch'));
    const local = { suffix: 'abc123.frameleaf.net', port: 2443 };
    expect(await findSecureAddress(plain, server(local, refused))).toEqual({
      state: 'blocked',
    });
    expect(await findSecureAddress(plain, server(null, answers))).toEqual({
      state: 'none',
    });
    expect(await findSecureAddress(plain, refused)).toEqual({
      state: 'silent',
    });
    // an https port answering plain http: not a server without a secure address
    const wrongPort = async () => new Response('<h1>400</h1>', { status: 400 });
    expect(await findSecureAddress(plain, wrongPort)).toEqual({
      state: 'silent',
    });
  });
  it.each([
    { suffix: 'evil.example', port: 443 },
    { suffix: 'evil.example/x.frameleaf.net', port: 443 },
    { suffix: 'evil.example#.frameleaf.net', port: 443 },
    { suffix: 'a.b.frameleaf.net', port: 443 },
    { suffix: 'abc123.frameleaf.net', port: '443@evil.example' },
  ])('never contacts a made-up address: %o', async (local) => {
    const fetch = server(local, answers);
    expect(await findSecureAddress(plain, fetch)).toEqual({ state: 'none' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
