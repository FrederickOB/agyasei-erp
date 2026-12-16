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

// jsdom has no matchMedia either; the animated components ask it about reduced
// motion. Answer "reduce", so they go straight to where they end (the send
// button's paper plane does not fly for a second first), and "no" to the rest.
window.matchMedia ??= ((query: string) => ({
  // motion asks "(prefers-reduced-motion)", others "…: reduce".
  matches: /prefers-reduced-motion(?!:\s*no-preference)/.test(query),
  media: query,
  onchange: null,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
  dispatchEvent: () => false,
})) as unknown as typeof window.matchMedia;

// Nor IntersectionObserver. Nothing scrolls into view here, so it never reports.
class IntersectionObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): [] {
    return [];
  }
}
globalThis.IntersectionObserver ??= IntersectionObserverStub as unknown as typeof IntersectionObserver;

afterEach(cleanup);
