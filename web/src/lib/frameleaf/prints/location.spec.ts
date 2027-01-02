import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { locateCountry } from './location';

const COUNTRIES = [
  { code: 'US', name: 'United States' },
  { code: 'DE', name: 'Germany' },
];

describe('locateCountry', () => {
  const getCurrentPosition = vi.fn();
  beforeEach(() => {
    vi.stubGlobal('isSecureContext', true);
    Object.defineProperty(navigator, 'geolocation', { configurable: true, value: { getCurrentPosition } });
    getCurrentPosition.mockImplementation((done) => done({ coords: { latitude: 52.516, longitude: 13.377 } }));
  });
  afterEach(() => vi.unstubAllGlobals());

  const at = (country: string | null) =>
    sdkMock.reverseGeocode.mockResolvedValue([{ city: null, state: null, country }]);

  it('asks this server, with a position rounded to about 10 km', async () => {
    at('Germany');
    await expect(locateCountry(COUNTRIES)).resolves.toBe('DE');
    expect(sdkMock.reverseGeocode).toHaveBeenCalledWith({ lat: 52.5, lon: 13.4 }, { signal: expect.any(AbortSignal) });
  });

  it('knows the United States by its long name', async () => {
    at('United States of America');
    await expect(locateCountry(COUNTRIES)).resolves.toBe('US');
  });

  it('tells a country nothing ships to from a place it can’t name', async () => {
    at('Brazil');
    await expect(locateCountry(COUNTRIES)).resolves.toBe('elsewhere');
    at(null);
    await expect(locateCountry(COUNTRIES)).resolves.toBe('unknown');
  });

  it('gives up when refused, when it takes too long and when the server fails', async () => {
    for (const code of [1, 3]) {
      getCurrentPosition.mockImplementationOnce((_, failed) => failed({ code }));
      await expect(locateCountry(COUNTRIES)).resolves.toBe('unknown');
    }
    expect(getCurrentPosition.mock.lastCall?.[2]).toMatchObject({ timeout: 10_000 });
    sdkMock.reverseGeocode.mockRejectedValue(new Error('down'));
    await expect(locateCountry(COUNTRIES)).resolves.toBe('unknown');
  });

  it('never asks the browser on plain http', async () => {
    vi.stubGlobal('isSecureContext', false);
    await expect(locateCountry(COUNTRIES)).resolves.toBe('unknown');
    expect(getCurrentPosition).not.toHaveBeenCalled();
  });
});
