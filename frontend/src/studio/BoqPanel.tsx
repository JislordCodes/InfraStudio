import { useRef, useState } from 'react';
import { FileSpreadsheet, FileUp } from 'lucide-react';
import type { Studio } from './useStudio';
import { Delta, Section, Spinner } from './ui';
import { btnGhost, btnPrimary } from './styles';
import {
  amountOf,
  billToCsv,
  CURRENCIES,
  DEFAULT_REBAR,
  formatMoney,
  NOT_MEASURED,
  ratesFromCsv,
  round2,
  unitLabel,
  type BillItem,
  type RebarRates,
} from '../engine/boq';
import { billToXlsx } from '../engine/xlsx';
import { downloadBlob } from '../lib/review';

const field = 'rounded-md bg-white/10 border border-white/10 px-2 py-1 text-right text-white outline-none focus:border-blue-500';

/** A number box that keeps what is being typed, including an empty box and "0." */
function NumberBox({ value, onChange, className, label }: { value: number; onChange: (n: number) => void; className?: string; label: string }) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input
      inputMode="decimal"
      aria-label={label}
      className={`${field} ${className ?? ''}`}
      value={draft ?? (value ? String(value) : '')}
      placeholder="0"
      onChange={(e) => {
        const text = e.target.value.replace(/[^0-9.]/g, '');
        setDraft(text);
        onChange(Number(text) || 0);
      }}
      onBlur={() => setDraft(null)}
    />
  );
}

