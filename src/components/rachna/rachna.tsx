"use client";

import { COOKIE_PATH, withBase } from "@/lib/base-path";
import type { CreatorStatus } from "@prisma/client";
import { cn } from "cn";
import { Check, Heart, Sparkles, X } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useRef, useState, useTransition } from "react";
import { setRachnaTips } from "@/actions/account";
import { useSidebar } from "@/components/sidebar-context";
import { Button } from "@/components/ui/button";
import { hourInZone } from "@/lib/format";
import {
  CONFETTI_MS,
  IDLE_MS,
  INTRO,
  MILESTONES,
  RACHNA_INTRO_COOKIE,
  dayCleared,
  dayKey,
  greetingDue,
  greetingFor,
  greetingLine,
  greetingPeriod,
  moodFor,
  nudgeFor,
  questProgress,
  questsFor,
  storageKey,
  tipsAllowed,
  tourKeyFor,
  type Mood,
  type QuestCounts,
  type RachnaCounts,
  type RachnaPose,
  type Speech,
  type TipKind,
} from "@/lib/rachna";
import tours from "./tours.json";

/*
 * Rachna, the guide ("creativity"). She lives in her own slot at the foot of
 * the sidebar (a strip at the top of the page on a phone), so what she says
 * can never sit on top of a row, a button or a line of text. She speaks in a
 * cloud; the thing she means gets a rose ring on the page. Click her and she
 * points: numbered arrows beside what needs doing now. One bubble at a time,
 * no sound, no outside picture: her art is the one illustration in
 * public/rachna.
 */

type Bubble = Speech & { anchor: string | null; kind: TipKind; title?: string; tour?: { step: number; total: number } };

type Pointer = { label: string; element: HTMLElement };

type Api = {
  userId: string;
  tipsOn: boolean;
  current: Bubble | null;
  asleep: boolean;
  pointing: boolean;
  pointers: string[];
  /** The live counts behind her quests and her mood, from the app layout. */
  counts: RachnaCounts;
  mood: Mood;
  /** True on the first page after signing in. */
  intro: boolean;
  say(bubble: Bubble): void;
  nudge(creatorId: string, status: CreatorStatus, context?: { arrivalDays?: number }): void;
  milestone(key: string, speech: Speech): void;
  startTour(): void;
  tourNext(direction: 1 | -1): void;
  togglePointing(): void;
  close(): void;
  /** Bumped when today's quests start again (after a tidy-up), so they count from the new figures. */
  questEpoch: number;
  /** A bulk change is under way: once the new counts arrive, today's quests start again from them, so the change is not counted as work done. */
  restartQuests(): void;
};

const RachnaContext = createContext<Api | null>(null);

export function useRachna(): Api | null {
  return useContext(RachnaContext);
}

const store = {
  get(key: string): string | null {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key: string, value: string) {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // Private window or blocked storage: she may repeat herself, nothing worse.
    }
  },
  remove(key: string) {
    try {
      window.localStorage.removeItem(key);
    } catch {
      // see above
    }
  },
  session(key: string): Set<string> {
    try {
      return new Set(JSON.parse(window.sessionStorage.getItem(key) ?? "[]") as string[]);
    } catch {
      return new Set();
    }
  },
  setSession(key: string, values: Set<string>) {
    try {
      window.sessionStorage.setItem(key, JSON.stringify([...values]));
    } catch {
      // see above
    }
  },
};

const MAX_POINTERS = 3;

/** The things on this page that need doing now: elements marked data-rachna-point, in page order. */
function findPointers(): Pointer[] {
  const out: Pointer[] = [];
  document.querySelectorAll<HTMLElement>("[data-rachna-point]").forEach((element) => {
    const label = element.getAttribute("data-rachna-point");
    if (label && out.length < MAX_POINTERS && element.getBoundingClientRect().height > 0) out.push({ label, element });
  });
  return out;
}

/** Scroll the thing she means into the middle of the window. */
function reveal(id: string) {
  document.getElementById(id)?.scrollIntoView({ block: "center", behavior: "smooth" });
}

