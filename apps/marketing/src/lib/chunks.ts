/** Page chunks, loaded on demand (App.tsx). Kept apart so links can prefetch. */
export const loadDemo = () => import('@/pages/demo-route');
export const loadThanks = () => import('@/pages/thanks').then((m) => ({ default: m.ThanksPage }));
export const loadPrivacy = () => import('@/pages/privacy').then((m) => ({ default: m.PrivacyPage }));
export const loadNotFound = () => import('@/pages/not-found').then((m) => ({ default: m.NotFoundPage }));

let demoRequested = false;
/** Start fetching the demo page the moment someone reaches for a link to it. */
export function prefetchDemo(): void {
  if (demoRequested) return;
  demoRequested = true;
  // A failed prefetch is retried when the page is actually opened.
  loadDemo().catch(() => {
    demoRequested = false;
  });
}
