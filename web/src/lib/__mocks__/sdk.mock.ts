import * as sdkNamespace from '@frameleaf/sdk';
import { vi, type MockedObject } from 'vitest';

// eslint-disable-next-line unicorn/no-top-level-side-effects
vi.mock('@frameleaf/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@frameleaf/sdk')>();
  const stubbedNamespace = Object.fromEntries(
    Object.entries(actual).map(([exportName, exportValue]) => [
      exportName,
      typeof exportValue === 'function' ? vi.fn() : exportValue,
    ]),
  );

  return {
    ...stubbedNamespace,
    default: stubbedNamespace,
  };
});

export const sdkMock: MockedObject<typeof sdkNamespace> = sdkNamespace as MockedObject<typeof sdkNamespace>;
