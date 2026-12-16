import {
  ArrowRight,
  BookOpenCheck,
  Boxes,
  Check,
  Clock3,
  CloudOff,
  CreditCard,
  Printer,
  RefreshCw,
  Truck,
  UserRound,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { ChunkBoundary } from "@/components/chunk-boundary";
import SplitFlapText from "@/components/bits/split-flap-text";
import { DemoLink } from "@/components/demo-link";
import { FeatureBento } from "@/components/feature-bento";
import { HeroScene } from "@/components/hero-scene";
import { HERO_GOODS, HeroWord } from "@/components/hero-word";
import {
  StartFormScene,
  StartOutletsScene,
  StartTabletScene,
} from "@/components/iso/scenes";
import { CompareSection } from "@/components/sections/compare";
import { EverydaySection } from "@/components/sections/everyday";
import { FaqSection } from "@/components/sections/faq";
import { ProblemSection } from "@/components/sections/problem";
import { RolesSection } from "@/components/sections/roles";
import { TrustSection } from "@/components/sections/trust";
import { Button } from "@/components/ui/button";
import { useInView, useRevealAll } from "@/lib/motion";
import { PRODUCT_NAME } from "@/lib/site";
import { useTitle } from "@/lib/use-title";
import ScrambledText from "@/components/ScrambledText";

const HeroRotator = lazy(() => import("@/components/hero-rotator"));
const WebThreads = lazy(() => import("@/components/bits/web-threads"));

/** What happens at a counter in a day, in the order a day runs. */
const DAY = [
  { icon: Check, text: "Cash sale recorded" },
  { icon: CreditCard, text: "Credit payment taken" },
  { icon: Truck, text: "Stock transfer received" },
  { icon: Printer, text: "Receipt printed" },
  { icon: CloudOff, text: "Kept on the tablet" },
  { icon: RefreshCw, text: "Synced to head office" },
  { icon: Boxes, text: "Low-stock warning" },
  { icon: BookOpenCheck, text: "Books balanced" },
] as const;

const PROOF = [
  { big: "Days", small: "an outlet can keep trading with no network at all" },
  { big: "Once", small: "every sale is counted, never lost and never twice" },
  { big: "Zero", small: "silent overwrites: a person settles every conflict" },
  { big: "One", small: "view of stock and sales across every outlet" },
] as const;

const STEPS = [
  {
    n: "1",
    scene: StartFormScene,
    title: "Tell us about your business",
    body: "How many outlets, what you sell, and how you sell on credit. It takes two minutes.",
  },
  {
    n: "2",
    scene: StartTabletScene,
    title: "See it with your own catalogue",
    body: "We walk you through a demo set up like your business, on a tablet, with the network switched off.",
  },
  {
    n: "3",
    scene: StartOutletsScene,
    title: "Start at one outlet",
    body: "Your first outlet goes live with a set-up link. Add the rest when you are ready.",
  },
] as const;

/** The sync states, as the CTA tells the story: kept, sent, held for a person. */
const STATES = [
  {
    icon: Clock3,
    tone: "text-amber",
    title: "No network",
    sub: "3 sales kept on the tablet",
  },
  {
    icon: Check,
    tone: "text-mint",
    title: "Back online",
    sub: "Every sale sent, once",
  },
  {
    icon: UserRound,
    tone: "text-amber",
    title: "Credit limit held",
    sub: "Waiting for a manager",
  },
] as const;

const d = (n: number) => ({ "--d": n }) as CSSProperties;

/* The demo sits below the first screen, so it and the motion library it uses
   arrive as their own chunk instead of in the first download. */
const OfflineDemo = lazy(() =>
  import("@/components/offline-demo").then((m) => ({ default: m.OfflineDemo })),
);

/** The CTA's departure board: it plays the sync story once, when it scrolls into view. */
const BOARD = ["NO NETWORK", "3 SALES KEPT", "BACK ONLINE", "ALL SENT"];

/**
 * Glowing threads behind the closing panel, joined at bright points like
 * outlets on one network; a click on the panel sends light along them. Loaded
 * only as the panel comes near, faded out behind the words, and paused by the
 * component itself whenever it is off screen.
 */
function CtaThreads() {
  const ref = useRef<HTMLDivElement>(null);
  const near = useInView(ref, "300px 0px");
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    if (near) setMounted(true);
  }, [near]);
  return (
    <div
      ref={ref}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 -z-10 [mask-image:linear-gradient(100deg,transparent_15%,black_70%)]"
    >
      {mounted ? (
        <ChunkBoundary resetKey="cta-threads" fallback={null}>
          <Suspense fallback={null}>
            <WebThreads
              colors={["#6b5ce7", "#a99ff5", "#16935f"]}
              coreColor="#ffffff"
              threadCount={7}
              speed={0.16}
              frequency={4}
              spread={0.22}
              nodes={2}
              pinch={0.62}
              position={0.52}
              angle={-8}
              glow={0.018}
              brightness={0.55}
              opacity={0.85}
              grain={0}
              mouseStrength={0.4}
              dpr={1.5}
            />
          </Suspense>
        </ChunkBoundary>
      ) : null}
    </div>
  );
}

