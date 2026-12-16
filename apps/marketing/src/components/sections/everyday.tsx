import {
  ArrowLeftRight,
  BellRing,
  ClipboardCheck,
  FileSpreadsheet,
  Landmark,
  LockKeyhole,
  Printer,
  QrCode,
  ReceiptText,
  Smartphone,
  Truck,
  Undo2,
} from 'lucide-react';
import type { CSSProperties } from 'react';
import { CounterKitScene } from '@/components/iso/scenes';

/** The everyday features a buyer asks about, each one already built. */
const ITEMS = [
  { icon: Smartphone, title: 'Mobile money and split payments', body: 'Cash, mobile money, bank transfer, cheque or credit, with a reference, or several on one sale' },
  { icon: ClipboardCheck, title: 'Till open and cash-up', body: 'Count the drawer at close and see the difference against what was sold' },
  { icon: Undo2, title: 'Voids, returns and credit notes', body: 'Each at the original sale’s prices, back into stock or written off' },
  { icon: Printer, title: 'Receipts on any printer', body: 'Bluetooth and USB receipt printers, an Android print app, or A4' },
  { icon: ReceiptText, title: 'Purchase orders with approval', body: 'Order from several suppliers. Nobody approves their own order' },
  { icon: ArrowLeftRight, title: 'Goods received, even offline', body: 'Receive a short delivery against its order and the rest stays open' },
  { icon: Truck, title: 'Haulier dispatch and freight cost', body: 'Track deliveries, and see freight as a share of sales for each outlet' },
  { icon: BellRing, title: 'Reorder points', body: 'A warning before an outlet runs out, from thresholds you set' },
  { icon: Landmark, title: 'Bank and mobile-money reconciliation', body: 'Match statements to what the system recorded, and see what is left' },
  { icon: FileSpreadsheet, title: 'Start from your spreadsheet', body: 'Bring in products and opening stock from a CSV file, checked before anything is saved' },
  { icon: QrCode, title: 'Tablets set up by QR code', body: 'Scan to enrol a tablet to an outlet. Each person signs in with their own PIN' },
  { icon: LockKeyhole, title: 'A lost tablet locked from the office', body: 'It sends any sales it holds when it reconnects, then wipes itself' },
] as const;

export function EverydaySection() {
  return (
    <section aria-labelledby="everyday-title" className="pb-24 sm:pb-32">
      <div className="mx-auto max-w-6xl px-4 sm:px-6">
        <div data-reveal className="grid items-center gap-8 border-t pt-12 md:grid-cols-[1fr_auto]">
          <div>
            <h2 id="everyday-title" className="max-w-xl text-3xl font-semibold tracking-[-0.02em] text-balance sm:text-4xl">
              And the everyday details a busy counter needs
            </h2>
            <p className="mt-4 max-w-md text-muted-foreground">Everything done at the counter keeps working with the network off, and catches up when it returns.</p>
          </div>
          <CounterKitScene className="w-full max-w-[24rem] justify-self-center md:w-96" />
        </div>
        <ul className="mt-10 grid gap-x-8 gap-y-8 sm:grid-cols-2 lg:grid-cols-3">
          {ITEMS.map(({ icon: Icon, title, body }, i) => (
            <li key={title} data-reveal style={{ '--d': i % 3 } as CSSProperties} className="flex gap-4">
              <span className="pop-in grid size-9 shrink-0 place-items-center rounded-lg border bg-card text-muted-foreground">
                <Icon className="size-[18px]" strokeWidth={1.75} aria-hidden="true" />
              </span>
              <div>
                <h3 className="font-sans text-[15px] font-medium">{title}</h3>
                <p className="mt-1 text-[15px] leading-relaxed text-muted-foreground">{body}</p>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
