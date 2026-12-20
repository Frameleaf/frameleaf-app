import type { SystemConfig } from 'src/dtos/config.dto.js';
import type { DeepPartial } from 'src/types.js';

const DAILY_MIDNIGHT_CRON = '0 0 * * *';

function oauthPreset(options: DeepPartial<SystemConfig['oauth']>) {
  return {
    oauth: {
      enabled: true,
      ...options,
    },
  };
}

function libraryPreset(scanEnabled: boolean, watchEnabled: boolean) {
  return {
    library: {
      scan: scanEnabled ? { enabled: true, cronExpression: DAILY_MIDNIGHT_CRON } : { enabled: false },
      watch: { enabled: watchEnabled },
    },
  };
}

export const systemConfigStub = {
  enabled: oauthPreset({
    autoRegister: true,
    autoLaunch: false,
    buttonText: 'OAuth',
  }),
  disabled: {
    passwordLogin: {
      enabled: false,
    },
  },
  oauthEnabled: oauthPreset({
    autoRegister: false,
    autoLaunch: false,
    buttonText: 'OAuth',
  }),
  oauthWithAutoRegister: oauthPreset({
    autoRegister: true,
    autoLaunch: false,
    buttonText: 'OAuth',
  }),
  oauthWithMobileOverride: oauthPreset({
    autoRegister: true,
    mobileOverrideEnabled: true,
    mobileRedirectUri: 'http://mobile-redirect',
    buttonText: 'OAuth',
  }),
  oauthWithStorageQuota: oauthPreset({
    autoRegister: true,
    defaultStorageQuota: 1,
  }),
  libraryWatchEnabled: libraryPreset(false, true),
  libraryWatchDisabled: libraryPreset(false, false),
  libraryScan: libraryPreset(true, false),
  libraryScanAndWatch: libraryPreset(true, true),
  backupEnabled: {
    backup: {
      database: {
        enabled: true,
        cronExpression: DAILY_MIDNIGHT_CRON,
        keepLastAmount: 1,
      },
    },
  },
  machineLearningDisabled: {
    machineLearning: {
      enabled: false,
    },
  },
  machineLearningEnabled: {
    machineLearning: {
      enabled: true,
      clip: {
        modelName: 'ViT-B-16__openai',
        enabled: true,
      },
    },
  },
  publicUsersDisabled: {
    server: {
      publicUsers: false,
    },
  },
} satisfies Record<string, DeepPartial<SystemConfig>>;
