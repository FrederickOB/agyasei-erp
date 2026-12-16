import { demoRequestBody, type DemoRequestBody } from '@erp/contracts/public';
import { useMutation } from '@tanstack/react-query';
import { AlertCircle, CheckCircle2, Clock, MonitorSmartphone } from 'lucide-react';
import { useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import FoldSend from '@/components/bits/fold-send';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { RadioGroup, RadioPill } from '@/components/ui/radio-group';
import { Textarea } from '@/components/ui/textarea';
import { DemoRequestError, submitDemoRequest } from '@/lib/api';
import { countries, demoEndpoint, OUTLET_BANDS } from '@/lib/site';
import { useTitle } from '@/lib/use-title';

type Fields = {
  name: string;
  company: string;
  email: string;
  phone: string;
  country: string;
  outletsBand: string;
  message: string;
  /** Honeypot: hidden from people, filled by bots. */
  website: string;
};
type FieldName = Exclude<keyof Fields, 'website'>;

const EMPTY: Fields = { name: '', company: '', email: '', phone: '', country: '', outletsBand: '', message: '', website: '' };

/** One plain-language message per field, whatever zod's issue was. */
const FIELD_ERROR: Record<FieldName, string> = {
  name: 'Please tell us your name.',
  company: 'Please tell us the name of your business.',
  email: 'Please enter an email address we can reply to.',
  phone: 'Please enter a phone number with at least 5 digits, or leave it blank.',
  country: 'Please choose where your business is.',
  outletsBand: 'Please choose how many outlets you run.',
  message: 'Please keep your message under 2,000 characters.',
};

export type Validated = { ok: true; body: DemoRequestBody } | { ok: false; errors: Partial<Record<FieldName, string>> };

/** Validate with the very schema the API parses with (@erp/contracts). */
export function validate(fields: Fields, elapsedMs: number): Validated {
  const parsed = demoRequestBody.safeParse({ ...fields, elapsedMs });
  if (parsed.success) return { ok: true, body: parsed.data };
  const errors: Partial<Record<FieldName, string>> = {};
  for (const issue of parsed.error.issues) {
    const key = issue.path[0];
    if (typeof key === 'string' && key in FIELD_ERROR) errors[key as FieldName] = FIELD_ERROR[key as FieldName];
  }
  return { ok: false, errors };
}

function Field({ id, label, hint, error, children }: { id: string; label: ReactNode; hint?: string; error?: string | undefined; children: ReactNode }) {
  return (
    <div className="grid gap-2">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {error ? (
        <p id={`${id}-error`} className="flex items-center gap-1.5 text-sm font-medium text-destructive">
          <AlertCircle className="size-4" aria-hidden="true" /> {error}
        </p>
      ) : hint ? (
        <p id={`${id}-hint`} className="text-sm text-muted-foreground">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

const Optional = () => <span className="font-normal text-muted-foreground">(optional)</span>;

export function DemoPage({ endpoint = demoEndpoint(), now = () => Date.now() }: { endpoint?: string | null; now?: () => number }) {
  useTitle('Ask for a demo');
  const navigate = useNavigate();
  const uid = useId();
  const id = (f: string) => `${uid}-${f}`;
  const opened = useRef(now());
  const countryList = useMemo(countries, []);
  const [fields, setFields] = useState<Fields>(EMPTY);
  const [errors, setErrors] = useState<Partial<Record<FieldName, string>>>({});
  const summary = useRef<HTMLDivElement>(null);

  const send = useMutation({
    mutationFn: (body: DemoRequestBody) => submitDemoRequest(endpoint as string, body),
    // Never retried automatically: a request the API took and a network that
    // then dropped the answer would be sent twice. The visitor presses again.
    retry: false,
  });
  // The request the send button is about to post, checked and normalised.
  const ready = useRef<DemoRequestBody | null>(null);

  const set = (f: keyof Fields) => (value: string) => {
    setFields((prev) => ({ ...prev, [f]: value }));
    if (f !== 'website' && errors[f]) setErrors((prev) => ({ ...prev, [f]: undefined }));
  };

  // The send button presses itself on Enter in a field (it is the form's
  // submit button) and handles the press: the form never submits on its own.
  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
  }

  /** Checks the fields before the button folds; a wrong field stops it there. */
  function canSend(): boolean {
    if (!endpoint || send.isPending) return false;
    const result = validate(fields, Math.max(0, Math.round(now() - opened.current)));
    if (!result.ok) {
      setErrors(result.errors);
      const first = (Object.keys(FIELD_ERROR) as FieldName[]).find((f) => result.errors[f]);
      if (first) document.getElementById(id(first))?.focus();
      return false;
    }
    setErrors({});
    ready.current = result.body;
    return true;
  }

  async function deliver(): Promise<void> {
    if (!ready.current) throw new Error('Nothing to send');
    await send.mutateAsync(ready.current);
  }

  const aria = (f: FieldName, hasHint = false) => ({
    id: id(f),
    name: f,
    'aria-invalid': errors[f] ? true : undefined,
    'aria-describedby': errors[f] ? `${id(f)}-error` : hasHint ? `${id(f)}-hint` : undefined,
  });

  const failure = send.error instanceof DemoRequestError ? send.error.message : send.error ? 'Something went wrong. Please try again.' : null;

  return (
    <div className="mx-auto grid max-w-6xl gap-12 px-4 py-14 sm:px-6 lg:grid-cols-[1fr_1.4fr]">
      <div>
        <h1 className="text-4xl font-semibold tracking-[-0.025em] sm:text-5xl">Ask for a demo</h1>
        <p className="mt-4 text-lg text-muted-foreground">
          Tell us a little about your business and we will set up a demo that looks like it — then show it to you with the network switched off.
        </p>
        <ul className="mt-8 space-y-4 text-muted-foreground">
          <li className="flex gap-3">
            <Clock className="mt-0.5 size-[18px] shrink-0" strokeWidth={1.75} aria-hidden="true" />
            <span>We reply within two working days.</span>
          </li>
          <li className="flex gap-3">
            <MonitorSmartphone className="mt-0.5 size-[18px] shrink-0" strokeWidth={1.75} aria-hidden="true" />
            <span>The demo runs on a tablet or a laptop, in person or on a call.</span>
          </li>
          <li className="flex gap-3">
            <CheckCircle2 className="mt-0.5 size-[18px] shrink-0" strokeWidth={1.75} aria-hidden="true" />
            <span>
              We use your details only to reply. See{' '}
              <Link className="text-violet-ink underline underline-offset-4 decoration-violet-ink/30 transition-colors hover:decoration-violet-ink" to="/privacy">
                privacy
              </Link>
              .
            </span>
          </li>
        </ul>
      </div>

      <div className="surface rounded-2xl p-6 sm:p-8">
        {!endpoint ? (
          <div role="status" data-testid="form-off" className="mb-6 rounded-lg bg-muted px-4 py-3 text-sm text-muted-foreground">
            The demo form is not taking requests on this copy of the site.
          </div>
        ) : null}

        <div ref={summary} tabIndex={-1} className="outline-none">
          {failure ? (
            <div role="alert" data-testid="form-error" className="mb-6 flex gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive">
              <AlertCircle className="size-5 shrink-0" aria-hidden="true" />
              <p>{failure}</p>
            </div>
          ) : null}
        </div>

        <form noValidate onSubmit={onSubmit} aria-label="Ask for a demo" className="grid gap-6">
          <div className="grid gap-6 sm:grid-cols-2">
            <Field id={id('name')} label="Your name" error={errors.name}>
              <Input {...aria('name')} autoComplete="name" maxLength={120} value={fields.name} onChange={(e) => set('name')(e.target.value)} />
            </Field>
            <Field id={id('company')} label="Business name" error={errors.company}>
              <Input {...aria('company')} autoComplete="organization" maxLength={200} value={fields.company} onChange={(e) => set('company')(e.target.value)} />
            </Field>
            <Field id={id('email')} label="Email" error={errors.email}>
              <Input {...aria('email')} type="email" inputMode="email" autoComplete="email" maxLength={254} value={fields.email} onChange={(e) => set('email')(e.target.value)} />
            </Field>
            <Field id={id('phone')} label={<>Phone or WhatsApp <Optional /></>} error={errors.phone}>
              <Input {...aria('phone')} type="tel" inputMode="tel" autoComplete="tel" maxLength={32} value={fields.phone} onChange={(e) => set('phone')(e.target.value)} />
            </Field>
          </div>

          <Field id={id('country')} label="Where is your business?" error={errors.country}>
            <NativeSelect {...aria('country')} autoComplete="country" value={fields.country} onChange={(e) => set('country')(e.target.value)}>
              <option value="" disabled>
                Choose a country
              </option>
              {countryList.map((c) => (
                <option key={c.code} value={c.code}>
                  {c.name}
                </option>
              ))}
            </NativeSelect>
          </Field>

          <fieldset className="grid gap-3" aria-describedby={errors.outletsBand ? `${id('outletsBand')}-error` : undefined}>
            <legend className="mb-1 text-sm font-medium">How many outlets do you run?</legend>
            <RadioGroup
              id={id('outletsBand')}
              name="outletsBand"
              aria-label="How many outlets do you run?"
              aria-invalid={errors.outletsBand ? true : undefined}
              value={fields.outletsBand}
              onValueChange={set('outletsBand')}
              className="flex flex-wrap gap-2"
            >
              {OUTLET_BANDS.map((b) => (
                <RadioPill key={b.value} value={b.value} aria-invalid={errors.outletsBand ? true : undefined}>
                  {b.label}
                </RadioPill>
              ))}
            </RadioGroup>
            {errors.outletsBand ? (
              <p id={`${id('outletsBand')}-error`} className="flex items-center gap-1.5 text-sm font-medium text-destructive">
                <AlertCircle className="size-4" aria-hidden="true" /> {errors.outletsBand}
              </p>
            ) : null}
          </fieldset>

          <Field id={id('message')} label={<>Anything we should know? <Optional /></>} hint="What you sell, how you sell on credit, what you use today" error={errors.message}>
            <Textarea {...aria('message', true)} rows={4} maxLength={2000} value={fields.message} onChange={(e) => set('message')(e.target.value)} />
          </Field>

          {/* Honeypot. Off-screen, out of the tab order, ignored by autofill and
              screen readers; a person never fills it. */}
          <div aria-hidden="true" className="absolute -left-[10000px] top-auto size-px overflow-hidden">
            <label htmlFor={id('website')}>Leave this empty</label>
            <input id={id('website')} name="website" type="text" tabIndex={-1} autoComplete="off" value={fields.website} onChange={(e) => set('website')(e.target.value)} />
          </div>

          {/* Folds into a paper plane while the request is on its way, flies off
              when the API has it, and offers to try again if it did not. */}
          <FoldSend
            type="submit"
            label="Send request"
            pendingLabel="Sending"
            successLabel="Sent"
            retryLabel="Try again"
            background="#6b5ce7"
            color="#ffffff"
            successColor="#ffffff"
            errorColor="#ffffff"
            width={188}
            height={48}
            radius={10}
            disabled={!endpoint}
            canSend={canSend}
            onSend={deliver}
            onSuccess={() => navigate('/thanks', { replace: true })}
            onError={() => summary.current?.focus()}
            className="justify-self-start text-[15px]"
          />
        </form>
      </div>
    </div>
  );
}