export function RachnaProvider({ userId, tipsOn, counts, intro, children }: { userId: string; tipsOn: boolean; counts: RachnaCounts; intro: boolean; children: React.ReactNode }) {
  const pathname = usePathname();
  const [current, setCurrent] = useState<Bubble | null>(null);
  const queue = useRef<Bubble[]>([]);
  const [asleep, setAsleep] = useState(false);
  const [pointing, setPointing] = useState(false);
  const [pointers, setPointers] = useState<Pointer[]>([]);
  const tourStep = useRef<{ key: keyof typeof tours; step: number } | null>(null);
  const questRestart = useRef(false);
  const [questEpoch, setQuestEpoch] = useState(0);
  // The counts arrive again after the page refreshes; a pending restart takes them as the day's new start.
  useEffect(() => {
    if (!questRestart.current) return;
    questRestart.current = false;
    store.remove(storageKey(userId, `quests:${dayKey()}`));
    setQuestEpoch((epoch) => epoch + 1);
  }, [counts, userId]);
  const restartQuests = useCallback(() => {
    questRestart.current = true;
  }, []);

  const show = useCallback((bubble: Bubble) => {
    setAsleep(false);
    setPointing(false);
    setCurrent((open) => {
      if (open) {
        queue.current.push(bubble);
        return open;
      }
      return bubble;
    });
  }, []);

  const say = useCallback(
    (bubble: Bubble) => {
      if (!tipsAllowed(tipsOn, bubble.kind)) return;
      show(bubble);
    },
    [tipsOn, show],
  );

  const close = useCallback(() => {
    tourStep.current = null;
    setPointing(false);
    setCurrent(queue.current.shift() ?? null);
  }, []);

  const nudge = useCallback(
    (creatorId: string, status: CreatorStatus, context: { arrivalDays?: number } = {}) => {
      const speech = nudgeFor(status, context);
      if (!speech) return;
      const key = storageKey(userId, "nudged");
      const done = store.session(key);
      const mark = `${creatorId}:${status}`;
      if (done.has(mark)) return;
      done.add(mark);
      store.setSession(key, done);
      say({ ...speech, anchor: null, kind: "nudge" });
    },
    [userId, say],
  );

  const milestone = useCallback(
    (key: string, speech: Speech) => {
      const storeKey = storageKey(userId, "milestones");
      const done = new Set((store.get(storeKey) ?? "").split("|").filter(Boolean));
      if (done.has(key)) return;
      done.add(key);
      store.set(storeKey, [...done].join("|"));
      say({ ...speech, anchor: null, kind: "milestone" });
    },
    [userId, say],
  );

  const showTourStep = useCallback((key: keyof typeof tours, step: number) => {
    const steps = tours[key];
    const item = steps[step];
    tourStep.current = { key, step };
    setAsleep(false);
    setPointing(false);
    setCurrent({ pose: "point", text: item.text, title: item.title, anchor: item.anchor, kind: "tour", tour: { step, total: steps.length } });
    reveal(item.anchor);
  }, []);

  const startTour = useCallback(() => {
    const key = tourKeyFor(pathname);
    queue.current = [];
    if (!key) {
      tourStep.current = null;
      setAsleep(false);
      setPointing(false);
      setCurrent({ pose: "think", text: "No tour for this page yet. Home, Creators, a campaign board, Gifts and Reports each have one.", anchor: null, kind: "tour" });
      return;
    }
    showTourStep(key, 0);
  }, [pathname, showTourStep]);

  const tourNext = useCallback(
    (direction: 1 | -1) => {
      const state = tourStep.current;
      if (!state) return;
      const next = state.step + direction;
      if (next < 0 || next >= tours[state.key].length) {
        close();
        return;
      }
      showTourStep(state.key, next);
    },
    [close, showTourStep],
  );

  // Click her: numbered arrows beside what needs doing now on this page. Click again to stop.
  const togglePointing = useCallback(() => {
    setAsleep(false);
    setPointing((on) => {
      if (on) return false;
      tourStep.current = null;
      setCurrent(null);
      const found = findPointers();
      setPointers(found);
      found[0]?.element.scrollIntoView({ block: "center", behavior: "smooth" });
      return true;
    });
  }, []);

  // Ten quiet minutes and she naps; any click or key wakes her. Off with the tips.
  useEffect(() => {
    if (!tipsOn) return;
    let timer: number | undefined;
    const arm = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setAsleep(true), IDLE_MS);
    };
    const wake = () => {
      setAsleep(false);
      arm();
    };
    let last = 0;
    const onMove = () => {
      const now = Date.now();
      if (now - last > 30_000) {
        last = now;
        wake();
      }
    };
    arm();
    window.addEventListener("pointerdown", wake);
    window.addEventListener("keydown", wake);
    window.addEventListener("mousemove", onMove);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pointerdown", wake);
      window.removeEventListener("keydown", wake);
      window.removeEventListener("mousemove", onMove);
    };
  }, [tipsOn]);

  // Esc closes whatever she is saying or pointing at.
  useEffect(() => {
    if (!current && !pointing) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") close();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [current, pointing, close]);

  // The ring on the page: only ever an outline around the thing she means.
  useEffect(() => {
    const element = current?.anchor ? document.getElementById(current.anchor) : null;
    element?.classList.add("rachna-spot");
    return () => element?.classList.remove("rachna-spot");
  }, [current]);

  // A page change ends a tour or a pointing session mid-way. Not the first
  // render: the Home greeting is queued by a child before this effect runs.
  const lastPath = useRef(pathname);
  useEffect(() => {
    if (lastPath.current === pathname) return;
    lastPath.current = pathname;
    tourStep.current = null;
    setPointing(false);
    setCurrent(null);
  }, [pathname]);

  // The first page after signing in: she says hello. The cookie goes, so a reload stays quiet.
  useEffect(() => {
    if (!intro) return;
    document.cookie = `${RACHNA_INTRO_COOKIE}=; path=${COOKIE_PATH}; max-age=0`;
    say({ ...INTRO, anchor: null, kind: "intro" });
    // Once, on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <RachnaContext.Provider value={{ userId, tipsOn, current, asleep, pointing, pointers: pointers.map((pointer) => pointer.label), counts, mood: moodFor(counts), intro, say, nudge, milestone, startTour, tourNext, togglePointing, close, questEpoch, restartQuests }}>
      {children}
      {pointing ? <PointerLayer pointers={pointers} /> : null}
    </RachnaContext.Provider>
  );
}

/** Numbered rose arrows beside the things that need doing, in the page gutter, never on the text. */
function PointerLayer({ pointers }: { pointers: Pointer[] }) {
  const [spots, setSpots] = useState<{ x: number; y: number; inside: boolean }[]>([]);
  useEffect(() => {
    pointers.forEach(({ element }) => element.classList.add("rachna-mark"));
    function place() {
      setSpots(
        pointers.map(({ element }) => {
          const rect = element.getBoundingClientRect();
          // No gutter (phones): the badge sits in the top-right corner of the row, where nothing is written.
          const inside = rect.left < 44;
          return inside ? { x: rect.right - 36, y: rect.top + 8, inside } : { x: rect.left - 38, y: rect.top + rect.height / 2 - 14, inside };
        }),
      );
    }
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, { passive: true });
    return () => {
      pointers.forEach(({ element }) => element.classList.remove("rachna-mark"));
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place);
    };
  }, [pointers]);
  return (
    <>
      {spots.map((spot, index) => (
        <span key={index} aria-hidden className="rachna-arrow fixed z-40" style={{ left: spot.x, top: spot.y }}>
          {index + 1}
        </span>
      ))}
    </>
  );
}

