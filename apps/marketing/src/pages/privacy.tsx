import { PRODUCT_NAME } from '@/lib/site';
import { useTitle } from '@/lib/use-title';

export function PrivacyPage() {
  useTitle('Privacy');
  return (
    <article className="mx-auto max-w-2xl px-4 py-16 sm:px-6 [&_h2]:mt-10 [&_h2]:text-xl [&_h2]:font-semibold [&_p]:mt-3 [&_p]:text-muted-foreground [&_li]:text-muted-foreground [&_ul]:mt-3 [&_ul]:list-disc [&_ul]:space-y-2 [&_ul]:pl-5">
      <h1 className="text-3xl font-bold tracking-tight">Privacy</h1>
      <p>This page covers this website and its demo-request form. It does not cover the {PRODUCT_NAME} product itself, which each customer runs under its own agreement.</p>

      <h2>What we collect</h2>
      <p>Only what you type into the demo form: your name, your business's name, your email, your phone number if you give it, your country, how many outlets you run, and your message.</p>
      <p>
        We do not store your internet address. To stop abuse we keep a one-way fingerprint of it (a keyed hash) that cannot be turned back into the address.
      </p>

      <h2>What we do not do</h2>
      <ul>
        <li>No cookies, no analytics, no advertising trackers.</li>
        <li>Nothing on this site loads from another company's servers.</li>
        <li>We never sell or share your details.</li>
      </ul>

      <h2>How long we keep it</h2>
      <p>A demo request is deleted automatically one year after it arrives, sooner if you ask.</p>

      <h2>Your choices</h2>
      <p>Reply to any email from us to see, correct or delete what we hold about you.</p>
    </article>
  );
}
