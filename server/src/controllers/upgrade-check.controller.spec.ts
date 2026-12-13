import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import { UpgradeCheckController } from 'src/controllers/upgrade-check.controller.js';
import { Permission } from 'src/enum.js';
import { getAuthenticatedOptions } from 'src/middleware/auth.guard.js';

describe(UpgradeCheckController.name, () => {
  it('is for administrators only', () => {
    const { getUpgradeCheck, repeatUpgradeCheck } = UpgradeCheckController.prototype;
    for (const handler of [getUpgradeCheck, repeatUpgradeCheck]) {
      expect(getAuthenticatedOptions(new Reflector(), handler)).toMatchObject({
        permission: Permission.ServerStatistics,
        admin: true,
        public: false,
        sharedLink: false,
      });
    }
  });
});
