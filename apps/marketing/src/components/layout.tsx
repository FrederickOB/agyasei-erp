import { ArrowRight } from 'lucide-react';
import { useEffect } from 'react';
import { Link, NavLink, Outlet, useLocation } from 'react-router';
import { DemoLink } from '@/components/demo-link';
import { Button } from '@/components/ui/button';
import { PRODUCT_NAME } from '@/lib/site';
import { cn } from '@/lib/utils';

function Mark() {
  return (
    <span aria-hidden="true" className="grid size-8 place-items-center rounded-lg bg-gradient-to-br from-indigo-500 to-indigo-700 text-sm font-bold text-white shadow-sm">
      {PRODUCT_NAME.replace(/[^A-Za-z]/g, '').charAt(0) || 'P'}
    </span>
  );
}

export function Layout() {
  const { pathname } = useLocation();
  // A new page starts at the top, as a real page load would.
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);

  return (
    <div className="flex min-h-dvh flex-col">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-background focus:px-3 focus:py-2 focus:shadow">
        Skip to content
      </a>
      <header className="sticky top-0 z-40 border-b border-border/60 bg-background/85 backdrop-blur supports-[backdrop-filter]:bg-background/70">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
          <Link to="/" className="flex items-center gap-2 font-semibold tracking-tight">
            <Mark />
            <span>{PRODUCT_NAME}</span>
          </Link>
          <nav aria-label="Main" className="flex items-center gap-1 sm:gap-2">
            <NavLink
              to="/privacy"
              className={({ isActive }) =>
                cn('hidden rounded-md px-3 py-2 text-sm font-medium text-muted-foreground hover:text-foreground sm:inline-block', isActive && 'text-foreground')
              }
            >
              Privacy
            </NavLink>
            {pathname.startsWith('/demo') ? null : (
              <Button asChild size="sm">
                <DemoLink>
                  Ask for a demo <ArrowRight />
                </DemoLink>
              </Button>
            )}
          </nav>
        </div>
      </header>

      <main id="main" className="flex-1">
        <Outlet />
      </main>

      <footer className="border-t bg-muted">
        <div className="mx-auto flex max-w-6xl flex-col gap-4 px-4 py-10 text-sm text-muted-foreground sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <div className="flex items-center gap-2">
            <Mark />
            <span>
              {PRODUCT_NAME} · Point of sale, stock, credit and books for distributors.
            </span>
          </div>
          <nav aria-label="Footer" className="flex gap-4">
            <DemoLink className="hover:text-foreground">
              Ask for a demo
            </DemoLink>
            <Link className="hover:text-foreground" to="/privacy">
              Privacy
            </Link>
          </nav>
        </div>
      </footer>
    </div>
  );
}
