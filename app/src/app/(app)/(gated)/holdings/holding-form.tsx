"use client";

import { useActionState, useState } from "react";
import { SymbolPicker } from "@/components/symbol-picker";
import { IconAlert } from "@/components/icons";
import { Button, Field, FormSection, LinkButton } from "@/components/ui";
import { saveHolding, type FormState } from "@/lib/actions";
import { ASSET_CLASSES, ASSET_CLASS_LABELS, DEFAULT_ASSET_CLASS, HOLDING_TYPES, HOLDING_TYPE_LABELS, type AssetClass, type HoldingType, type PriceSource } from "@/lib/types";

type Initial = {
  id?: number;
  name?: string;
  type?: HoldingType;
  assetClass?: AssetClass;
  institution?: string | null;
  notes?: string | null;
  symbol?: string | null;
  priceSource?: PriceSource | null;
  sipAmount?: number | null;
  sipDay?: number | null;
};

const initialState: FormState = { error: null };

/**
 * UI-01 / UI-10: validation errors come back as state (not a crash), and every field is
 * controlled so nothing the user typed is lost when an error is shown.
 */
export function HoldingForm({ profileId, initial = {} }: { profileId: string; initial?: Initial }) {
  const [state, action, pending] = useActionState(saveHolding, initialState);
  const [type, setType] = useState<HoldingType>(initial.type ?? "mf");
  const [assetClass, setAssetClass] = useState<AssetClass>(initial.assetClass ?? DEFAULT_ASSET_CLASS[initial.type ?? "mf"]);
  const [name, setName] = useState(initial.name ?? "");
  const [institution, setInstitution] = useState(initial.institution ?? "");
  const [notes, setNotes] = useState(initial.notes ?? "");
  const [sipAmount, setSipAmount] = useState(initial.sipAmount != null ? String(initial.sipAmount) : "");
  const [sipDay, setSipDay] = useState(initial.sipDay != null ? String(initial.sipDay) : "");

  return (
    <form action={action}>
      {/* SEC-04: the server refuses the save if another tab switched profile */}
      <input type="hidden" name="profileId" value={profileId} />
      {initial.id && <input type="hidden" name="id" value={initial.id} />}

      <FormSection title="Identity" description="What it is and how it counts toward your allocation.">
        <Field label="Name">
          <input
            name="name"
            required
            maxLength={80}
            pattern=".*\S.*"
            title="Enter a name (not just spaces)"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Parag Parikh Flexi Cap"
            autoFocus
          />
        </Field>
        <div className="grid sm:grid-cols-2 gap-4">
          <Field label="Type">
            <select
              name="type"
              value={type}
              onChange={(e) => {
                const t = e.target.value as HoldingType;
                setType(t);
                setAssetClass(DEFAULT_ASSET_CLASS[t]);
              }}
            >
              {HOLDING_TYPES.map((t) => (
                <option key={t} value={t}>
                  {HOLDING_TYPE_LABELS[t]}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Asset class" hint="Change it for e.g. a debt or hybrid fund.">
            <select name="assetClass" value={assetClass} onChange={(e) => setAssetClass(e.target.value as AssetClass)}>
              {ASSET_CLASSES.map((c) => (
                <option key={c} value={c}>
                  {ASSET_CLASS_LABELS[c]}
                </option>
              ))}
            </select>
          </Field>
        </div>
      </FormSection>

      <FormSection title="Details" description="Optional context shown alongside the holding.">
        <Field label="Institution / broker">
          <input name="institution" maxLength={80} value={institution} onChange={(e) => setInstitution(e.target.value)} placeholder="e.g. HDFC, Zerodha, Groww" />
        </Field>
        <Field label="Notes">
          <input name="notes" maxLength={300} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. Goal: house down payment" />
        </Field>
      </FormSection>

      <FormSection title="Recurring investment" description="Optional. PeaK reminds you before each SIP lands and shows the month's total on the Today page.">
        <div className="grid sm:grid-cols-2 gap-4">
          <Field label="SIP amount per month (₹)">
            <input name="sipAmount" inputMode="decimal" value={sipAmount} onChange={(e) => setSipAmount(e.target.value)} placeholder="e.g. 15000" />
          </Field>
          <Field label="Day of month" hint="1–28">
            <input name="sipDay" type="number" min={1} max={28} step={1} value={sipDay} onChange={(e) => setSipDay(e.target.value)} placeholder="e.g. 10" required={sipAmount.trim() !== ""} />
          </Field>
        </div>
      </FormSection>

      <FormSection title="Live price" description="Link to a public price feed so the overview can value this holding between monthly updates.">
        <SymbolPicker key={type} type={type} initialSource={initial.priceSource ?? null} initialSymbol={initial.symbol ?? null} />
      </FormSection>

      {state.error && (
        <p role="alert" className="mt-6 flex items-start gap-2 text-[13px] font-medium text-bad">
          <IconAlert className="mt-0.5 shrink-0" /> {state.error}
        </p>
      )}

      <div className="flex gap-2 pt-6">
        <Button type="submit" disabled={pending}>
          {pending ? "Saving…" : initial.id ? "Save changes" : "Add holding"}
        </Button>
        <LinkButton href="/portfolio" variant="secondary">
          Cancel
        </LinkButton>
      </div>
    </form>
  );
}
