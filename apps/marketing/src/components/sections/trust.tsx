import { BookCheck, Fingerprint, KeyRound, ShieldCheck, Smartphone, Users } from 'lucide-react';
import type { CSSProperties } from 'react';
import { KeptApartScene } from '@/components/iso/scenes';

/** The risks a buyer is weighing, and how the product answers each. */
const ITEMS = [
  {
    icon: ShieldCheck,
    title: 'Your data is yours alone',
    body: 'Each business’s records are kept apart, and a tablet downloads only what its user’s role and outlets allow.',
  },
  {
    icon: Fingerprint,
    title: 'Every sale counted once',
    body: 'Each sale carries its own key from the tablet, so a sale sent twice over a bad connection is recorded once.',
  },
  {
    icon: Users,
    title: 'People settle conflicts',
    body: 'When two outlets change the same thing offline, nothing is silently overwritten. It waits for a manager.',
  },
  {
    icon: Smartphone,
    title: 'A lost tablet can be locked',
    body: 'Lock it from the office. It sends any sales it is holding when it next connects, then wipes itself.',
  },
  {
    icon: KeyRound,
    title: 'A second step to sign in',
    body: 'Managers and accounts confirm sign-in with a second factor. Counter staff use a PIN on a shared tablet.',
  },
  {
    icon: BookCheck,
    title: 'Books checked by an accountant',
    body: 'Before your books go live, a qualified accountant reviews the accounts and a month of statements.',
  },
] as const;

export function TrustSection() {
  return (
    <section aria-labelledby="trust-title" className="pb-24 sm:pb-32">
      <div className="mx-auto max-w-6xl px-4 sm:px-6">
        <div data-reveal className="grid items-center gap-8 md:grid-cols-[1fr_auto]">
          <div className="max-w-2xl">
          <p className="text-sm font-medium text-violet-ink">Built to be trusted</p>
          <h2 id="trust-title" className="mt-3 text-4xl font-semibold tracking-[-0.025em] text-balance sm:text-5xl">
            Safe with your money, your stock and your customers
          </h2>
          </div>
          <KeptApartScene className="w-full max-w-[24rem] justify-self-center md:w-96" />
        </div>
        <ul className="mt-12 grid gap-px overflow-hidden rounded-2xl border bg-border sm:grid-cols-2 lg:grid-cols-3">
          {ITEMS.map(({ icon: Icon, title, body }, i) => (
            <li key={title} data-reveal style={{ '--d': i % 3 } as CSSProperties} className="bg-card p-6 sm:p-8">
              <Icon className="pop-in size-5 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
              <h3 className="mt-4 text-lg font-medium">{title}</h3>
              <p className="mt-2 text-[15px] leading-relaxed text-muted-foreground">{body}</p>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