function SyncBoard() {
  const ref = useRef<HTMLDivElement>(null);
  const inView = useInView(ref, "0px 0px -20% 0px");
  const [started, setStarted] = useState(false);
  useEffect(() => {
    if (inView) setStarted(true);
  }, [inView]);
  return (
    <div
      ref={ref}
      aria-hidden="true"
      className="flex justify-center rounded-xl border border-white/10 bg-black/25 px-3 py-5"
    >
      <SplitFlapText
        words={started ? BOARD : [""]}
        loop={false}
        padTo={12}
        align="center"
        cycleDelay={1300}
        flipsPerChar={6}
        tileColor="#29274a"
        textColor="#ffffff"
        fontSize="clamp(18px, 4.6vw, 30px)"
        gap={4}
        tileRadius={6}
        depth={0.4}
      />
    </div>
  );
}

export function HomePage() {
  useTitle();
  const page = useRevealAll<HTMLDivElement>();

  return (
    <div ref={page}>
      {/* ------------------------------------------------------------- hero */}
      <section className="relative -mt-[68px] overflow-hidden pt-[68px]">
        <div className="mx-auto grid max-w-7xl items-center gap-8 px-4 pb-12 pt-12 sm:px-6 lg:min-h-[calc(100svh-68px)] lg:grid-cols-[1fr_1.15fr] lg:gap-0 lg:py-12">
          <div className="relative z-10 max-w-xl">
            {/* <h1
              style={d(0)}
              className="rise text-[2.5rem] font-semibold leading-[1.04] tracking-[-0.03em] text-balance sm:text-6xl lg:text-[4.25rem]"
            >
              Run every outlet as one business,{" "}
              <span className="text-muted-foreground">
                even when the network is down
              </span>
            </h1> */}
            <p
              style={d(0)}
              className="rise mb-5 text-lg font-medium sm:text-xl"
            >
              <span className="sr-only">
                Sell {HERO_GOODS.slice(0, -1).join(", ")} and{" "}
                {HERO_GOODS.at(-1)} with the network off
              </span>
              <span aria-hidden="true" className="flex flex-wrap items-center gap-x-2 gap-y-1">
                Sell
                <ChunkBoundary resetKey="hero-rotator" fallback={<HeroWord />}>
                  <Suspense fallback={<HeroWord />}>
                    <HeroRotator />
                  </Suspense>
                </ChunkBoundary>
                <span className="text-muted-foreground">with the network off</span>
              </span>
            </p>
            <ScrambledText
              className="scrambled-text-demo"
              effect="scramble"
              radius={100}
              strength={1}
              trail={0.6}
              duration={1.2}
              speed={0.5}
              scrambleChars=".:"
              clickBurst
              intro
            >
              <h1
                style={d(0)}
                className="rise text-[2.5rem] font-semibold leading-[1.04] tracking-[-0.03em] text-balance sm:text-6xl lg:text-[4.25rem]"
              >
                Run every outlet as one business,{" "}
                <span className="text-muted-foreground">
                  even when the network is down
                </span>
              </h1>
            </ScrambledText>

            <p
              style={d(1)}
              className="rise mt-6 max-w-[36rem] text-lg leading-relaxed text-muted-foreground text-pretty sm:text-xl sm:leading-[1.5]"
            >
              {PRODUCT_NAME} is point of sale, stock, customer credit and
              accounts for distributors with many outlets. It runs on low-cost
              Android tablets, in places where the connection comes and goes.
            </p>

            <div
              style={d(2)}
              className="rise mt-8 flex flex-col gap-3 sm:flex-row"
            >
              <Button asChild size="lg">
                <DemoLink>
                  Ask for a demo <ArrowRight />
                </DemoLink>
              </Button>
              <Button asChild size="lg" variant="outline">
                <a href="#try-it">
                  <CloudOff className="text-amber" /> Try it with the network
                  off
                </a>
              </Button>
            </div>
          </div>

          <div className="relative -mx-4 h-[22rem] sm:mx-0 sm:h-[30rem] lg:-mr-24 lg:h-[40rem]">
            <HeroScene />
          </div>
        </div>
      </section>

      {/* ---------------------------------------------------- a counter's day */}
      <section
        aria-label="Things that happen at the counter"
        className="border-y bg-card"
      >
        <ul className="mx-auto grid max-w-6xl grid-cols-2 gap-x-6 gap-y-3 px-4 py-6 text-sm text-muted-foreground sm:px-6 md:grid-cols-4">
          {DAY.map(({ icon: Icon, text }) => (
            <li key={text} className="flex items-center gap-2">
              <Icon
                className="size-4 shrink-0"
                strokeWidth={1.75}
                aria-hidden="true"
              />{" "}
              {text}
            </li>
          ))}
        </ul>
      </section>

      <ProblemSection />

      {/* ---------------------------------------------------------- try it */}
      <section
        id="try-it"
        className="scroll-mt-24 border-y bg-card py-24 sm:py-32"
      >
        <div className="mx-auto max-w-7xl px-4 sm:px-6">
          <div data-reveal className="mx-auto max-w-2xl text-center">
            <p className="text-sm font-medium text-violet-ink">Try it</p>
            <h2 className="mt-3 text-4xl font-semibold tracking-[-0.025em] text-balance sm:text-5xl">
              Switch the network off and keep selling
            </h2>
            <p className="mt-4 text-lg text-muted-foreground text-pretty">
              Tap a product to make a sale. Then turn the network back on, and
              watch head office catch up: every sale, once.
            </p>
          </div>
          <div data-reveal style={d(2)} className="mt-12">
            <ChunkBoundary resetKey="offline-demo">
              <Suspense
                fallback={<div aria-busy="true" className="min-h-[440px]" />}
              >
                <OfflineDemo />
              </Suspense>
            </ChunkBoundary>
          </div>
        </div>
      </section>

      {/* -------------------------------------------------------- features */}
      <section id="features" className="scroll-mt-24 py-24 sm:pb-32 sm:pt-32">
        <div className="mx-auto max-w-6xl px-4 sm:px-6">
          <div data-reveal className="max-w-2xl">
            <p className="text-sm font-medium text-violet-ink">What it does</p>
            <h2 className="mt-3 text-4xl font-semibold tracking-[-0.025em] text-balance sm:text-5xl">
              Everything a distributor runs on, in one place
            </h2>
            <p className="mt-4 text-lg text-muted-foreground">
              From the counter to the books, every outlet works from the same
              records.
            </p>
          </div>
          <div className="mt-12">
            <FeatureBento />
          </div>
        </div>
      </section>

      <EverydaySection />

      <RolesSection />

      <CompareSection />

      {/* ----------------------------------------------------------- proof */}
      <section className="border-y bg-card py-16 sm:py-20">
        <ul className="mx-auto grid max-w-6xl grid-cols-2 gap-x-6 gap-y-10 px-4 sm:px-6 lg:grid-cols-4">
          {PROOF.map((p, i) => (
            <li key={p.big} data-reveal style={d(i)} className="border-l pl-5">
              <p className="font-display text-4xl font-semibold tracking-[-0.025em] sm:text-5xl">
                {p.big}
              </p>
              <p className="mt-3 text-[15px] leading-relaxed text-muted-foreground">
                {p.small}
              </p>
            </li>
          ))}
        </ul>
        <p
          data-reveal
          className="mx-auto mt-12 flex max-w-6xl items-center gap-2 px-4 text-sm text-muted-foreground sm:px-6"
        >
          <span
            className="size-1.5 shrink-0 rounded-full bg-violet"
            aria-hidden="true"
          />
          Going live first with a building-materials distributor in the Bono
          Region of Ghana, January 2027
        </p>
      </section>

      <div className="pt-24 sm:pt-32">
        <TrustSection />
      </div>

      {/* ------------------------------------------------------------ steps */}
      <section
        id="start"
        className="scroll-mt-24 border-y bg-card py-24 sm:py-32"
      >
        <div className="mx-auto max-w-6xl px-4 sm:px-6">
          <div data-reveal className="max-w-2xl">
            <p className="text-sm font-medium text-violet-ink">How it starts</p>
            <h2 className="mt-3 text-4xl font-semibold tracking-[-0.025em] text-balance sm:text-5xl">
              Live at one outlet first, without a big-bang switchover
            </h2>
          </div>
          <div className="relative mt-12">
            <div
              aria-hidden="true"
              className="absolute left-0 right-0 top-5 hidden h-px bg-border md:block"
            >
              <div className="draw-on-scroll h-full w-full bg-violet" />
            </div>
            <ol className="relative grid gap-10 md:grid-cols-3 md:gap-8">
              {STEPS.map((s, i) => (
                <li
                  key={s.n}
                  data-reveal
                  style={d(i)}
                  className="flex flex-col"
                >
                  <span className="pop-in grid size-10 place-items-center rounded-[10px] border bg-card font-display text-base font-semibold tabular-nums text-violet-ink ring-8 ring-card">
                    {s.n}
                  </span>
                  <h3 className="mt-6 text-xl font-medium">{s.title}</h3>
                  <p className="mb-6 mt-2 leading-relaxed text-muted-foreground">
                    {s.body}
                  </p>
                  {/* mt-auto lines the three pictures up whatever the length of the text above */}
                  <div className="mt-auto grid h-48 place-items-center rounded-xl border bg-background px-4">
                    <s.scene className="h-40 w-full" />
                  </div>
                </li>
              ))}
            </ol>
          </div>
        </div>
      </section>

      <FaqSection />

      {/* -------------------------------------------------------------- CTA */}
      <section className="px-4 pb-24 sm:px-6">
        <div
          data-reveal
          className="relative isolate mx-auto max-w-6xl overflow-hidden rounded-[20px] bg-foreground px-6 py-14 text-white sm:px-14 sm:py-16"
        >
          <CtaThreads />
          <div className="relative grid items-center gap-10 lg:grid-cols-[1.3fr_1fr]">
            <div>
              <h2 className="text-4xl font-semibold leading-[1.08] tracking-[-0.025em] text-balance sm:text-5xl">
                See it working with the network off
              </h2>
              <p className="mt-5 max-w-lg text-lg text-white/70">
                We will show you a sale, a credit payment and a stock transfer
                with the network off, then switch it back on. Pricing depends on
                how many outlets you run, and we quote it after the demo.
              </p>
              <Button
                asChild
                size="lg"
                className="mt-8 bg-white text-foreground hover:bg-white/90"
              >
                <DemoLink>
                  Ask for a demo <ArrowRight />
                </DemoLink>
              </Button>
            </div>

            <div className="grid gap-4">
            <SyncBoard />
            <ul aria-label="What you will see" className="grid gap-2">
              {STATES.map(({ icon: Icon, tone, title, sub }, i) => (
                <li
                  key={title}
                  style={{ "--t": i + 2 } as CSSProperties}
                  className="then-in flex items-center gap-3 rounded-xl border border-white/10 bg-white/[0.04] px-4 py-3"
                >
                  <Icon
                    className={`size-[18px] shrink-0 ${tone}`}
                    aria-hidden="true"
                  />
                  <span className="text-sm font-medium">{title}</span>
                  <span className="ml-auto text-right text-sm text-white/60">
                    {sub}
                  </span>
                </li>
              ))}
            </ul>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
