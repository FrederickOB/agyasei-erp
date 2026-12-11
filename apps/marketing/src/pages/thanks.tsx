import { ArrowLeft, CheckCircle2 } from 'lucide-react';
import { Link } from 'react-router';
import { Button } from '@/components/ui/button';
import { useTitle } from '@/lib/use-title';

export function ThanksPage() {
  useTitle('Thank you');
  return (
    <div className="mx-auto max-w-xl px-4 py-24 text-center sm:px-6">
      <span className="mx-auto grid size-16 place-items-center rounded-full bg-emerald-50 text-emerald-600 motion-safe:animate-in motion-safe:zoom-in-50 motion-safe:duration-500">
        <CheckCircle2 className="size-8" aria-hidden="true" />
      </span>
      <h1 className="mt-6 text-3xl font-bold tracking-tight">Thank you — we have your request.</h1>
      <p className="mt-4 text-lg text-muted-foreground">We will reply within two working days to arrange a demo. There is nothing else you need to do.</p>
      <Button asChild variant="outline" className="mt-8">
        <Link to="/">
          <ArrowLeft /> Back to the home page
        </Link>
      </Button>
    </div>
  );
}