export function BoqPanel({ studio }: { studio: Studio }) {
  const { bill, totals, settings, setSettings, baseline, schedule, overlaps } = studio;
  const [note, setNote] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  if (!bill || !totals || !baseline || !schedule) return <Spinner label="Measuring the model…" />;

  const cur = settings.currency;
  const project = studio.table?.project || '';
  const fileName = (ext: string) => `${(project || 'model').replace(/[^\w-]+/g, '_')}-bill-of-quantities.${ext}`;

  const setRate = (key: string, rate: number) =>
    setSettings((s) => {
      const rates = { ...s.rates };
      if (rate > 0) rates[key] = rate;
      else delete rates[key];
      return { ...s, rates };
    });

  const importRates = async (f: File) => {
    const r = ratesFromCsv(await f.text(), bill);
    if (r.error) {
      setNote(r.error);
      return;
    }
    setSettings((s) => ({ ...s, rates: { ...s.rates, ...r.rates } }));
    setNote(`Took ${r.matched} of ${r.rows} rates from ${f.name}.${r.matched < r.rows ? ' The others did not match an item by description and unit.' : ''}`);
  };

  const show = (item: BillItem) => void studio.show(item.ids, '#3b82f6');

  return (
    <div>
      <Section title="Estimate">
        <div className="flex items-end justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[11px] text-white/50">Total at your rates</div>
            <div className="text-xl font-semibold truncate">{totals.priced ? formatMoney(totals.total, cur) : 'No rates yet'}</div>
            {totals.priced > 0 && <Delta now={totals.total} before={baseline.cost} good="down" />}
          </div>
          <select
            aria-label="Currency"
            className="rounded-md bg-neutral-800 border border-white/10 px-2 py-1 text-xs text-white outline-none"
            value={cur}
            onChange={(e) => setSettings((s) => ({ ...s, currency: e.target.value }))}
          >
            {CURRENCIES.map((c) => <option key={c}>{c}</option>)}
          </select>
        </div>
        <p className="text-[11px] text-white/50 mt-1">
          {totals.priced} of {bill.items.length} items priced. Work sections follow NRM2. No rates are built in: type yours below or import a rate sheet.
        </p>
        <div className="flex flex-wrap gap-2 mt-3">
          <button
            className={btnPrimary}
            onClick={() => downloadBlob(new Blob([billToXlsx(bill, settings, project) as BlobPart]), fileName('xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')}
          >
            <FileSpreadsheet size={13} className="inline mr-1" />Excel
          </button>
          <button className={btnGhost} onClick={() => downloadBlob(new Blob([`﻿${billToCsv(bill, settings)}`]), fileName('csv'), 'text/csv')}>CSV</button>
          <button className={btnGhost} onClick={() => file.current?.click()}>
            <FileUp size={13} className="inline mr-1" />Import rates
          </button>
          <input
            ref={file}
            type="file"
            accept=".csv,text/csv"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void importRates(f);
              e.target.value = '';
            }}
          />
        </div>
        {note && <p className="text-[11px] text-blue-300 mt-2">{note}</p>}
        {bill.unconfirmed > 0 && (
          <p className="text-[11px] text-amber-300 mt-2">
            {bill.unconfirmed} item{bill.unconfirmed === 1 ? ' has' : 's have'} a material that the model does not state. Check {bill.unconfirmed === 1 ? 'it' : 'them'} before you price.
          </p>
        )}
      </Section>

      {bill.sections.map((sec) => {
        const total = sec.items.reduce((a, i) => a + amountOf(i, settings), 0);
        return (
          <Section key={sec.number} title={`${sec.number}. ${sec.title}`} right={total > 0 ? <span className="text-[11px] text-white/70 shrink-0 ml-2">{formatMoney(total, cur)}</span> : undefined}>
            <div className="rounded-lg border border-white/10 divide-y divide-white/10 text-[12px]">
              {sec.items.map((i) => (
                <div key={i.key} className="px-2.5 py-2">
                  <button className="text-left w-full hover:text-blue-300" onClick={() => show(i)} title="Show these in the model">
                    <span className="text-white/40 mr-1.5">{i.ref}</span>{i.description}
                  </button>
                  {(i.allowance || i.basis !== 'model') && (
                    <div className="text-[10px] mt-0.5">
                      {i.allowance && <span className="text-amber-300 mr-2">allowance, not measured</span>}
                      {i.basis === 'name' && <span className="text-white/40">material read from names</span>}
                      {i.basis === 'assumed' && <span className="text-amber-300">material assumed</span>}
                      {i.basis === 'none' && <span className="text-amber-300">material not stated</span>}
                    </div>
                  )}
                  <div className="flex items-center gap-2 mt-1">
                    <span className="w-[86px] shrink-0 text-white/80">{round2(i.quantity).toLocaleString('en-US')} {unitLabel(i.unit)}</span>
                    <NumberBox label={`Rate for ${i.description}`} className="w-[92px]" value={settings.rates[i.key] ?? 0} onChange={(n) => setRate(i.key, n)} />
                    <span className="flex-1 text-right truncate">{settings.rates[i.key] ? formatMoney(amountOf(i, settings), cur) : '-'}</span>
                  </div>
                </div>
              ))}
            </div>
          </Section>
        );
      })}

      <Section title="Summary">
        <div className="space-y-1.5 text-[12px]">
          <div className="flex justify-between"><span className="text-white/70">Measured works</span><span>{formatMoney(totals.measured, cur)}</span></div>
          {([
            ['prelims', 'Preliminaries', totals.prelims],
            ['ohp', 'Overheads and profit', totals.ohp],
            ['contingency', 'Contingency', totals.contingency],
            ['vat', 'VAT', totals.vat],
          ] as const).map(([key, label, amount]) => (
            <div key={key} className="flex items-center gap-2">
              <span className="text-white/70 flex-1">{label}</span>
              <NumberBox label={`${label} percent`} className="w-14" value={settings[key]} onChange={(n) => setSettings((s) => ({ ...s, [key]: n }))} />
              <span className="text-white/40">%</span>
              <span className="w-28 text-right truncate">{formatMoney(amount, cur)}</span>
            </div>
          ))}
          <div className="flex justify-between font-semibold pt-1.5 border-t border-white/10"><span>Total</span><span>{formatMoney(totals.total, cur)}</span></div>
        </div>
      </Section>

      <Section
        title="Reinforcement allowance, kg per m³"
        right={<button className="text-[11px] text-blue-400" onClick={() => setSettings((s) => ({ ...s, rebar: DEFAULT_REBAR }))}>Reset</button>}
      >
        <div className="grid grid-cols-3 gap-2">
          {(Object.keys(DEFAULT_REBAR) as (keyof RebarRates)[]).map((k) => (
            <label key={k} className="text-[11px] text-white/60 capitalize">
              {k}
              <NumberBox label={`Reinforcement in ${k}`} className="w-full mt-0.5" value={settings.rebar[k]} onChange={(n) => setSettings((s) => ({ ...s, rebar: { ...s.rebar, [k]: n } }))} />
            </label>
          ))}
        </div>
      </Section>

      <Section title="Not in this bill">
        <ul className="text-[11px] text-white/60 list-disc pl-4 space-y-0.5">
          {NOT_MEASURED.map((n) => <li key={n}>{n}</li>)}
        </ul>
        {bill.included.length > 0 && (
          <p className="text-[11px] text-white/40 mt-2">Measured with other items: {bill.included.map((i) => `${i.count} ${i.what}`).join('; ')}.</p>
        )}
      </Section>

      <Section title="Model checks">
        <div className="grid grid-cols-3 gap-2 text-[12px]">
          <div>
            <div className="text-[11px] text-white/50">Elements</div>
            <div className="text-base font-medium">{schedule.totalElements.toLocaleString('en-US')}</div>
            <Delta now={schedule.totalElements} before={baseline.elements} good="up" />
          </div>
          <div>
            <div className="text-[11px] text-white/50">Slab area</div>
            <div className="text-base font-medium">{Math.round(schedule.floorArea).toLocaleString('en-US')} m²</div>
          </div>
          <div>
            <div className="text-[11px] text-white/50">Overlaps</div>
            <button
              className="text-base font-medium underline decoration-dotted underline-offset-2 disabled:no-underline"
              disabled={!overlaps.length}
              onClick={() => void studio.show(overlaps.flatMap((o) => [o.a, o.b]), '#f59e0b')}
              title="Structural elements sharing more than 15 cm of space"
            >
              {overlaps.length}
            </button>
            <Delta now={overlaps.length} before={baseline.overlaps} good="down" />
          </div>
        </div>
        <button className={`${btnGhost} mt-3`} onClick={() => void studio.show([], '#3b82f6', false)}>Clear highlight</button>
      </Section>
    </div>
  );
}
