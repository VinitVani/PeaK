"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { ResponsiveContainer, Tooltip, Treemap } from "recharts";
import { inr, inrCompact, pct } from "@/lib/format";
import { ASSET_CLASSES, ASSET_CLASS_LABELS, type AssetClass } from "@/lib/types";
import { ChartShell, Legend, TooltipBox } from "./chart-shell";

export type TreemapItem = { holdingId: number; name: string; size: number; assetClass: AssetClass; pct: number };

type Node = {
  x: number;
  y: number;
  width: number;
  height: number;
  depth: number;
  name: string;
  value: number;
  assetClass?: AssetClass;
  pct?: number;
  holdingId?: number;
};

// Light fills need dark ink for legible in-cell labels.
const DARK_INK_CLASSES: ReadonlySet<AssetClass> = new Set(["hybrid", "cash", "gold"]);

function Cell(node: Node & { onOpen?: (holdingId: number) => void }) {
  const { x, y, width, height, depth, name, assetClass, pct: share, holdingId, onOpen } = node;
  if (depth === 0 || !assetClass) return <g />;
  if (depth === 1) {
    return <rect x={x} y={y} width={width} height={height} fill="var(--surface-2)" />;
  }
  const fill = `var(--c-${assetClass})`;
  const ink = DARK_INK_CLASSES.has(assetClass) ? "#0b0b0b" : "#ffffff";
  const showName = width > 56 && height > 26;
  const showPct = showName && height > 44 && share !== undefined;
  const maxChars = Math.max(3, Math.floor((width - 12) / 6.4));
  const label = name.length > maxChars ? name.slice(0, maxChars - 1) + "…" : name;
  // Click-through is a pointer bonus — the keyboard path to each dossier is the
  // Table view, where every row's name is a real link.
  const clickable = holdingId !== undefined && onOpen !== undefined;
  return (
    <g
      onClick={clickable ? () => onOpen(holdingId) : undefined}
      style={clickable ? { cursor: "pointer" } : undefined}
      aria-hidden
    >
      <rect x={x + 1} y={y + 1} width={Math.max(0, width - 2)} height={Math.max(0, height - 2)} rx={4} fill={fill} fillOpacity={0.92} stroke="var(--surface)" strokeWidth={2} />
      {showName && (
        <text x={x + 8} y={y + 17} fill={ink} fontSize={12} fontWeight={600} style={{ pointerEvents: "none" }}>
          {label}
        </text>
      )}
      {showPct && (
        <text x={x + 8} y={y + 33} fill={ink} fillOpacity={0.85} fontSize={11} style={{ pointerEvents: "none", fontVariantNumeric: "tabular-nums" }}>
          {pct(share, 1)}
        </text>
      )}
    </g>
  );
}

export function HoldingsTreemap({ items }: { items: TreemapItem[] }) {
  const router = useRouter();
  const classes = ASSET_CLASSES.filter((c) => items.some((i) => i.assetClass === c && i.size > 0));
  const data = classes.map((c) => ({
    name: ASSET_CLASS_LABELS[c],
    assetClass: c,
    children: items.filter((i) => i.assetClass === c && i.size > 0).map((i) => ({ ...i })),
  }));
  const total = items.reduce((s, i) => s + i.size, 0);

  const chart = (
    <div className="h-[420px] w-full">
      <ResponsiveContainer width="100%" height="100%">
        <Treemap
          data={data}
          dataKey="size"
          nameKey="name"
          aspectRatio={4 / 3}
          isAnimationActive={false}
          content={(node) => <Cell {...(node as unknown as Node)} onOpen={(id) => router.push(`/holdings/${id}`)} />}
        >
          <Tooltip
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const n = payload[0].payload as Node & { size?: number };
              const value = n.size ?? n.value;
              if (n.depth === 1 || n.pct === undefined) {
                return <TooltipBox title={n.name} rows={[{ label: "Value", value: inr(value) }, { label: "Weight", value: pct((value / total) * 100) }]} />;
              }
              return (
                <TooltipBox
                  title={n.name}
                  rows={[
                    { color: `var(--c-${n.assetClass})`, label: ASSET_CLASS_LABELS[n.assetClass!], value: "" },
                    { label: "Value", value: inr(value) },
                    { label: "Weight", value: pct(n.pct) },
                  ]}
                />
              );
            }}
          />
        </Treemap>
      </ResponsiveContainer>
    </div>
  );

  const sorted = [...items].sort((a, b) => b.size - a.size);
  const table = (
    <table className="w-full text-[13px] tnum">
      <thead>
        <tr className="border-b border-line">
          <th className="label text-left py-2 px-2">Holding</th>
          <th className="label text-left py-2 px-2">Class</th>
          <th className="label text-right py-2 px-2">Value</th>
          <th className="label text-right py-2 px-2">Weight</th>
        </tr>
      </thead>
      <tbody>
        {sorted.map((i) => (
          <tr key={i.holdingId} className="border-b border-line last:border-0 hover:bg-surface-2 transition-colors">
            <td className="py-2 px-2">
              <Link
                href={`/holdings/${i.holdingId}`}
                className="font-medium hover:text-accent transition-colors rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                {i.name}
              </Link>
            </td>
            <td className="py-2 px-2 text-ink-2">{ASSET_CLASS_LABELS[i.assetClass]}</td>
            <td className="text-right py-2 px-2">{inr(i.size)}</td>
            <td className="text-right py-2 px-2">{pct(i.pct)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  return (
    <ChartShell
      title="What you own"
      subtitle={`Every holding sized by value · ${inrCompact(total)} total. Big blocks are where your risk lives.`}
      chart={chart}
      table={table}
      legend={<Legend items={classes.map((c) => ({ color: `var(--c-${c})`, label: ASSET_CLASS_LABELS[c] }))} />}
    />
  );
}
