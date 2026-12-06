import { readBinaryPlist } from 'src/utils/bplist.js';

// written by Python's plistlib (FMT_BINARY), the same layout Apple's CFBinaryPList writes
const location =
  'YnBsaXN0MDDVAQIDBAUGBwgJClNhbHRTbGF0U2xvblVzcGVlZFl0aW1lc3RhbXAjQJBWAAAAAAAjQEmFuLrHEMsjwFyEmgJ1JUYjAAAAAAAAAAAjQcdstEAgAAAIExcbHyUvOEFKUwAAAAAAAAEBAAAAAAAAAAsAAAAAAAAAAAAAAAAAAABc';
const keywords =
  'YnBsaXN0MDCkAQIDBFVCZWFjaGMAyQB0AOliZeVnLF8QHWEga2V5d29yZCBsb25nZXIgdGhhbiBmaWZ0ZWVuCA0TGh8AAAAAAAABAQAAAAAAAAAFAAAAAAAAAAAAAAAAAAAAPw==';
// negative and one-byte ints, and a date
const mixed =
  'YnBsaXN0MDDTAQIDBAUGU2xhdFNsb25Ud2hlbhP/////////3xCXM0HFoRwAAAAACA8TFxwlJwAAAAAAAAEBAAAAAAAAAAcAAAAAAAAAAAAAAAAAAAAw';
const bytes = (base64: string) => Buffer.from(base64, 'base64');

describe(readBinaryPlist.name, () => {
  it('reads a location dict of reals', () => {
    expect(readBinaryPlist(bytes(location))).toEqual({
      alt: 1045.5,
      lat: 51.0447,
      lon: -114.0719,
      speed: 0,
      timestamp: 786_000_000.25,
    });
  });

  it('reads an array of ASCII, UTF-16 and long strings', () => {
    expect(readBinaryPlist(bytes(keywords))).toEqual(['Beach', 'Été', '日本', 'a keyword longer than fifteen']);
  });

  it('reads signed and short ints and dates', () => {
    expect(readBinaryPlist(bytes(mixed))).toEqual({ lat: -33, lon: 151, when: 725_760_000 });
  });

  it('refuses anything malformed or too large', () => {
    expect(readBinaryPlist(Buffer.from('not a plist at all, not a plist at all'))).toBeUndefined();
    const truncated = bytes(keywords).subarray(0, 30);
    expect(readBinaryPlist(truncated)).toBeUndefined();
    const badTop = Buffer.from(bytes(keywords));
    badTop.writeBigUInt64BE(99n, badTop.length - 16);
    expect(readBinaryPlist(badTop)).toBeUndefined();
    const badTable = Buffer.from(bytes(location));
    badTable.writeBigUInt64BE(BigInt(badTable.length), badTable.length - 8);
    expect(readBinaryPlist(badTable)).toBeUndefined();
    expect(readBinaryPlist(Buffer.concat([bytes(keywords), Buffer.alloc(70_000)]))).toBeUndefined();
  });

  it('stops at a self-referencing array', () => {
    // bplist00, one array (count 1) whose only element is itself
    const data = Buffer.concat([
      Buffer.from('bplist00'),
      Buffer.from([0xa1, 0x00]),
      Buffer.from([0x08]),
      Buffer.from([0, 0, 0, 0, 0, 0, 1, 1]),
      Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]),
      Buffer.from([0, 0, 0, 0, 0, 0, 0, 0]),
      Buffer.from([0, 0, 0, 0, 0, 0, 0, 10]),
    ]);
    expect(readBinaryPlist(data)).toBeUndefined();
  });
});
