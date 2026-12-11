import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

// jsdom has neither; Radix's radio group measures itself, and the layout
// scrolls to the top on navigation.
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver ??= ResizeObserverStub as unknown as typeof ResizeObserver;
window.scrollTo = (() => {}) as typeof window.scrollTo;

afterEach(cleanup);