const CONFETTI = ["#e8647f", "#6f9a5a", "#f29bb4", "#b98a63", "#e3b23c", "#b24a6b"];

/** Fired when every quest of the day is done: the whole screen gets confetti. */
const CELEBRATE_EVENT = "rachna:celebrate";
const SCREEN_CONFETTI_MS = 4_200;
const HEARTS_MS = 3_600;

/**
 * Full-screen moments, on top of everything and never in the way (no pointer events, hidden from screen
 * readers, off with reduced motion): confetti when the day's quests are all done, and hearts the first time
 * someone opens the portal each day. Mounted once, in the app frame.
 */
export function RachnaCelebrations() {
  const rachna = useRachna();
  const userId = rachna?.userId;
  const [show, setShow] = useState<"confetti" | "hearts" | null>(null);
  useEffect(() => {
    if (!userId) return;
    const key = storageKey(userId, "hearts");
    const today = dayKey();
    if (store.get(key) !== today) {
      store.set(key, today);
      setShow("hearts");
    }
    const celebrate = () => setShow("confetti");
    window.addEventListener(CELEBRATE_EVENT, celebrate);
    return () => window.removeEventListener(CELEBRATE_EVENT, celebrate);
  }, [userId]);
  useEffect(() => {
    if (!show) return;
    const timer = window.setTimeout(() => setShow(null), show === "confetti" ? SCREEN_CONFETTI_MS : HEARTS_MS);
    return () => window.clearTimeout(timer);
  }, [show]);
  if (show === "confetti") {
    return (
      <div aria-hidden className="celebrate-confetti pointer-events-none fixed inset-0 z-[60] overflow-hidden">
        {Array.from({ length: 60 }, (_, index) => (
          <span key={index} style={{ left: `${(index * 37) % 100}%`, background: CONFETTI[index % CONFETTI.length], animationDelay: `${(index * 71) % 900}ms`, animationDuration: `${2600 + ((index * 113) % 1300)}ms` }} />
        ))}
      </div>
    );
  }
  if (show === "hearts") {
    return (
      <div aria-hidden className="celebrate-hearts pointer-events-none fixed inset-0 z-[60] overflow-hidden">
        {Array.from({ length: 18 }, (_, index) => (
          <span key={index} style={{ left: `${4 + ((index * 53) % 92)}%`, color: CONFETTI[index % 3 === 0 ? 0 : index % 3 === 1 ? 2 : 5], fontSize: `${18 + ((index * 7) % 18)}px`, animationDelay: `${(index * 97) % 1100}ms` }}>
            ♥
          </span>
        ))}
      </div>
    );
  }
  return null;
}

