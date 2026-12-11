import { lazy, Suspense, type ReactNode } from 'react';
import { Route, Routes, useLocation } from 'react-router';
import { ChunkBoundary } from '@/components/chunk-boundary';
import { Layout } from '@/components/layout';
import { loadDemo, loadNotFound, loadPrivacy, loadThanks } from '@/lib/chunks';
import { HomePage } from '@/pages/home';

// The home page is where most visits start, so it ships in the main bundle.
// Every other page is its own chunk, fetched when it is opened (or, for the
// demo, as soon as a link to it is hovered, focused or touched — DemoLink).
const DemoRoute = lazy(loadDemo);
const ThanksPage = lazy(loadThanks);
const PrivacyPage = lazy(loadPrivacy);
const NotFoundPage = lazy(loadNotFound);

function Lazy({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  return (
    <ChunkBoundary resetKey={pathname}>
      {/* Holds the space while a chunk loads, so the footer does not jump. */}
      <Suspense fallback={<div aria-busy="true" className="min-h-[60vh]" />}>{children}</Suspense>
    </ChunkBoundary>
  );
}

export function AppRoutes() {
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<HomePage />} />
        <Route path="demo" element={<Lazy><DemoRoute /></Lazy>} />
        <Route path="thanks" element={<Lazy><ThanksPage /></Lazy>} />
        <Route path="privacy" element={<Lazy><PrivacyPage /></Lazy>} />
        <Route path="*" element={<Lazy><NotFoundPage /></Lazy>} />
      </Route>
    </Routes>
  );
}

export const App = AppRoutes;
