import type { AssetClass } from "@/lib/types";
import { Tilt } from "@/components/motion";

/**
 * The Peak Terrain: the portfolio drawn as a mountain range. Each asset class is one
 * ridgeline (its monthly value is the ridge's height), stacked in isometric depth,
 * larger classes at the back like a far range. The all-time summit gets a brass
 * beacon. Hand-projected SVG — server-rendered, ~2KB, no 3D library — wrapped in a
 * pointer tilt so it reads as an object, not a chart.
 *
 * It is a signature piece, not the data's only home: the stacked net-worth chart
 * carries the same numbers with a table twin, so this is role="img" with a summary.
 */

type MonthSlice = { month: string; byClass: Partial<Record<AssetClass, number>> };

const W = 720;
const H = 330;
const PAD_L = 60;
const PAD_R = 120;
const FLOOR_Y = 268;
const RIDGE_H = 150; // tallest peak height
const STEP_X = 22; // per-layer isometric shift
const STEP_Y = 26;

/** Catmull-Rom → cubic bezier, so ridges roll instead of zig-zag. */
function smoothPath(pts: [number, number][]): string {
  if (pts.length < 2) return "";
  let d = `M${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] ?? pts[i];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2] ?? p2;
    const c1x = p1[0] + (p2[0] - p0[0]) / 6;
    const c1y = p1[1] + (p2[1] - p0[1]) / 6;
    const c2x = p2[0] - (p3[0] - p1[0]) / 6;
    const c2y = p2[1] - (p3[1] - p1[1]) / 6;
    d += ` C${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${p2[0].toFixed(1)} ${p2[1].toFixed(1)}`;
  }
  return d;
}

export function PeakTerrain({
  series,
  summitLabel,
  monthLabels,
  ariaLabel,
  classLabels,
}: {
  series: MonthSlice[];
  /** e.g. "ATH ₹61.1L" — rendered at the tallest peak. */
  summitLabel: string;
  /** [first, last] month labels for the floor, e.g. ["Jan '26", "Aug '26"]. */
  monthLabels: [string, string];
  ariaLabel: string;
  classLabels: Partial<Record<AssetClass, string>>;
}) {
  if (series.length < 2) return null;

  // Classes that ever held value; largest (by latest value) at the BACK of the range.
  const classes = (Object.keys(classLabels) as AssetClass[])
    .filter((c) => series.some((s) => (s.byClass[c] ?? 0) > 0))
    .sort((a, b) => (series.at(-1)!.byClass[b] ?? 0) - (series.at(-1)!.byClass[a] ?? 0));
  if (classes.length === 0) return null;

  const maxVal = Math.max(...series.flatMap((s) => classes.map((c) => s.byClass[c] ?? 0)), 1);
  const plotW = W - PAD_L - PAD_R - STEP_X * (classes.length - 1);
  const n = series.length;

  // Layer i = depth index (0 = back). Front layer has no offset.
  const layer = (i: number) => {
    const depth = classes.length - 1 - i; // back layers shift right & up
    const ox = PAD_L + depth * STEP_X;
    const oy = FLOOR_Y - depth * STEP_Y;
    const c = classes[i];
    const pts: [number, number][] = series.map((s, k) => [ox + (k / (n - 1)) * plotW, oy - ((s.byClass[c] ?? 0) / maxVal) * RIDGE_H]);
    return { c, ox, oy, pts, depth };
  };
  const layers = classes.map((_, i) => layer(i));

  // The summit: highest point across every ridge.
  let summit = { x: 0, y: FLOOR_Y, floorY: FLOOR_Y };
  for (const l of layers)
    for (const [x, y] of l.pts) if (y < summit.y) summit = { x, y, floorY: l.oy };

  // Isometric floor grid.
  const floorLines: string[] = [];
  for (let g = 0; g <= 4; g++) {
    const t = g / 4;
    const x0 = PAD_L + t * plotW;
    const back = classes.length - 1;
    floorLines.push(`M${x0} ${FLOOR_Y} L${x0 + back * STEP_X} ${FLOOR_Y - back * STEP_Y}`);
  }
  for (let d = 0; d < classes.length; d++) {
    floorLines.push(`M${PAD_L + d * STEP_X} ${FLOOR_Y - d * STEP_Y} L${PAD_L + d * STEP_X + plotW} ${FLOOR_Y - d * STEP_Y}`);
  }

  return (
    <Tilt max={6} className="min-w-0">
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto select-none" role="img" aria-label={ariaLabel}>
        <defs>
          {/* Ridge fills fade to nothing at the floor, so layers read as air, not slabs. */}
          {classes.map((c) => (
            <linearGradient key={c} id={`ridge-${c}`} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0" stopColor={`var(--c-${c})`} stopOpacity="0.3" />
              <stop offset="1" stopColor={`var(--c-${c})`} stopOpacity="0" />
            </linearGradient>
          ))}
        </defs>
        {/* floor */}
        <g stroke="var(--axis)" strokeWidth="0.75" opacity="0.55" fill="none">
          {floorLines.map((d, i) => (
            <path key={i} d={d} />
          ))}
        </g>

        {/* ridges, back to front */}
        {layers.map(({ c, ox, oy, pts, depth }, i) => {
          // Depth fog: front ridge (depth 0) fully present, back ridges recede.
          const fog = classes.length === 1 ? 1 : 1 - depth / (classes.length - 1);
          const top = smoothPath(pts);
          const area = `${top} L${(ox + plotW).toFixed(1)} ${oy} L${ox.toFixed(1)} ${oy} Z`;
          return (
            <g key={c}>
              <path d={area} fill={`url(#ridge-${c})`} fillOpacity={0.5 + 0.5 * fog} className="fade-in-late" />
              <path
                d={top}
                fill="none"
                stroke={`var(--c-${c})`}
                strokeWidth={1.6}
                strokeOpacity={0.45 + 0.55 * fog}
                strokeLinejoin="round"
                pathLength={1}
                className="draw-line"
                style={{ "--draw-len": "1", animationDelay: `${120 + i * 140}ms` } as React.CSSProperties}
              >
                <title>{classLabels[c]}</title>
              </path>
            </g>
          );
        })}

        {/* the summit beacon */}
        <g className="fade-in-late">
          <line x1={summit.x} y1={summit.y - 4} x2={summit.x} y2={summit.floorY} stroke="var(--axis)" strokeWidth="0.75" strokeDasharray="2 3" />
          <circle cx={summit.x} cy={summit.y} r={7} fill="var(--accent)" opacity="0.18" />
          <circle cx={summit.x} cy={summit.y} r={3} fill="var(--accent)" />
          <text
            x={Math.min(summit.x + 10, W - 6)}
            y={summit.y - 8}
            fontSize="10.5"
            fill="var(--accent)"
            fontFamily="var(--font-plex-mono), monospace"
            letterSpacing="0.08em"
          >
            {summitLabel}
          </text>
        </g>

        {/* floor labels */}
        <g fontSize="9.5" fill="var(--muted)" fontFamily="var(--font-plex-mono), monospace" letterSpacing="0.1em" className="fade-in-late">
          <text x={PAD_L} y={FLOOR_Y + 16}>
            {monthLabels[0].toUpperCase()}
          </text>
          <text x={PAD_L + plotW} y={FLOOR_Y + 16} textAnchor="end">
            {monthLabels[1].toUpperCase()}
          </text>
        </g>
      </svg>
    </Tilt>
  );
}
