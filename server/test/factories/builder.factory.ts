import type { FactoryBuilder } from 'test/factories/types.js';

export function build<T>(instance: T, configure?: FactoryBuilder<T>): T {
  return configure ? configure(instance) : instance;
}