/** Confetti over her whole slot: twenty pieces in fixed spots, so the burst looks the same every time. */
function Burst() {
  return (
    <span aria-hidden className="rachna-burst pointer-events-none absolute inset-0 overflow-hidden rounded-2xl">
      {Array.from({ length: 20 }, (_, index) => (
        <span key={index} style={{ left: `${2 + index * 5}%`, background: CONFETTI[index % CONFETTI.length], animationDelay: `${(index * 53) % 420}ms` }} />
      ))}
    </span>
  );
}

const BADGE = "absolute -top-1 -right-1 flex items-center justify-center rounded-full border font-bold shadow-sm";

/** Her portrait: head and shoulders of the illustration in a circle with a glowing rose ring. */
export function RachnaPortrait({ pose, size = 80, lively, className }: { pose: RachnaPose; size?: number; lively?: boolean; className?: string }) {
  const small = size < 60;
  return (
    <span aria-hidden className={cn("relative block shrink-0", lively && "rachna-float", className)} style={{ width: size, height: size }}>
      <span
        className={cn("rachna-ring block h-full w-full rounded-full bg-surface bg-no-repeat transition-transform", pose === "point" && "-scale-x-100", pose === "sleep" && "-rotate-6 opacity-80 saturate-[.7]", pose === "cheer" && "motion-safe:animate-bounce")}
        style={{ backgroundImage: `url(${withBase("/rachna/rachna.webp")})`, backgroundSize: "150% auto", backgroundPosition: "50% 0" }}
      />
      {pose === "think" ? <span className={cn(BADGE, small ? "size-4 text-[10px]" : "size-6 text-[13px]", "bg-surface text-foreground")}>?</span> : null}
      {pose === "worried" ? <span className={cn(BADGE, small ? "size-4 text-[10px]" : "size-6 text-[13px]", "border-[#f3d9a4] bg-warning-soft dark:border-[#5c4417] text-warning-text")}>!</span> : null}
      {pose === "happy" ? (
        <span className={cn(BADGE, small ? "size-4" : "size-6", "bg-surface")}>
          <Heart className={cn("fill-[#e8647f] text-[#e8647f]", small ? "size-2.5" : "size-3.5")} />
        </span>
      ) : null}
      {pose === "sleep" ? <span className="absolute -top-1 right-0 text-[13px] leading-none font-bold text-foreground">z z</span> : null}
    </span>
  );
}

/** The cloud she speaks in. The tail points up towards her portrait, or left when she is beside the words. */
export function Cloud({ tail = "up", onTap, children }: { tail?: "up" | "left"; onTap?: () => void; children: React.ReactNode }) {
  return (
    <div
      className={cn("rachna-cloud", tail === "up" ? "mt-4" : "ml-4", onTap && "cursor-pointer")}
      onClick={(event) => {
        // The buttons inside keep their own jobs; a tap on the words does the main one.
        if (onTap && !(event.target as HTMLElement).closest("button, a")) onTap();
      }}
    >
      <span className="puff" style={{ width: 34, height: 34, top: -12, left: 22 }} />
      <span className="puff" style={{ width: 26, height: 26, top: -9, right: 26 }} />
      <span className="puff" style={{ width: 28, height: 28, bottom: -9, right: 18 }} />
      <span className="puff" style={{ width: 22, height: 22, bottom: -7, left: 36 }} />
      {tail === "up" ? (
        <>
          <span className="puff" style={{ width: 11, height: 11, top: -19, left: 10 }} />
          <span className="puff" style={{ width: 7, height: 7, top: -29, left: 2 }} />
        </>
      ) : (
        <>
          <span className="puff" style={{ width: 11, height: 11, top: "45%", left: -13 }} />
          <span className="puff" style={{ width: 7, height: 7, top: "30%", left: -22 }} />
        </>
      )}
      <div className="body">{children}</div>
    </div>
  );
}

/**
 * A tap on the cloud does what its main button does: next tour step, her
 * suggested link, "show me" for a greeting, or just closes. While she is
 * pointing, a tap puts the arrows away.
 */
