import { useEffect, useRef, useState, type RefObject } from 'react';

/**
 * The site's motion helpers. Each one writes to the DOM through the CSSOM
 * (element.style.setProperty, dataset) — never a style attribute in markup —
 * so the page's CSP (style-src 'self', no 'unsafe-inline') holds.
 */

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(prefersReducedMotion);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const on = () => setReduced(mq.matches);
    mq.addEventListener?.('change', on);
    return () => mq.removeEventListener?.('change', on);
  }, []);
  return reduced;
}

/**
 * Marks every [data-reveal] element inside the returned ref's element with
 * data-shown once it scrolls into view (index.css animates the change).
 * Without IntersectionObserver everything is shown at once.
 */
export function useRevealAll<T extends HTMLElement>(): RefObject<T | null> {
  const ref = useRef<T>(null);
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const items = Array.from(root.querySelectorAll<HTMLElement>('[data-reveal]'));
    if (typeof IntersectionObserver === 'undefined') {
      for (const el of items) el.dataset['shown'] = '';
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          (e.target as HTMLElement).dataset['shown'] = '';
          io.unobserve(e.target);
        }
      },
      { rootMargin: '0px 0px -8% 0px', threshold: 0.12 },
    );
    for (const el of items) io.observe(el);
    return () => io.disconnect();
  }, []);
  return ref;
}

/** True while the element is on screen (true when IntersectionObserver is missing). */
export function useInView<T extends HTMLElement>(ref: RefObject<T | null>, rootMargin = '0px'): boolean {
  const [inView, setInView] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (typeof IntersectionObserver === 'undefined') {
      setInView(true);
      return;
    }
    const io = new IntersectionObserver(([e]) => setInView(Boolean(e?.isIntersecting)), { rootMargin });
    io.observe(el);
    return () => io.disconnect();
  }, [ref, rootMargin]);
  return inView;
}

/** Sets a CSS custom property on an element through the CSSOM. */
export function setVar(el: HTMLElement | null, name: string, value: string | number): void {
  el?.style.setProperty(name, String(value));
}
