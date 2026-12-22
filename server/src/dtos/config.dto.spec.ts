import z from 'zod';
import {
  AdminConfigDto,
  AdminConfigSchema,
  PublicConfigDto,
  UserConfigDto,
  defaults,
  mapPublicConfig,
  mapUserConfig,
  readFrameleafCloudConfig,
} from 'src/dtos/config.dto.js';
import { MlWorkload } from 'src/enum.js';
import { cloudModelFor } from 'src/utils/frameleaf-cloud.js';
import { getKeysDeep } from 'src/utils/misc.js';

const STORED_PUBLIC_KEYS = [
  'frameleafCloud.signIn.buttonText',
  'frameleafCloud.signIn.showOnLocalLogin',
  'oauth.autoLaunch',
  'oauth.buttonText',
  'oauth.enabled',
  'passwordLogin.enabled',
  'server.loginPageMessage',
  'server.loginPageMessageFormat',
  'server.logo',
  'server.name',
  'theme.customCss',
];

const COMPUTED_FRAMELEAF_PUBLIC_KEYS = [
  'frameleaf.localUrl',
  'frameleaf.relayHost',
  'frameleaf.sameNetwork',
  'frameleaf.signInAvailable',
  'frameleaf.signInOrigin',
  'frameleaf.signInRequired',
  'frameleaf.via',
];

function parseAdminConfig(overrides: Record<string, unknown>) {
  return AdminConfigSchema.safeParse({ ...defaults, ...overrides });
}

describe('config visibility and schema defaults', () => {
  it('exposes the full configuration surface including secrets to administrators', () => {
    const allPaths = getKeysDeep(defaults);

    expect(allPaths).toEqual(expect.arrayContaining(STORED_PUBLIC_KEYS));
    expect(allPaths).toContain('oauth.clientSecret');
    expect(allPaths.length).toBeGreaterThan(100);
  });

  it('restricts mapPublicConfig to public stored keys plus computed Frameleaf keys', () => {
    const publicKeys = getKeysDeep(mapPublicConfig(defaults)).sort();
    const expectedKeys = [...COMPUTED_FRAMELEAF_PUBLIC_KEYS, ...STORED_PUBLIC_KEYS].sort();

    expect(publicKeys).toEqual(expectedKeys);
  });

  it('includes every public property in mapUserConfig output', () => {
    expect(getKeysDeep(mapUserConfig(defaults))).toEqual(expect.arrayContaining(STORED_PUBLIC_KEYS));
  });

  it('validates defaults across Admin, User, and Public DTO schemas', () => {
    expect(AdminConfigDto.schema.safeParse(defaults)).toEqual(expect.objectContaining({ success: true }));
    expect(UserConfigDto.schema.safeParse(mapUserConfig(defaults))).toEqual(expect.objectContaining({ success: true }));
    expect(PublicConfigDto.schema.safeParse(mapPublicConfig(defaults))).toEqual(
      expect.objectContaining({ success: true }),
    );
  });

  it('defaults theme.customCssEnabled to true when omitted and hides the toggle from public config', () => {
    const parsed = parseAdminConfig({ theme: { customCss: 'body {}' } });

    expect(parsed.success).toBe(true);
    expect(parsed.data?.theme).toEqual({ customCss: 'body {}', customCssEnabled: true });
    expect(defaults.theme.customCssEnabled).toBe(true);
    expect((mapPublicConfig(defaults) as unknown as Record<string, unknown>).theme).toEqual({ customCss: '' });
  });

  it('applies default message format, timezone, and email template flags when omitted', () => {
    const { loginPageMessageFormat: _format, timeZone: _timeZone, ...serverWithoutOptionals } = defaults.server;
    const {
      invitationFirstLine: _firstLine,
      showBranding: _showBranding,
      ...emailWithoutOptionals
    } = defaults.templates.email;

    const parsed = parseAdminConfig({
      server: serverWithoutOptionals,
      templates: { ...defaults.templates, email: emailWithoutOptionals },
    });

    expect(parsed.success).toBe(true);
    expect(parsed.data?.server).toEqual(expect.objectContaining({ loginPageMessageFormat: 'plain', timeZone: '' }));
    expect(parsed.data?.templates.email).toEqual(
      expect.objectContaining({ invitationFirstLine: '', showBranding: true }),
    );
  });

  it('defaults libraryCare repair flags to true when omitted while preserving explicit false settings', () => {
    const { autoRepair: _autoRepair, askPhones: _askPhones, ...baseLibraryCare } = defaults.libraryCare;

    const defaulted = parseAdminConfig({ libraryCare: baseLibraryCare });
    expect(defaulted.success).toBe(true);
    expect(defaulted.data?.libraryCare).toEqual(expect.objectContaining({ autoRepair: true, askPhones: true }));

    const explicitFalse = parseAdminConfig({
      libraryCare: { ...baseLibraryCare, autoRepair: false, askPhones: false },
    });
    expect(explicitFalse.data?.libraryCare).toEqual(expect.objectContaining({ autoRepair: false, askPhones: false }));
  });

  it('excludes admin-only sections and sensitive oauth fields from public config', () => {
    const publicConfig = mapPublicConfig(defaults) as unknown as Record<string, unknown>;

    expect(publicConfig.oauth).toEqual({
      autoLaunch: defaults.oauth.autoLaunch,
      buttonText: defaults.oauth.buttonText,
      enabled: defaults.oauth.enabled,
    });
    expect(publicConfig.job).toBeUndefined();
    expect(publicConfig.image).toBeUndefined();
    expect(publicConfig.notifications).toBeUndefined();
  });

  it('strips internal visibility metadata from emitted JSON schemas', () => {
    for (const schema of [AdminConfigDto.schema, UserConfigDto.schema, PublicConfigDto.schema]) {
      const serialized = JSON.stringify(z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }));
      expect(serialized).not.toContain('visibility');
    }
  });
});