function useCloudTap(bubble: Bubble | null, pointing: boolean): () => void {
  const rachna = useRachna();
  const router = useRouter();
  return () => {
    if (!rachna) return;
    if (pointing) return rachna.togglePointing();
    if (!bubble) return;
    if (bubble.tour) return rachna.tourNext(1);
    if (bubble.action) {
      rachna.close();
      router.push(bubble.action.href);
      return;
    }
    if (bubble.anchor) return reveal(bubble.anchor);
    rachna.close();
  };
}

/** What she is saying right now: the words and the buttons, used by the sidebar slot and the phone strip alike. */
function Words({ bubble, compact, onClose }: { bubble: Bubble; compact?: boolean; onClose: () => void }) {
  const rachna = useRachna();
  const router = useRouter();
  const pathname = usePathname();
  const anchor = bubble.anchor;
  const showMe = anchor ? () => reveal(anchor) : null;
  // The buttons under her words: tour steps, her suggested link, the sign-in hello, or the greeting note.
  const buttons = (() => {
    if (bubble.tour)
      return (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-muted-foreground">
            {bubble.tour.step + 1} of {bubble.tour.total}
          </span>
          <span className="flex-1" />
          {bubble.tour.step > 0 ? (
            <Button size="xs" variant="ghost" onClick={() => rachna?.tourNext(-1)}>
              Back
            </Button>
          ) : (
            <Button size="xs" variant="ghost" onClick={onClose}>
              Skip
            </Button>
          )}
          <Button size="xs" variant="action" onClick={() => rachna?.tourNext(1)}>
            {bubble.tour.step + 1 === bubble.tour.total ? "Done" : "Next"}
          </Button>
        </div>
      );
    if (bubble.action)
      return (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <Button asChild size="xs" variant="action">
            <Link href={bubble.action.href} onClick={onClose}>
              {bubble.action.label}
            </Link>
          </Button>
          <Button size="xs" variant="ghost" onClick={onClose}>
            Not now
          </Button>
        </div>
      );
    if (bubble.kind === "intro")
      return (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <Button
            size="xs"
            variant="action"
            onClick={() => {
              onClose();
              if (pathname === "/today") rachna?.togglePointing();
              else router.push("/today");
            }}
          >
            Today&apos;s list
          </Button>
          <Button size="xs" variant="ghost" onClick={() => rachna?.startTour()}>
            Show me around
          </Button>
        </div>
      );
    if (bubble.kind === "greeting")
      return (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {showMe ? (
            <Button size="xs" variant="action" onClick={showMe}>
              Show me
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              onClose();
              router.refresh();
            }}
          >
            Got it
          </Button>
        </div>
      );
    return null;
  })();
  return (
    <>
      {bubble.title ? <p className="label mb-0.5">{bubble.title}</p> : null}
      <p className={cn("text-sm", compact && "text-[13px]")}>{bubble.greet ? <GreetingText greet={bubble.greet} /> : bubble.text}</p>
      {buttons}
    </>
  );
}

/**
 * A greeting's words with the word for the current part of the day, rebuilt once a
 * minute (and when the tab comes back into view) on the team's clock, like Home's
 * own "Good afternoon": a note shown in the morning reads "Afternoon" after noon.
 */
