import { vi } from 'vitest';

const createIntersectionObserverStub = () => ({
  observe: vi.fn(),
  unobserve: vi.fn(),
  disconnect: vi.fn(),
  takeRecords: vi.fn(),
});

export function getIntersectionObserverMock() {
  return vi.fn(function MockIntersectionObserver() {
    return createIntersectionObserverStub();
  });
}
