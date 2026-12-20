import { vi } from 'vitest';

export function getVisualViewportMock() {
  const { innerWidth: width, innerHeight: height } = globalThis;
  return {
    width,
    height,
    scale: 1,
    offsetTop: 0,
    offsetLeft: 0,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
}
