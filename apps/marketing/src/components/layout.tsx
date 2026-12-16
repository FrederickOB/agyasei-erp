import { ArrowRight } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useLocation } from 'react-router';
import { DemoLink } from '@/components/demo-link';
import { Button } from '@/components/ui/button';
import { PRODUCT_NAME } from '@/lib/site';
import { cn } from '@/lib/utils';

export function Mark({ className }: { className?: string }) {
  return (
    <span aria-hidden="true" className={cn('grid size-7 place-items-center rounded-lg bg-violet font-display text-sm font-semibold text-white', className)}>
      {PRODUCT_NAME.replace(/[^A-Za-z]/g, '').charAt(0) || 'P'}
    </span>
  );
}

const NAV = [
  { href: '/#features', label: 'Product' },
  { href: '/#try-it', label: 'Try it offline' },
  { href: '/#start', label: 'How it starts' },
  { href: '/#faq', label: 'Questions' },
] as const;

export function Layout() {
  const { pathname, hash } = useLocation();
  // A new page starts at the top, as a real page load would — unless the link
  // names a section, in which case go there.
  useEffect(() => {
    if (hash) {
      const id = decodeURIComponent(hash.slice(1));
      const t = window.setTimeout(() => document.getElementById(id)?.scrollIntoView?.(), 0);
      return () => window.clearTimeout(t);
    }
    window.scrollTo(0, 0);
    return undefined;
  }, [pathname, hash]);

  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const on = () => setScrolled(window.scrollY > 12);
    on();
    window.addEventListener('scroll', on, { passive: true });
    return () => window.removeEventListener('scroll', on);
  }, []);

  return (
    <div className="flex min-h-dvh flex-col">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-background focus:px-3 focus:py-2 focus:shadow">
        Skip to content
      </a>
      <header className="pointer-events-none sticky top-0 z-40 px-3 pt-3 sm:px-6">
        <div
          className={cn(
            'pointer-events-auto mx-auto flex h-14 max-w-6xl items-center justify-between gap-4 rounded-2xl border px-3 transition-[background-color,border-color,box-shadow] duration-300 ease-out-soft sm:px-4',
            scrolled ? 'border-border bg-card/95 shadow-[0_8px_24px_-12px_rgb(23_22_43/0.12)]' : 'border-transparent bg-transparent',
          )}
        >
          <Link to="/" className="flex items-center gap-2 font-display text-[17px] font-semibold">
            <Mark />
            <span>{PRODUCT_NAME}</span>
          </Link>
          <nav aria-label="Main" className="flex items-center gap-1">
            {NAV.map((n) => (
              <Link
                key={n.href}
                to={n.href}
                className="hidden rounded-lg px-3 py-2 text-sm font-medium text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground md:inline-block"
              >
                {n.label}
              </Link>
            ))}
            <NavLink
              to="/privacy"
              className={({ isActive }) =>
                cn('hidden rounded-lg px-3 py-2 text-sm font-medium text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground sm:inline-block', isActive && 'text-foreground')
              }
            >
              Privacy
            </NavLink>
            {pathname.startsWith('/demo') ? null : (
              <Button asChild size="sm" className="ml-2">
                <DemoLink>
                  Ask for a demo <ArrowRight />
                </DemoLink>
              </Button>
            )}
          </nav>
        </div>
      </header>

      <main id="main" className="-mt-[68px] flex-1 pt-[68px]">
        <Outlet />
      </main>

      <footer className="border-t bg-card">
        <div className="mx-auto grid max-w-6xl gap-10 px-4 py-14 sm:px-6 md:grid-cols-[1.5fr_1fr_1fr]">
          <div>
            <div className="flex items-center gap-2 font-display text-[17px] font-semibold">
              <Mark />
              <span>{PRODUCT_NAME}</span>
            </div>
            <p className="mt-4 max-w-sm text-sm leading-relaxed text-muted-foreground">
              Point of sale, stock, customer credit and books for distributors with many outlets, built to keep trading when the network does not.
            </p>
          </div>
          <nav aria-label="Product" className="text-sm">
            <p className="font-medium">Product</p>
            <ul className="mt-3 space-y-2 text-muted-foreground">
              {NAV.map((n) => (
                <li key={n.href}>
                  <Link className="transition-colors hover:text-foreground" to={n.href}>
                    {n.label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
          <nav aria-label="Footer" className="text-sm">
            <p className="font-medium">Talk to us</p>
            <ul className="mt-3 space-y-2 text-muted-foreground">
              <li>
                <DemoLink className="transition-colors hover:text-foreground">Ask for a demo</DemoLink>
              </li>
              <li>
                <Link className="transition-colors hover:text-foreground" to="/privacy">
                  Privacy
                </Link>
              </li>
            </ul>
          </nav>
        </div>
        <div className="mx-auto flex max-w-6xl flex-col gap-2 border-t px-4 py-6 text-xs text-muted-foreground sm:flex-row sm:justify-between sm:px-6">
          <span>No cookies. No tracking. Nothing on this site loads from anywhere else.</span>
          <span>Made for places where the connection comes and goes.</span>
        </div>
      </footer>
    </div>
  );
}
