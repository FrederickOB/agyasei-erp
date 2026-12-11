/**
 * The demo page as its own chunk, with everything only it needs: React Query,
 * the shared schema (zod) and the Radix form controls. The home page never
 * loads them.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { DemoPage } from './demo';

export default function DemoRoute() {
  // The page's one server call is a mutation that is never retried on its own
  // (pages/demo.tsx); nothing is fetched, so there is nothing to cache.
  const [client] = useState(() => new QueryClient({ defaultOptions: { mutations: { retry: false } } }));
  return (
    <QueryClientProvider client={client}>
      <DemoPage />
    </QueryClientProvider>
  );
}
