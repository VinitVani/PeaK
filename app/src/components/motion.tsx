"use client";

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { inr, inrCompact, inrDelta, pct, pctDelta } from "@/lib/format";

/**
 * Motion primitives. Three rules: animate once on entrance, keep hover motion
 * transform-only, and honor prefers-reduced-motion (every helper here checks it).
 */

const reduced = () => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const FORMATS = {
  inr,
  inrCompact,
  inrDelta,
  pct,
  pctDelta,
  int: (n: number) => Math.round(n).toLocaleString("en-IN"),
} as const;

/**
 * Animated numeral: server-renders the final value (no layout shift, no hydration
 * mismatch), then counts up from zero with an ease-out-expo curve on mount.
 * `format` names a formatter from lib/format so server components can use this
 * without passing functions across the boundary.
 */
export function CountUp({
  value,
  format = "inr",
  duration = 1100,
  className = "",
}: {
  value: number;
  format?: keyof typeof FORMATS;
  duration?: number;
  className?: string;
}) {
  const fmt = FORMATS[format];
  const [text, setText] = useState(() => fmt(value));
  const done = useRef(false);

  useEffect(() => {
    if (done.current) return; // animate only on first mount, not on re-renders
    done.current = true;
    // Initial state already holds the final formatted value (for SSR parity), so the
    // reduced-motion path needs no state change at all.
    if (reduced() || value === 0) return;
    let raf = 0;
    const t0 = performance.now();
    const tick = (now: number) => {
      const t = Math.min(1, (now - t0) / duration);
      const eased = t === 1 ? 1 : 1 - Math.pow(2, -10 * t); // easeOutExpo
      setText(fmt(value * eased));
      if (t < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <span className={`tabular-nums ${className}`} aria-hidden={false}>
      {text}
    </span>
  );
}

/**
 * Entrance reveal: children rise in when they first enter the viewport.
 * Stagger siblings with `delay` (ms). Falls back to visible when scripting fails
 * (the CSS handles it) or when reduced motion is set.
 */
export function Reveal({
  children,
  delay = 0,
  className = "",
  as: Tag = "div",
}: {
  children: ReactNode;
  delay?: number;
  className?: string;
  as?: "div" | "section" | "li" | "span";
}) {
  const ref = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (reduced()) {
      el.classList.add("is-in");
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries)
          if (e.isIntersecting) {
            el.classList.add("is-in");
            io.disconnect();
          }
      },
      { rootMargin: "0px 0px -8% 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);
  return (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    <Tag ref={ref as any} className={`reveal ${className}`} style={{ "--reveal-delay": `${delay}ms` } as CSSProperties}>
      {children}
    </Tag>
  );
}

/**
 * Pointer-tracked 3D tilt for the few surfaces that earn dimension (the terrain,
 * the auth seal). Perspective + rotate only; snaps back on leave; inert for
 * touch-only pointers and reduced motion.
 */
export function Tilt({ children, max = 7, className = "" }: { children: ReactNode; max?: number; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);

  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = ref.current;
    if (!el || e.pointerType !== "mouse" || reduced()) return;
    const r = el.getBoundingClientRect();
    const px = (e.clientX - r.left) / r.width - 0.5;
    const py = (e.clientY - r.top) / r.height - 0.5;
    el.style.transform = `perspective(900px) rotateX(${(-py * max).toFixed(2)}deg) rotateY(${(px * max).toFixed(2)}deg)`;
  };
  const onLeave = () => {
    const el = ref.current;
    if (el) el.style.transform = "perspective(900px) rotateX(0deg) rotateY(0deg)";
  };

  return (
    <div
      ref={ref}
      onPointerMove={onMove}
      onPointerLeave={onLeave}
      className={className}
      style={{ transition: "transform 0.35s cubic-bezier(0.22, 1, 0.36, 1)", transformStyle: "preserve-3d", willChange: "transform" }}
    >
      {children}
    </div>
  );
}
