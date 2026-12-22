import { NotFoundException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants.js';
import { PrintStoreController } from 'src/controllers/print-store.controller.js';
import { PrintController } from 'src/controllers/print.controller.js';
import { PrintStoreGuard, PrintsGuard } from 'src/middleware/prints.guard.js';
import { FrameleafEnvironment } from 'src/utils/environment-values.js';

const printsGuard = (environment: FrameleafEnvironment) =>
  new PrintsGuard({ getEnv: () => ({ environment }) } as never);
const printStoreGuard = (environment: FrameleafEnvironment) =>
  new PrintStoreGuard({ getEnv: () => ({ environment }) } as never);

describe(PrintsGuard.name, () => {
  it('enables household print routes once the Frameleaf Cloud print relay is ready (FL-841, FL-1064)', () => {
    expect(printsGuard(FrameleafEnvironment.Production).canActivate()).toBe(true);
    expect(printsGuard(FrameleafEnvironment.Testing).canActivate()).toBe(true);
    expect(printsGuard(FrameleafEnvironment.Development).canActivate()).toBe(true);
  });

  it('covers every route of PrintController', () => {
    // Nest's reflect-metadata extension stores the guards of a controller.
    // eslint-disable-next-line unicorn/no-nonstandard-builtin-properties
    expect(Reflect.getMetadata(GUARDS_METADATA, PrintController)).toContain(PrintsGuard);
  });
});

describe(PrintStoreGuard.name, () => {
  it('blocks Clients Print Store routes in Production until Cloud checkout is wired (FL-1069)', () => {
    expect(() => printStoreGuard(FrameleafEnvironment.Production).canActivate()).toThrow(NotFoundException);
    expect(printStoreGuard(FrameleafEnvironment.Testing).canActivate()).toBe(true);
    expect(printStoreGuard(FrameleafEnvironment.Development).canActivate()).toBe(true);
  });

  it('covers every route of PrintStoreController', () => {
    // eslint-disable-next-line unicorn/no-nonstandard-builtin-properties
    expect(Reflect.getMetadata(GUARDS_METADATA, PrintStoreController)).toContain(PrintStoreGuard);
  });
});
