import { Reflector } from '@nestjs/core';
import { DesktopOfflineGrantController } from 'src/controllers/desktop-offline-grant.controller.js';
import { getAuthenticatedOptions } from 'src/middleware/auth.guard.js';

describe(DesktopOfflineGrantController.name, () => {
  it('requires an interactive session without refreshing PIN elevation', () => {
    const reflector = new Reflector();
    const options = getAuthenticatedOptions(reflector, DesktopOfflineGrantController.prototype.issue);
    expect(options).toMatchObject({
      permission: false,
      refreshElevation: false,
      sessionOnly: true,
      public: false,
      admin: false,
      sharedLink: false,
    });
  });
});
