import { NotFoundException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants.js';
import { PrintStoreController } from 'src/controllers/print-store.controller.js';
import { PrintController } from 'src/controllers/print.controller.js';
import { PrintsGuard } from 'src/middleware/prints.guard.js';
import { FrameleafEnvironment } from 'src/utils/environment-values.js';

const guard = (environment: FrameleafEnvironment) => new PrintsGuard({ getEnv: () => ({ environment }) } as never);

describe(PrintsGuard.name, () => {
  it('answers no print route on a released server until a print partner is set up (FL-754, FL-841)', () => {
    expect(() => guard(FrameleafEnvironment.Production).canActivate()).toThrow(NotFoundException);
    expect(guard(FrameleafEnvironment.Testing).canActivate()).toBe(true);
    expect(guard(FrameleafEnvironment.Development).canActivate()).toBe(true);
  });

  it.each([PrintController, PrintStoreController])('covers every route of %o', (controller) => {
    // Nest's reflect-metadata extension stores the guards of a controller.
    // eslint-disable-next-line unicorn/no-nonstandard-builtin-properties
    expect(Reflect.getMetadata(GUARDS_METADATA, controller)).toContain(PrintsGuard);
  });
});
