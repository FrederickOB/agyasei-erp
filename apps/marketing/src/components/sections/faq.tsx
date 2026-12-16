import { Plus } from 'lucide-react';
import { DemoLink } from '@/components/demo-link';

/**
 * The questions a distributor asks before a demo. Native <details>, so it
 * needs no script and works the same with the CSP and without JavaScript.
 * Every answer describes something already built, or says plainly that it is not.
 */
const FAQ = [
  {
    q: 'What happens when the network goes down?',
    a: 'Nothing changes at the counter. Sales, payments, stock moves and credit are kept on the tablet for hours or days. When the network returns they are sent to head office once each, never lost and never counted twice.',
  },
  {
    q: 'What do I need to run it?',
    a: 'A low-cost Android tablet at each counter. Laptops and Android phones work too, for the office or a manager on the move. It installs from the browser, with no app store. Receipts print on Bluetooth or USB receipt printers, through an Android print app, or on A4.',
  },
  {
    q: 'Does it take mobile money?',
    a: 'Yes. Cash, mobile money, bank transfer, cheque and credit are all payment methods, with a reference for each, and one sale can be split across several. Mobile-money and bank statements can then be matched against what was recorded.',
  },
  {
    q: 'Will it work for what I sell?',
    a: 'If you sell from several outlets, yes. Bring your products in from a spreadsheet, with retail and wholesale prices. Goods sold by weight, length or area are counted exactly. The first ready-made set-up is for building materials, and any other trade starts from its own catalogue.',
  },
  {
    q: 'Can my staff change prices or credit limits?',
    a: 'Only if you let them. You decide what each role can do and which outlets each person works in. A typical set-up lets counter staff sell and look up stock, managers adjust stock and sell on credit up to a limit, and head office see everything.',
  },
  {
    q: 'What if a tablet is lost or stolen?',
    a: 'Lock it from the office. When it next connects it sends any sales it is still holding, then wipes itself. Each person signs in with their own PIN, so a found tablet does not open for whoever picks it up.',
  },
  {
    q: 'Does it do payroll?',
    a: 'It records hours, roles, gross pay and commissions, and produces a payroll register for your accountant or payroll bureau. They work out PAYE and SSNIT, and their figures come back in. It does not keep its own tax tables, so it never pays someone on last year’s rates.',
  },
  {
    q: 'How does it handle VAT?',
    a: 'Tax is worked out on every line from rates kept by date, so an old sale always uses the rate of its day. How e-VAT invoicing applies to a counter with no network is being confirmed with a GRA-registered tax practitioner. We will tell you exactly where that stands at your demo.',
  },
  {
    q: 'How much does it cost?',
    a: 'It depends on how many outlets you run. We give you a price after the demo, once we know your business.',
  },
  {
    q: 'How long does it take to start?',
    a: 'Your first outlet goes live with a set-up link. Products and opening stock come in from a spreadsheet, and tablets are added by scanning a QR code. Add the rest of your outlets when you are ready.',
  },
] as const;

export function FaqSection() {
  return (
    <section id="faq" aria-labelledby="faq-title" className="scroll-mt-24 py-24 sm:py-32">
      <div className="mx-auto grid max-w-6xl gap-12 px-4 sm:px-6 lg:grid-cols-[1fr_1.6fr] lg:gap-16">
        <div data-reveal className="lg:sticky lg:top-28 lg:self-start">
          <p className="text-sm font-medium text-violet-ink">Questions</p>
          <h2 id="faq-title" className="mt-3 text-4xl font-semibold tracking-[-0.025em] text-balance sm:text-5xl">
            What distributors ask us
          </h2>
          <p className="mt-4 text-lg text-muted-foreground text-pretty">
            Something else on your mind?{' '}
            <DemoLink className="text-violet-ink underline decoration-violet-ink/30 underline-offset-4 transition-colors hover:decoration-violet-ink">
              Ask us with a demo request
            </DemoLink>
            .
          </p>
        </div>

        <div data-reveal className="border-b">
          {FAQ.map(({ q, a }) => (
            <details key={q} className="group border-t">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-6 py-5 text-[17px] font-medium transition-colors hover:text-violet-ink focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/60 [&::-webkit-details-marker]:hidden">
                {q}
                <Plus
                  className="size-5 shrink-0 text-muted-foreground transition-transform duration-200 ease-out-soft group-open:rotate-45"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
              </summary>
              <p className="faq-a max-w-2xl pb-6 leading-relaxed text-muted-foreground">{a}</p>
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}