describe('cloud ML routing constraints', () => {
  const dualRouting = { ...defaults.frameleafCloud.cloudMl.routing, search: 'both', faces: 'both', clip: 'both' };

  it('normalizes disallowed "both" routes for search, faces, and clip on save', () => {
    const parsed = parseAdminConfig({
      frameleafCloud: {
        ...defaults.frameleafCloud,
        cloudMl: { ...defaults.frameleafCloud.cloudMl, routing: dualRouting },
      },
    });

    expect(parsed.success).toBe(true);
    expect(parsed.data?.frameleafCloud.cloudMl.routing).toEqual(defaults.frameleafCloud.cloudMl.routing);
  });

  it('normalizes disallowed "both" routes on read without logging warnings', () => {
    const warn = vi.fn();
    const loaded = readFrameleafCloudConfig(
      { cloudMl: { ...defaults.frameleafCloud.cloudMl, enabled: true, routing: dualRouting } },
      warn,
    );

    expect(loaded.cloudMl.enabled).toBe(true);
    expect(loaded.cloudMl.routing).toEqual(defaults.frameleafCloud.cloudMl.routing);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('Frameleaf Cloud model configuration and resolution', () => {
  it('omits and strips any legacy cloudMl.models property during admin validation', () => {
    expect(defaults.frameleafCloud.cloudMl).not.toHaveProperty('models');

    const parsed = parseAdminConfig({
      frameleafCloud: {
        ...defaults.frameleafCloud,
        cloudMl: {
          ...defaults.frameleafCloud.cloudMl,
          models: { descriptions: 'Qwen/Qwen2.5-VL-3B-Instruct' },
        },
      },
    });

    expect(parsed.success).toBe(true);
    expect(parsed.data?.frameleafCloud.cloudMl).not.toHaveProperty('models');
  });

  it('strips persisted cloudMl.models on read without warning while retaining sibling settings', () => {
    const persisted = {
      cloudMl: {
        ...defaults.frameleafCloud.cloudMl,
        enabled: true,
        routing: { ...defaults.frameleafCloud.cloudMl.routing, descriptions: 'cloud', upscale: 'both' },
        models: { descriptions: 'Qwen/Qwen2.5-VL-3B-Instruct', upscale: 'realesrgan-x4plus@1' },
        autoDescribe: { enabled: true, dailyBudgetUsd: 7.5 },
      },
    };
    const warn = vi.fn();

    const loaded = readFrameleafCloudConfig(persisted, warn);
    const { models: _discarded, ...expectedCloudMl } = persisted.cloudMl;

    expect(loaded.cloudMl).toEqual(expectedCloudMl);
    expect(warn).not.toHaveBeenCalled();
  });

  it('resolves routed model SKU or catalog default via cloudModelFor', () => {
    expect(cloudModelFor(MlWorkload.Enrichment, '', { defaultModels: {} })).toBeNull();
    expect(cloudModelFor(MlWorkload.Enrichment, null, { defaultModels: { descriptions: 'ms_K6WT70CS' } })).toBe(
      'ms_K6WT70CS',
    );
    expect(
      cloudModelFor(MlWorkload.Enrichment, 'Qwen/Qwen2.5-VL-3B-Instruct', {
        defaultModels: { descriptions: 'ms_K6WT70CS' },
      }),
    ).toBe('Qwen/Qwen2.5-VL-3B-Instruct');
    expect(cloudModelFor(MlWorkload.Upscale, null, null)).toBeNull();
  });
});

describe('sharedLinks.defaultExpiryDays', () => {
  it('defaults to null in defaults and when omitted from stored config', () => {
    const { sharedLinks: _sharedLinks, ...withoutSharedLinks } = defaults;

    expect(defaults.sharedLinks).toEqual({ defaultExpiryDays: null });
    expect(AdminConfigSchema.safeParse(withoutSharedLinks).data?.sharedLinks).toEqual({ defaultExpiryDays: null });
  });

  it('exposes defaultExpiryDays to signed-in users but excludes it from public config', () => {
    const configured = { ...defaults, sharedLinks: { defaultExpiryDays: 30 } };

    expect((mapUserConfig(configured) as Record<string, unknown>).sharedLinks).toEqual({ defaultExpiryDays: 30 });
    expect((mapPublicConfig(configured) as unknown as Record<string, unknown>).sharedLinks).toBeUndefined();
  });

  it.each([1, 30, 3650, null])('accepts valid expiry duration %j', (defaultExpiryDays) => {
    expect(parseAdminConfig({ sharedLinks: { defaultExpiryDays } }).success).toBe(true);
  });

  it.each([0, -1, 1.5, 3651, '7'])('rejects invalid expiry duration %j', (defaultExpiryDays) => {
    expect(parseAdminConfig({ sharedLinks: { defaultExpiryDays } }).success).toBe(false);
  });
});

describe('server.logo validation', () => {
  const parseLogo = (logo: unknown) => parseAdminConfig({ server: { ...defaults.server, logo } });

  it('defaults to an empty string when absent from stored server settings', () => {
    const { logo: _logo, ...serverWithoutLogo } = defaults.server;

    expect(defaults.server.logo).toBe('');
    expect(parseAdminConfig({ server: serverWithoutLogo }).data?.server.logo).toBe('');
  });

  it.each([
    'data:image/png;base64,iVBORw0KGgo=',
    'data:image/svg+xml;base64,PHN2Zy8+',
    'data:image/jpeg;base64,AAAA',
    'data:image/webp;base64,AAAA',
    '',
  ])('accepts supported logo value %j', (logo) => {
    expect(parseLogo(logo).success).toBe(true);
  });

  it.each([
    { label: 'external URL', logo: 'https://example.com/logo.png' },
    { label: 'non-image MIME type', logo: 'data:text/html;base64,PHNjcmlwdD4=' },
    { label: 'invalid base64 payload', logo: 'data:image/png;base64,not base64!' },
    { label: 'oversized image payload', logo: `data:image/png;base64,${'A'.repeat(200_000)}` },
  ])('rejects $label', ({ logo }) => {
    expect(parseLogo(logo).success).toBe(false);
  });
});

describe('oauth.accountManagementUrl (FL-2298)', () => {
  const withAccountUrl = (accountManagementUrl: string) =>
    AdminConfigSchema.safeParse({ ...defaults, oauth: { ...defaults.oauth, accountManagementUrl } });

  it('keeps an empty value or an http(s) link', () => {
    expect(withAccountUrl('').success).toBe(true);
    expect(withAccountUrl('https://id.example.com/account').success).toBe(true);
    // eslint-disable-next-line unicorn/prefer-https -- a provider on the local network may only speak plain http
    expect(withAccountUrl('http://id.example.com/account').success).toBe(true);
  });

  it('refuses a link people are never shown, such as ftp or javascript', () => {
    expect(withAccountUrl('ftp://example.com/x').success).toBe(false);
    expect(withAccountUrl('javascript:alert(1)').success).toBe(false);
  });
});
