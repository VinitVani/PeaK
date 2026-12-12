"use client";

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { INDIAN_TICKER_RE, PRICE_SOURCE_LABELS, SOURCES_FOR_TYPE, type HoldingType, type PriceSource } from "@/lib/types";

type Result = { symbol: string; name: string; meta: string };

/** "reliance" → "RELIANCE.NS"; keeps an explicit .NS / .BO suffix. */
const normalizeTicker = (q: string) => {
  const t = q.trim().toUpperCase().replace(/\s+/g, "");
  return /\.(NS|BO)$/.test(t) ? t : `${t}.NS`;
};

/**
 * Lets the user link a holding to a live price: pick a source, search for the
 * scheme / ticker, and store the choice in hidden `priceSource` + `symbol` inputs.
 * Mount with `key={type}` so a type change resets it.
 */
export function SymbolPicker({ type, initialSource, initialSymbol }: { type: HoldingType; initialSource: PriceSource | null; initialSymbol: string | null }) {
  const options = SOURCES_FOR_TYPE[type];
  const [source, setSource] = useState<PriceSource | "">(initialSource && options.includes(initialSource) ? initialSource : "");
  const [symbol, setSymbol] = useState(initialSource && options.includes(initialSource) ? (initialSymbol ?? "") : "");
  const [label, setLabel] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [results, setResults] = useState<Result[]>([]);
  const [busy, setBusy] = useState(false);
  const [searched, setSearched] = useState<string | null>(null); // query the current results belong to
  const [err, setErr] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seq = useRef(0);

  // Only cleanup lives in an effect; the search itself is scheduled from onChange.
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const scheduleSearch = (value: string, src: PriceSource | "") => {
    if (timer.current) clearTimeout(timer.current);
    const query = value.trim();
    if (!src || src === "gold_spot" || query.length < 2) {
      seq.current++;
      setResults([]);
      setBusy(false);
      setSearched(null);
      return;
    }
    const id = ++seq.current;
    setBusy(true); // UI-05: "No matches" never flashes before the search has run
    setErr(null);
    timer.current = setTimeout(async () => {
      try {
        const kind = src === "mfapi" ? "mf" : "stock";
        const r = await fetch(`/api/search?kind=${kind}&q=${encodeURIComponent(query)}`);
        const j = (await r.json()) as { results: Result[]; error?: string };
        if (id !== seq.current) return; // a newer search superseded this one
        setResults(j.results ?? []);
        setSearched(query);
        if (j.error) setErr(j.error);
      } catch {
        if (id === seq.current) setErr("Search failed — check your connection.");
      } finally {
        if (id === seq.current) setBusy(false);
      }
    }, 500);
  };

  const choose = (src: PriceSource | "") => {
    seq.current++;
    setSource(src);
    setSymbol("");
    setLabel(null);
    setQ("");
    setResults([]);
    setSearched(null);
    setBusy(false);
    setErr(null);
  };

  const pick = (r: Result) => {
    seq.current++;
    setSymbol(r.symbol);
    setLabel(r.name);
    setResults([]);
    setSearched(null);
    setQ("");
  };

  const typedTicker = source === "yahoo" && q.trim().length >= 2 ? normalizeTicker(q) : null;
  const canUseTyped = !!typedTicker && INDIAN_TICKER_RE.test(typedTicker);

  // UI-05: Enter picks from the results instead of submitting the whole holding form.
  const onSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (results.length > 0) pick(results[0]);
      else if (canUseTyped) {
        setSymbol(typedTicker!);
        setLabel(null);
        setResults([]);
      }
    } else if (e.key === "Escape") {
      setResults([]);
      setSearched(null);
    }
  };

  if (options.length === 0) {
    return <p className="text-xs text-muted">No live price source for this type — its value only changes when you update it monthly.</p>;
  }

  const needsSymbol = source !== "" && source !== "gold_spot";
  const showList = busy || !!err || results.length > 0 || (searched !== null && searched === q.trim());

  return (
    <div className="space-y-3">
      <input type="hidden" name="priceSource" value={source} />
      <input type="hidden" name="symbol" value={symbol} />

      <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm" role="radiogroup" aria-label="Price source">
        <label className="inline-flex items-center gap-1.5">
          <input type="radio" name="_src" checked={source === ""} onChange={() => choose("")} />
          Not linked
        </label>
        {options.map((s) => (
          <label key={s} className="inline-flex items-center gap-1.5">
            <input type="radio" name="_src" checked={source === s} onChange={() => choose(s)} />
            {PRICE_SOURCE_LABELS[s]}
          </label>
        ))}
      </div>

      {needsSymbol && symbol && (
        <div className="flex items-center gap-2 text-sm">
          <span className="px-2 py-1 rounded-md bg-surface-2 font-mono text-xs">{symbol}</span>
          {label && <span className="text-ink-2 truncate">{label}</span>}
          <button
            type="button"
            className="text-xs text-ink-2 hover:text-ink underline"
            onClick={() => {
              setSymbol("");
              setLabel(null);
            }}
          >
            change
          </button>
        </div>
      )}

      {needsSymbol && !symbol && (
        <div className="relative">
          <input
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              scheduleSearch(e.target.value, source);
            }}
            onKeyDown={onSearchKeyDown}
            aria-label={source === "mfapi" ? "Search mutual funds" : "Search NSE / BSE tickers"}
            placeholder={source === "mfapi" ? "Search fund name, e.g. parag parikh flexi direct" : "Search company or ticker, e.g. TCS or RELIANCE.NS"}
            className="w-full"
            autoComplete="off"
          />
          {showList && (
            <ul className="absolute z-10 mt-1 w-full max-h-64 overflow-auto bg-surface border border-line rounded-md shadow-md text-sm">
              {busy && <li className="px-3 py-2 text-muted">Searching…</li>}
              {err && <li className="px-3 py-2 text-bad">{err}</li>}
              {!busy &&
                results.map((r) => (
                  <li key={r.symbol}>
                    <button type="button" className="w-full text-left px-3 py-2 hover:bg-surface-2" onClick={() => pick(r)}>
                      <div className="font-medium">{r.name}</div>
                      <div className="text-xs text-muted">
                        {r.symbol} · {r.meta}
                      </div>
                    </button>
                  </li>
                ))}
              {!busy && !err && results.length === 0 && searched === q.trim() && <li className="px-3 py-2 text-muted">No matches.</li>}
              {!busy && canUseTyped && (
                <li className="border-t border-line">
                  <button
                    type="button"
                    className="w-full text-left px-3 py-2 text-xs text-ink-2 hover:bg-surface-2"
                    onClick={() => {
                      setSymbol(typedTicker!);
                      setLabel(null);
                      setResults([]);
                    }}
                  >
                    Use “{typedTicker}” as the ticker
                  </button>
                </li>
              )}
            </ul>
          )}
        </div>
      )}

      {source === "mfapi" && <p className="text-xs text-muted">Pick the exact plan you hold — Direct vs Regular, Growth vs IDCW — NAVs differ.</p>}
      {source === "yahoo" && <p className="text-xs text-muted">Only NSE (.NS) and BSE (.BO) listings are supported, so every price is in rupees.</p>}
      {source === "gold_spot" && (
        <p className="text-xs text-muted">
          International gold × USD/INR per gram of 24k. Indian retail / IBJA prices run a few percent higher (duty, GST), so treat this as an approximation. Enter your units as grams.
        </p>
      )}
    </div>
  );
}
