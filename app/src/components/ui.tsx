import Link from "next/link";
import type { ReactNode } from "react";

export function Card({
  title,
  subtitle,
  action,
  children,
  className = "",
  padded = true,
}: {
  title?: string;
  subtitle?: string;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  padded?: boolean;
}) {
  return (
    <section className={`card ${padded ? "p-5 sm:p-6" : ""} ${className}`}>
      {(title || action) && (
        <header className={`flex items-start justify-between gap-4 ${padded ? "mb-5" : "px-5 sm:px-6 pt-5 pb-4 border-b border-line"}`}>
          <div className="min-w-0">
            {title && <h2 className="text-[15px] font-semibold tracking-tight">{title}</h2>}
            {subtitle && <p className="text-[13px] text-ink-2 mt-0.5">{subtitle}</p>}
          </div>
          {action && <div className="shrink-0">{action}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

/**
 * Document masthead: every page opens with one. Serif title, optional statement
 * figures below, closed by the masthead rule — the strongest line on the page.
 */
export function PageHeader({
  eyebrow,
  title,
  subtitle,
  action,
  figures,
}: {
  eyebrow?: string;
  title: string;
  subtitle?: ReactNode;
  action?: ReactNode;
  figures?: ReactNode;
}) {
  return (
    <header className="mb-9">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          {eyebrow && <div className="label mb-3">{eyebrow}</div>}
          <h1 className="font-display text-[32px] sm:text-[36px] leading-[1.05] font-semibold tracking-[-0.015em]">{title}</h1>
          {subtitle && <div className="text-[13.5px] text-ink-2 mt-2.5">{subtitle}</div>}
        </div>
        {action && <div className="flex flex-wrap items-center gap-2">{action}</div>}
      </div>
      {figures && <div className="mt-8">{figures}</div>}
      <div className="border-b border-line-strong mt-7" aria-hidden />
    </header>
  );
}

/**
 * A statement figure: mono label over a serif lining-figure number. Never a card —
 * figures sit in a FigureRow separated by hairlines, like a bank statement header.
 */
export function Figure({
  label,
  value,
  hero = false,
  badge,
  delta,
  sub,
}: {
  label: string;
  /** Formatted string, or a node such as <CountUp/> for animated numerals. */
  value: ReactNode;
  hero?: boolean;
  badge?: ReactNode;
  delta?: { value: number | null; text: string };
  sub?: ReactNode;
}) {
  return (
    <div className="min-w-0">
      <div className="flex items-center gap-2">
        <span className="label">{label}</span>
        {badge}
      </div>
      <div className={`${hero ? "text-[32px] sm:text-[36px]" : "text-[23px] sm:text-[25px]"} font-display num-display font-semibold leading-none tracking-[-0.01em] mt-2.5 truncate`}>
        {value}
      </div>
      {(delta || sub) && (
        <div className="mt-2 flex items-center gap-2 flex-wrap text-[12.5px] leading-snug">
          {delta && <Delta value={delta.value} text={delta.text} className="font-medium tnum" />}
          {sub && <span className="text-muted min-w-0">{sub}</span>}
        </div>
      )}
    </div>
  );
}

/** Lays Figures (or figure-shaped buttons) in a hairline-divided row; wraps on phones. */
export function FigureRow({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={`flex flex-wrap gap-y-7 [&>*]:min-w-0 [&>*]:border-l [&>*]:border-line [&>*]:pl-6 [&>*]:pr-7 sm:[&>*]:pr-10 [&>*:first-child]:border-l-0 [&>*:first-child]:pl-0 max-sm:[&>*]:border-l-0 max-sm:[&>*]:pl-0 max-sm:[&>*]:basis-full ${className}`}
    >
      {children}
    </div>
  );
}

/** A report chapter: mono eyebrow, serif title, meta/action right, then a rule. */
export function Section({
  label,
  title,
  meta,
  action,
  className = "",
  children,
}: {
  label?: string;
  title: string;
  meta?: ReactNode;
  action?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={`mt-12 first:mt-0 min-w-0 ${className}`}>
      <header className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          {label && <div className="label mb-2">{label}</div>}
          <h2 className="font-display text-[20px] leading-tight font-semibold tracking-[-0.01em]">{title}</h2>
        </div>
        {(meta || action) && <div className="flex items-center gap-3 text-[12.5px] text-ink-2 shrink-0 pb-0.5">{meta}{action}</div>}
      </header>
      <div className="border-b border-line mt-3" aria-hidden />
      <div className="mt-5 min-w-0">{children}</div>
    </section>
  );
}

const btnBase =
  "inline-flex items-center justify-center gap-2 rounded-[10px] text-[13.5px] font-medium px-3.5 h-9 whitespace-nowrap transition-all disabled:opacity-50 disabled:pointer-events-none active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-page";
const btnStyles = {
  primary: "bg-ink text-page hover:opacity-90",
  accent: "bg-accent text-on-accent hover:brightness-110",
  secondary: "bg-surface border border-line-strong text-ink hover:bg-surface-2",
  danger: "bg-surface border border-line-strong text-bad hover:bg-bad-bg",
  ghost: "text-ink-2 hover:text-ink hover:bg-surface-3",
} as const;

export function Button({
  variant = "primary",
  className = "",
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: keyof typeof btnStyles }) {
  return <button className={`${btnBase} ${btnStyles[variant]} ${className}`} {...props} />;
}

export function LinkButton({
  href,
  variant = "primary",
  className = "",
  children,
}: {
  href: string;
  variant?: keyof typeof btnStyles;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Link href={href} className={`${btnBase} ${btnStyles[variant]} ${className}`}>
      {children}
    </Link>
  );
}

export function Field({
  label,
  hint,
  children,
  className = "",
}: {
  label: string;
  hint?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label className={`flex flex-col gap-1.5 text-[13px] ${className}`}>
      <span className="font-medium text-ink">{label}</span>
      {children}
      {hint && <span className="text-[12px] text-muted leading-snug">{hint}</span>}
    </label>
  );
}

export function FormSection({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <div className="grid gap-4 lg:grid-cols-[220px_1fr] py-6 border-b border-line last:border-0">
      <div>
        <h3 className="text-[14px] font-semibold">{title}</h3>
        {description && <p className="text-[12.5px] text-ink-2 mt-1 leading-relaxed">{description}</p>}
      </div>
      <div className="space-y-4 max-w-xl">{children}</div>
    </div>
  );
}

export function Empty({ icon, title, body, action }: { icon?: ReactNode; title: string; body: string; action?: ReactNode }) {
  return (
    <div className="card text-center py-16 px-6">
      {icon && <div className="mx-auto w-12 h-12 rounded-full bg-accent-bg text-accent flex items-center justify-center mb-4">{icon}</div>}
      <p className="font-display text-[19px] font-semibold tracking-[-0.01em]">{title}</p>
      <p className="text-[13.5px] text-ink-2 mt-1.5 max-w-md mx-auto leading-relaxed">{body}</p>
      {action && <div className="mt-5 flex justify-center">{action}</div>}
    </div>
  );
}

/** Signed value colored by polarity, with a glyph so color is never the only cue. */
export function Delta({ value, text, className = "" }: { value: number | null; text: string; className?: string }) {
  if (value === null) return <span className={`text-muted ${className}`}>—</span>;
  // FMT-02: a value that displays as zero ("₹0", "0.0%") is neutral, whatever its tiny sign.
  const sign = /[1-9]/.test(text) ? Math.sign(value) : 0;
  const tone = sign > 0 ? "text-good" : sign < 0 ? "text-bad" : "text-ink-2";
  const glyph = sign > 0 ? "▲" : sign < 0 ? "▼" : "";
  return (
    <span className={`${tone} ${className}`}>
      {glyph && <span className="text-[0.65em] mr-0.5 align-[2px]">{glyph}</span>}
      {text}
    </span>
  );
}

/** Pill-style delta for KPI tiles. */
export function DeltaChip({ value, text }: { value: number | null; text: string }) {
  if (value === null) return <span className="text-[12.5px] text-muted">{text}</span>;
  const sign = /[1-9]/.test(text) ? Math.sign(value) : 0; // FMT-02
  const cls = sign > 0 ? "bg-good-bg text-good" : sign < 0 ? "bg-bad-bg text-bad" : "bg-surface-3 text-ink-2";
  const glyph = sign > 0 ? "▲" : sign < 0 ? "▼" : "•";
  return (
    <span className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] font-medium tnum ${cls}`}>
      <span className="text-[9px]">{glyph}</span>
      {text}
    </span>
  );
}

export function Badge({ tone = "neutral", children }: { tone?: "neutral" | "good" | "bad" | "warn" | "accent"; children: ReactNode }) {
  const cls = {
    neutral: "bg-surface-3 text-ink-2",
    good: "bg-good-bg text-good",
    bad: "bg-bad-bg text-bad",
    warn: "bg-warn-bg text-warn",
    accent: "bg-accent-bg text-accent",
  }[tone];
  return <span className={`inline-flex items-center rounded-md px-1.5 py-[3px] font-mono text-[10px] font-medium tracking-[0.1em] uppercase ${cls}`}>{children}</span>;
}

export function ClassDot({ assetClass, size = 8 }: { assetClass: string; size?: number }) {
  return (
    <span
      aria-hidden
      className="inline-block rounded-full shrink-0"
      style={{ width: size, height: size, background: `var(--c-${assetClass})` }}
    />
  );
}

/** Table header cell in the micro-label style. */
export function Th({ children, align = "left", className = "" }: { children?: ReactNode; align?: "left" | "right"; className?: string }) {
  return <th className={`label py-2.5 px-3 first:pl-5 last:pr-5 sm:first:pl-6 sm:last:pr-6 ${align === "right" ? "text-right" : "text-left"} ${className}`}>{children}</th>;
}

export function Td({ children, align = "left", className = "" }: { children?: ReactNode; align?: "left" | "right"; className?: string }) {
  return <td className={`py-3 px-3 first:pl-5 last:pr-5 sm:first:pl-6 sm:last:pr-6 align-middle ${align === "right" ? "text-right" : "text-left"} ${className}`}>{children}</td>;
}

/** Tiny area sparkline, server-rendered SVG. */
export function Sparkline({ values, height = 36, id = "spark" }: { values: number[]; height?: number; id?: string }) {
  const w = 160;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 1;
  const pts = values.map((v, i) => [(i / (values.length - 1)) * w, height - 2 - ((v - min) / range) * (height - 6)] as const);
  const line = pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const area = `0,${height} ${line} ${w},${height}`;
  const up = values[values.length - 1] >= values[0];
  const color = up ? "var(--good)" : "var(--bad)";
  return (
    <svg viewBox={`0 0 ${w} ${height}`} width="100%" height={height} preserveAspectRatio="none" aria-hidden>
      <defs>
        {/* UI-14: a unique gradient id per sparkline, so two never share a colour */}
        <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" stopColor={color} stopOpacity="0.22" />
          <stop offset="1" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <polygon points={area} fill={`url(#${id})`} />
      <polyline points={line} fill="none" stroke={color} strokeWidth="1.75" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
      <circle cx={pts[pts.length - 1][0]} cy={pts[pts.length - 1][1]} r="2.5" fill={color} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