function GreetingText({ greet }: { greet: { name: string; rest: string } }) {
  const [hour, setHour] = useState(() => hourInZone(new Date()));
  useEffect(() => {
    const tick = () => setHour(hourInZone(new Date()));
    tick();
    const timer = window.setInterval(tick, 60_000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);
  return <>{greetingLine(greet, hour)}</>;
}

/** Her list of what needs doing now, numbered to match the arrows on the page. */
function PointingWords({ labels, onTour }: { labels: string[]; onTour?: () => void }) {
  const tour = onTour ? (
    <button type="button" onClick={onTour} className="link mt-2 block text-xs">
      Show me around this page
    </button>
  ) : null;
  if (labels.length === 0)
    return (
      <>
        <p className="text-sm">Nothing on this page needs you right now. Home has the day&apos;s list.</p>
        {tour}
      </>
    );
  return (
    <>
      <p className="text-sm font-semibold">What needs doing now:</p>
      <ol className="mt-1.5 grid gap-1">
        {labels.map((label, index) => (
          <li key={label} className="flex items-start gap-2 text-sm">
            <span className="rachna-arrow static shrink-0">{index + 1}</span>
            <span>{label}</span>
          </li>
        ))}
      </ol>
      {tour}
    </>
  );
}

/** The tooltip on her: a word about her mood, then what a click does. */
function tooltipFor(mood: Mood): string {
  if (mood === "worried") return "Something is three or more days late. Click me for what needs doing now";
  if (mood === "happy") return "All clear. Click me and I'll check again";
  return "Show me what needs doing now";
}

/**
 * Today's quests: the day's queues measured against where they stood at the
 * first visit, and messages against the daily target. Every quest done earns
 * one cheer with confetti, once a day. Used once, by her sidebar card.
 */
function useQuests() {
  const rachna = useRachna();
  const [start, setStart] = useState<QuestCounts | null>(null);
  const day = dayKey();
  const userId = rachna?.userId;
  const counts = rachna?.counts;
  const epoch = rachna?.questEpoch ?? 0;
  useEffect(() => {
    if (!userId || !counts) return;
    const key = storageKey(userId, `quests:${day}`);
    const stored = store.get(key);
    if (stored) {
      try {
        setStart(JSON.parse(stored) as QuestCounts);
        return;
      } catch {
        // Unreadable: today's counts become the start.
      }
    }
    const snapshot: QuestCounts = { replies: counts.replies, parcels: counts.parcels, approvals: counts.approvals, todaySent: counts.todaySent, dailyTarget: counts.dailyTarget, hot: counts.hot };
    store.set(key, JSON.stringify(snapshot));
    setStart(snapshot);
    // The snapshot is taken once per day (and again after a tidy-up), not on every count change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, day, epoch]);
  const quests = start && counts ? questsFor(counts, start) : [];
  const cleared = dayCleared(quests);
  const milestone = rachna?.milestone;
  useEffect(() => {
    if (!cleared || !milestone || !userId) return;
    milestone(`day:${day}`, MILESTONES.dayCleared());
    // The whole screen celebrates too, once a day, the first time the last quest is ticked.
    const key = storageKey(userId, `celebrated:${day}`);
    if (store.get(key) !== "1") {
      store.set(key, "1");
      window.dispatchEvent(new Event(CELEBRATE_EVENT));
    }
  }, [cleared, day, milestone, userId]);
  const done = quests.filter((quest) => quest.done >= quest.total).length;
  return { quests, done, cleared };
}

/** The quests under her name: one progress bar, then a line each with a tick. */
function QuestList({ quests }: { quests: ReturnType<typeof useQuests>["quests"] }) {
  if (quests.length === 0) return null;
  return (
    // grid-cols-1 keeps the column to the card's width; an auto column would grow to the longest quest.
    <div className="mt-3 grid grid-cols-1 gap-3">
      <Link href="/today#tasks-card" title="Open today's list" aria-label="Open today's list" className="block rounded-full outline-none focus-visible:ring-[3px] focus-visible:ring-ring/35">
        <span aria-hidden className="block h-2 overflow-hidden rounded-full bg-[#f6dbe4] dark:bg-[color:var(--rachna-line)]">
          <span className="rachna-quest-bar block h-full rounded-full bg-gradient-to-r from-[#c95f84] to-primary" style={{ width: `${Math.round(questProgress(quests) * 100)}%` }} />
        </span>
      </Link>
      <ul className="grid grid-cols-1 gap-2">
        {quests.map((quest) => {
          const finished = quest.done >= quest.total;
          return (
            <li key={quest.key}>
              <Link href={quest.href} className="flex items-center gap-2.5 rounded-lg text-[13px] font-semibold text-foreground outline-none hover:text-primary focus-visible:ring-[3px] focus-visible:ring-ring/35">
                <span aria-hidden className={cn("flex size-[18px] shrink-0 items-center justify-center rounded-full border-2", finished ? "border-primary bg-primary text-on-primary" : "border-[#e3c2cd] bg-surface dark:border-[color:var(--rachna-edge)]")}>
                  {finished ? <Check className="size-2.5" strokeWidth={3.5} /> : null}
                </span>
                <span className={cn("min-w-0 flex-1 leading-snug", finished && "text-muted-foreground line-through")}>{quest.label}</span>
                <span className="shrink-0 text-xs font-bold text-muted-foreground tabular-nums">
                  {quest.done}/{quest.total}
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Her face in the slot: napping when quiet, pointing, her mood when silent (or once the confetti has gone), else the bubble's pose. */
function slotPose(rachna: Api, bubble: Bubble | null, quiet: boolean, cheering: boolean): RachnaPose {
  if (rachna.asleep && quiet) return "sleep";
  if (rachna.pointing) return "point";
  if (!bubble) return rachna.mood;
  if (bubble.pose === "cheer" && !cheering) return rachna.mood;
  return bubble.pose;
}

/**
 * Her slot at the foot of the sidebar. She is always there: idle with a hint,
 * talking in a cloud, pointing, or napping. Icon rail: the portrait with a dot
 * when she has something to say; the words then show in a small card.
 */
export function RachnaSlot() {
  const rachna = useRachna();
  const ui = useSidebar();
  const [railOpen, setRailOpen] = useState(false);
  const bubble = rachna?.current ?? null;
  const [cheering, setCheering] = useState(false);
  useEffect(() => {
    if (bubble?.pose !== "cheer") return;
    setCheering(true);
    const timer = window.setTimeout(() => setCheering(false), CONFETTI_MS);
    return () => window.clearTimeout(timer);
  }, [bubble]);
  // In the icon rail her words open in a small card the moment she has some; Close hides it.
  const pointingNow = rachna?.pointing ?? false;
  useEffect(() => setRailOpen(Boolean(bubble) || pointingNow), [bubble, pointingNow]);
  const tap = useCloudTap(bubble, pointingNow);
  const { quests, done: questsDone, cleared } = useQuests();
  if (!rachna) return null;
  const quiet = !bubble && !rachna.pointing;
  if (!rachna.tipsOn && quiet) return null;

  const pose = slotPose(rachna, bubble, quiet, cheering);

  return (
    <>
      {/* The full column */}
      <div className={cn("rachna-home relative mb-3", ui.wideOnly)} data-rachna role="status" aria-live="polite">
        <div className="flex items-center gap-2">
          <button type="button" onClick={rachna.togglePointing} aria-pressed={rachna.pointing} title={tooltipFor(rachna.mood)} className="flex min-w-0 flex-1 items-center gap-3 rounded-xl text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/35">
            <RachnaPortrait pose={pose} size={48} lively={!quiet} />
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1 text-[15px] leading-tight font-extrabold text-primary">
                Rachna
                <Sparkles className="size-3.5 text-[#e3b23c]" strokeWidth={2} />
              </span>
              {quiet && quests.length > 0 ? (
                <span className="block truncate text-[12.5px] font-semibold text-muted-foreground">{cleared ? "Day cleared!" : `${questsDone} of ${quests.length} quests done`}</span>
              ) : null}
            </span>
          </button>
          {!quiet ? (
            <button type="button" aria-label="Close" onClick={rachna.close} className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-surface hover:text-foreground">
              <X className="size-4" />
            </button>
          ) : null}
        </div>
        {bubble ? (
          <Cloud tail="up" onTap={tap}>
            <Words bubble={bubble} onClose={rachna.close} />
          </Cloud>
        ) : rachna.pointing ? (
          <Cloud tail="up" onTap={tap}>
            <PointingWords labels={rachna.pointers} />
          </Cloud>
        ) : (
          <QuestList quests={quests} />
        )}
        {cheering ? <Burst /> : null}
      </div>
      {/* The icon rail */}
      <button type="button" onClick={() => (!quiet ? setRailOpen((value) => !value) : rachna.togglePointing())} aria-label={!quiet ? "Rachna has something to say" : "Rachna: show me what needs doing now"} className={cn("relative mb-3 flex w-full justify-center rounded-md py-1 outline-none hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-ring", ui.railOnly)}>
        <RachnaPortrait pose={pose} size={40} />
        {!quiet ? <span aria-hidden className="absolute top-1 right-2 size-2.5 rounded-full border-2 border-surface bg-primary" /> : null}
      </button>
      {railOpen && !quiet ? (
        <div className={ui.railOnly}>
          <Strip bubble={bubble} pointing={rachna.pointing} labels={rachna.pointers} pose={pose} onClose={rachna.close} />
        </div>
      ) : null}
    </>
  );
}

/** The phone strip at the top of the page (also the small card when the rail portrait is tapped). */
function Strip({ bubble, pointing, labels, pose, onClose, onTour, inline }: { bubble: Bubble | null; pointing: boolean; labels: string[]; pose: RachnaPose; onClose: () => void; onTour?: () => void; inline?: boolean }) {
  const rachna = useRachna();
  const tap = useCloudTap(bubble, pointing);
  return (
    <div
      className={cn(
        "rachna-in rachna-home relative flex items-start gap-2",
        // On a phone she is part of the page, at the top, so she can never sit on the text. With the sidebar
        // collapsed she is a small card beside the rail, bottom-left, where her portrait is.
        inline ? "mb-4 md:hidden" : "fixed bottom-4 left-[4.5rem] z-40 w-[360px] max-w-[calc(100vw-5.5rem)] shadow-lg",
      )}
      data-rachna
      role="status"
      aria-live="polite"
    >
      <button type="button" onClick={rachna?.togglePointing} aria-pressed={pointing} title="Show me what needs doing now" className="rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <RachnaPortrait pose={pose} size={52} lively />
      </button>
      <div className="min-w-0 flex-1">
        <Cloud tail="left" onTap={tap}>
          {bubble ? <Words bubble={bubble} compact onClose={onClose} /> : pointing ? <PointingWords labels={labels} onTour={onTour} /> : null}
        </Cloud>
      </div>
      <button type="button" aria-label="Close" onClick={onClose} className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-surface hover:text-foreground">
        <X className="size-4" />
      </button>
      {pose === "cheer" ? <Burst /> : null}
    </div>
  );
}

/** On a phone there is no sidebar: her words sit in a strip at the top of the page, in the flow, never over anything. */
export function RachnaStrip() {
  const rachna = useRachna();
  const bubble = rachna?.current ?? null;
  if (!rachna || (!bubble && !rachna.pointing)) return null;
  return <Strip bubble={bubble} pointing={rachna.pointing} labels={rachna.pointers} pose={rachna.pointing ? "point" : (bubble?.pose ?? "idle")} onClose={rachna.close} onTour={rachna.startTour} inline />;
}

/**
 * Home: the first visit in each part of the day (morning, afternoon, evening)
 * gets her greeting note built from the real counts, and the weekly target
 * earns a cheer once per week.
 */
export function RachnaGreeting({ name, replies, parcels, total, weekSent, weekTarget, weekKey }: { name: string; replies: number; parcels: number; total: number; weekSent: number; weekTarget: number; weekKey: string }) {
  const rachna = useRachna();
  useEffect(() => {
    if (!rachna || !rachna.tipsOn) return;
    const key = storageKey(rachna.userId, "greeted");
    const now = new Date();
    const hour = hourInZone(now);
    const period = greetingPeriod(now, hour);
    // After the sign-in hello this part of the day's greeting would be one note too many: the quests card has the counts.
    if (rachna.intro) store.set(key, period);
    else if (greetingDue(store.get(key), period)) {
      store.set(key, period);
      const speech = greetingFor(name, { replies, parcels, total }, hour);
      rachna.say({ ...speech, anchor: total > 0 ? "task-first" : null, kind: "greeting" });
    }
    if (weekTarget > 0 && weekSent >= weekTarget) rachna.milestone(`week:${weekKey}`, MILESTONES.weeklyTarget(weekTarget));
    // Once per page load is the point.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return null;
}

/**
 * Her cameo in the top bar, in place of a "?" button. On a wide screen it
 * starts the three-step tour of the page; on a phone, where her sidebar slot
 * does not exist, it opens what needs doing now (the strip offers the tour).
 */
export function RachnaCameo() {
  const rachna = useRachna();
  if (!rachna) return null;
  const wide = () => window.matchMedia("(min-width: 768px)").matches;
  return (
    <button
      type="button"
      onClick={() => (wide() ? rachna.startTour() : rachna.togglePointing())}
      title="Rachna: show me around this page"
      aria-label="Rachna: show me around this page"
      className="group relative flex size-[42px] shrink-0 items-center justify-center rounded-xl border bg-surface outline-none transition-colors hover:bg-primary-faint focus-visible:ring-[3px] focus-visible:ring-ring/35"
    >
      <RachnaPortrait pose={rachna.mood} size={30} className="transition-transform group-hover:scale-110" />
      <span aria-hidden className="absolute -right-1 -bottom-1 flex size-4 items-center justify-center rounded-full border-2 border-surface bg-primary text-on-primary">
        <Sparkles className="size-2.5" strokeWidth={2.5} />
      </span>
    </button>
  );
}

/** Settings: the per-person switch, beside her portrait. */
export function RachnaTipsToggle({ on }: { on: boolean }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [checked, setChecked] = useState(on);
  return (
    <div className="flex flex-wrap items-center gap-5">
      <RachnaPortrait pose="idle" size={96} />
      <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-3">
        <button
          type="button"
          role="switch"
          aria-checked={checked}
          disabled={pending}
          onClick={() => {
            const next = !checked;
            setChecked(next);
            startTransition(async () => {
              await setRachnaTips(next);
              router.refresh();
            });
          }}
          className={cn("relative mt-0.5 h-6 w-11 shrink-0 rounded-full transition-colors", checked ? "bg-primary" : "bg-border-strong")}
        >
          <span className={cn("absolute top-0.5 size-5 rounded-full bg-surface shadow transition-all", checked ? "left-[22px]" : "left-0.5")} />
        </button>
        <span>
          <span className="block font-bold">Show Rachna tips</span>
          <span className="mt-0.5 block text-[13px] font-medium text-muted-foreground">Greeting note, nudges and milestones. Off keeps only her tour and pointers. Just for you.</span>
        </span>
      </label>
    </div>
  );
}
