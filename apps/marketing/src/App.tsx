import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { Route, Routes } from 'react-router';
import { Layout } from '@/components/layout';
import { DemoPage } from '@/pages/demo';
import { HomePage } from '@/pages/home';
import { NotFoundPage } from '@/pages/not-found';
import { PrivacyPage } from '@/pages/privacy';
import { ThanksPage } from '@/pages/thanks';

export function AppRoutes() {
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<HomePage />} />
        <Route path="demo" element={<DemoPage />} />
        <Route path="thanks" element={<ThanksPage />} />
        <Route path="privacy" element={<PrivacyPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}

export function App() {
  // The site's one server call is a mutation that is never retried on its own
  // (pages/demo.tsx); nothing is fetched, so there is nothing to cache.
  const [client] = useState(() => new QueryClient({ defaultOptions: { mutations: { retry: false } } }));
  return (
    <QueryClientProvider client={client}>
      <AppRoutes />
    </QueryClientProvider>
  );
}
