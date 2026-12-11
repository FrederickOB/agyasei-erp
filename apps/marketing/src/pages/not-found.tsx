import { Link } from 'react-router';
import { Button } from '@/components/ui/button';
import { useTitle } from '@/lib/use-title';

export function NotFoundPage() {
  useTitle('Page not found');
  return (
    <div className="mx-auto max-w-xl px-4 py-24 text-center sm:px-6">
      <p className="text-sm font-semibold text-primary">404</p>
      <h1 className="mt-2 text-3xl font-bold tracking-tight">We could not find that page.</h1>
      <p className="mt-4 text-muted-foreground">It may have moved, or the link may be mistyped.</p>
      <Button asChild className="mt-8">
        <Link to="/">Go to the home page</Link>
      </Button>
    </div>
  );
}
