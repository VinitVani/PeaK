const inrFull = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  maximumFractionDigits: 0,
});

const inrDecimal = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Full Indian-grouped rupees: ₹12,34,567 */
export function inr(n: number): string {
  return inrFull.format(Object.is(Math.round(n), -0) ? 0 : n);
}

/** Two-decimal rupees for prices/NAV: ₹1,234.56 */
export function inrPrecise(n: number): string {
  return inrDecimal.format(n);
}

/** Strip trailing zeros after a decimal point only ("1.50" → "1.5", "100" stays "100"). */
function trim(s: string): string {
  return s.includes(".") ? s.replace(/\.?0+$/, "") : s;
}

/**
 * Compact lakh/crore: ₹12.4L, ₹1.25Cr, ₹45.2K, ₹850.
 * FMT-01: the unit is chosen after rounding, so ₹99,999.99 is "₹1L", not "₹100K".
 */
export function inrCompact(n: number, digits = 2): string {
  const a = Math.abs(n);
  let body: string;
  if (a >= 1e7 || Number((a / 1e5).toFixed(digits)) >= 100) body = `${trim((a / 1e7).toFixed(digits))}Cr`;
  else if (a >= 1e5 || Number((a / 1e3).toFixed(1)) >= 100) body = `${trim((a / 1e5).toFixed(digits))}L`;
  else if (a >= 1e3 || Math.round(a) >= 1000) body = `${trim((a / 1e3).toFixed(1))}K`;
  else body = String(Math.round(a));
  const isZero = !/[1-9]/.test(body);
  return `${n < 0 && !isZero ? "−" : ""}₹${body}`;
}

/** Signed compact with explicit +/−: +₹1.2L. FMT-02: values that round to zero print "₹0". */
export function inrDelta(n: number): string {
  const body = inrCompact(Math.abs(n));
  if (!Number.isFinite(n) || !/[1-9]/.test(body)) return "₹0";
  return (n > 0 ? "+" : "−") + body;
}

export function pct(n: number, digits = 1): string {
  if (!Number.isFinite(n)) return "—";
  const s = n.toFixed(digits);
  return `${Number(s) === 0 ? (0).toFixed(digits) : s}%`;
}

/** Signed percent. FMT-02: values that round to zero print "0.0%" with no sign. */
export function pctDelta(n: number, digits = 1): string {
  if (!Number.isFinite(n)) return "—";
  const s = Math.abs(n).toFixed(digits);
  if (Number(s) === 0) return `${(0).toFixed(digits)}%`;
  return (n > 0 ? "+" : "−") + `${s}%`;
}

/** 1 → "1st", 2 → "2nd", 11 → "11th", 22 → "22nd" (FMT-03). */
export function ordinal(n: number): string {
  const v = n % 100;
  const suffix = v >= 11 && v <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th";
  return `${n}${suffix}`;
}

/** Today's date in India as "YYYY-MM-DD" — the app's calendar everywhere (CALC-12). */
export function todayIst(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

/** Current month in India as "YYYY-MM" (CALC-12: not the server's local zone). */
export function currentMonth(): string {
  return todayIst().slice(0, 7);
}

/** "2026-09-15" + 3 → "2026-09-18" (calendar arithmetic on ISO dates, zone-free). */
export function addDaysIso(iso: string, days: number): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}

/** "2026-09" -> "Sep 2026" */
export function monthLabel(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return `${MONTHS[m - 1]} ${y}`;
}

/** "2026-09" -> "Sep '26" */
export function monthShort(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return `${MONTHS[m - 1]} '${String(y).slice(2)}`;
}

/** "2026-09" -> Date at end of that month (used for XIRR cash-flow dates). */
export function monthEndDate(month: string): Date {
  const [y, m] = month.split("-").map(Number);
  return new Date(y, m, 0);
}

/** ISO timestamp -> "14 Sep, 2:35 pm" in IST (FMT-07: same "Sep" style as everywhere else). */
export function timeLabel(iso: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    day: "numeric",
    month: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).formatToParts(new Date(iso));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("day")} ${MONTHS[Number(get("month")) - 1]}, ${get("hour")}:${get("minute")} ${get("dayPeriod").toLowerCase()}`;
}

/** "2026-09-11" -> "11 Sep" (year added when it isn't the current IST year). */
export function dateShort(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return `${d} ${MONTHS[m - 1]}${y !== Number(todayIst().slice(0, 4)) ? ` ${y}` : ""}`;
}

export function isValidMonth(s: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
}
