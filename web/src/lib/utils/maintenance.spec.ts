import { getMaintenanceStatus, MaintenanceAction, maintenanceLogin } from '@frameleaf/sdk';
import { get } from 'svelte/store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { maintenanceStore } from '$lib/stores/maintenance.store';
import { websocketStore } from '$lib/stores/websocket';
import {
  loadMaintenancePage,
  loadMaintenanceStatus,
  maintenanceCreateUrl,
  maintenanceReturnUrl,
  maintenanceTokenOf,
} from '$lib/utils/maintenance';

vi.mock('@frameleaf/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@frameleaf/sdk')>()),
  getMaintenanceStatus: vi.fn(),
  maintenanceLogin: vi.fn(),
}));
function maintenanceSuite() {
  // FL-2238: opening /maintenance with maintenance off sent a sign-in with no token, which the server refused (400)
  describe(loadMaintenancePage.name, () => {
    const open = (url: string, active: boolean) => {
      vi.stubGlobal('location', new URL(url));
      vi.mocked(getMaintenanceStatus).mockResolvedValue({ active, action: MaintenanceAction.Start });
    };
    beforeEach(() => {
      vi.mocked(maintenanceLogin).mockReset();
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    it('asks for no sign-in without a token while maintenance is off', async () => {
      open('https://photos.example.com/maintenance', false);
      await expect(loadMaintenancePage()).resolves.toBe('anonymous');
      expect(maintenanceLogin).not.toHaveBeenCalled();
    });

    it('signs in with the cookie while maintenance runs', async () => {
      open('https://photos.example.com/maintenance', true);
      vi.mocked(maintenanceLogin).mockResolvedValue({ username: 'admin' } as never);
      await expect(loadMaintenancePage()).resolves.toBe('signed-in');
      expect(maintenanceLogin).toHaveBeenCalledWith({ maintenanceLoginDto: { token: undefined } });
    });

    it('always tries a token from a link, and says when it is refused', async () => {
      open('https://photos.example.com/maintenance#token=abc', false);
      vi.mocked(maintenanceLogin).mockRejectedValue(new Error('refused'));
      await expect(loadMaintenancePage()).resolves.toBe('rejected');
      expect(maintenanceLogin).toHaveBeenCalledWith({ maintenanceLoginDto: { token: 'abc' } });
    });
  });

  describe(loadMaintenanceStatus.name, () => {
    afterEach(() => vi.restoreAllMocks());

    it.each([true, false])('only updates restart readiness for inactive End (active=%s)', async (active) => {
      const status = { active, action: MaintenanceAction.End };
      vi.mocked(getMaintenanceStatus).mockResolvedValue(status);
      const restart = vi.spyOn(websocketStore.serverRestarting, 'set');
      await loadMaintenanceStatus();
      expect(get(maintenanceStore.status)).toEqual(status);
      if (active) {
        expect(restart).not.toHaveBeenCalled();
      } else {
        expect(restart).toHaveBeenCalledExactlyOnceWith({ isMaintenanceMode: false });
      }
    });
  });
  function returnUrlSuite() {
    const origin = 'https://photos.example.com';
    function stubLocation() {
      vi.stubGlobal('location', new URL(origin));
      vi.spyOn(document, 'baseURI', 'get').mockReturnValue(`${origin}/`);
    }
    function resolvesSameOriginTargets() {
      const photosTarget = maintenanceReturnUrl(new URLSearchParams({ continue: '/photos' }));
      expect(photosTarget).toHaveProperty('href', `${origin}/photos`);
      const settingsUrl = new URL(`${origin}/maintenance`);
      settingsUrl.searchParams.set('continue', '/user-settings?area=maintenance&section=mode');
      expect(maintenanceReturnUrl(settingsUrl.searchParams)).toHaveProperty(
        'href',
        `${origin}/user-settings?area=maintenance&section=mode`,
      );
    }
    function defaultsMissingContinueToRoot() {
      expect(maintenanceReturnUrl(new URLSearchParams())).toHaveProperty('href', `${origin}/`);
    }
    function rejectsCrossOriginTarget() {
      const blocked = maintenanceReturnUrl(new URLSearchParams({ continue: 'https://malicious.site/evil' }));
      expect(blocked).toBe('/');
    }
    beforeEach(stubLocation);
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });
    it('resolves same-origin continue paths and preserves query parameters', resolvesSameOriginTargets);
    it('defaults to the site root when no continue parameter is present', defaultsMissingContinueToRoot);
    it('blocks cross-origin continue targets by returning root path', rejectsCrossOriginTarget);
  }
  describe('maintenanceReturnUrl resolution', returnUrlSuite);

  describe(maintenanceTokenOf.name, () => {
    it('reads the token from the fragment', () => {
      expect(maintenanceTokenOf(new URL('https://photos.example.com/maintenance#token=abc%2Fdef'))).toBe('abc/def');
    });

    it('still reads the query of a link the server issued', () => {
      expect(maintenanceTokenOf(new URL('https://photos.example.com/maintenance?token=abc&continue=%2F'))).toBe('abc');
    });

    it('prefers the fragment and is undefined without a token', () => {
      expect(maintenanceTokenOf(new URL('https://photos.example.com/maintenance?token=query#token=hash'))).toBe('hash');
      expect(maintenanceTokenOf(new URL('https://photos.example.com/maintenance'))).toBeUndefined();
    });
  });

  describe(maintenanceCreateUrl.name, () => {
    it('keeps an ordinary address to continue to', () => {
      expect(maintenanceCreateUrl(new URL('https://photos.example.com/albums?x=1'))).toContain(
        encodeURIComponent('/albums?x=1'),
      );
    });

    it('never carries a licence link code or key on into the maintenance address (CLD-004)', () => {
      for (const address of [
        'https://photos.example.com/link?target=frameleaf_license&linkCode=flc_jf23qnbc4wvmpnuogenclb2hyo',
        'https://photos.example.com/link?target=activate_license&licenseKey=FL-S8NL-49G8-J583',
      ]) {
        const url = maintenanceCreateUrl(new URL(address));
        expect(url).not.toContain('flc_');
        expect(url).not.toContain('FL-S8NL');
        expect(decodeURIComponent(url)).toMatch(/continue=\/link$/);
      }
    });
  });
}
describe('maintenance utilities', maintenanceSuite);
