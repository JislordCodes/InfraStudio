import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FileDown, X } from 'lucide-react';
import { strToU8, zipSync } from 'fflate';
import type { Studio } from './useStudio';
import { Section, Spinner } from './ui';
import { btnGhost, btnPrimary } from './styles';
import { makeSheets, sheetsToPdf, sheetToDxf, sheetToSvg, type Paper, type Sheet } from '../engine/drawings';
import { downloadBlob } from '../lib/review';

interface Made {
  sheet: Sheet;
  url: string;
}

const safe = (s: string) => s.replace(/[^\w-]+/g, '_');

/** A page opened before an update still asks for files that the update replaced. */
const OUT_OF_DATE = 'InfraStudio was updated after you opened this page. Reload the page, then download again.';
const explain = (e: unknown, fallback: string): string => {
  const text = e instanceof Error ? e.message : '';
  if (/dynamically imported module|importing a module script failed/i.test(text)) return OUT_OF_DATE;
  return text || fallback;
};

export function DrawingsPanel({ studio }: { studio: Studio }) {
  const [made, setMade] = useState<Made[]>([]);
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [big, setBig] = useState<Made | null>(null);
  const [paper, setPaper] = useState<Paper>('A1');
  const urls = useRef<string[]>([]);
  const forModel = useRef<unknown>(null);

  const clear = () => {
    for (const u of urls.current) URL.revokeObjectURL(u);
    urls.current = [];
    setMade([]);
  };

  // Drawings describe one version of the model. A change makes them out of date.
  useEffect(() => {
    if (forModel.current && forModel.current !== studio.table) clear();
  }, [studio.table]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => urls.current.forEach((u) => URL.revokeObjectURL(u)), []);

  const table = studio.table;
  if (!table || !studio.engine) return <Spinner label="Reading the model…" />;
  const engine = studio.engine;
  const name = safe(table.project || 'drawings');

  const generate = async (size: Paper = paper) => {
    setError(null);
    clear();
    try {
      setProgress('Drawing plans, elevations and sections…');
      const model = await engine.drawings(studio.engineKey);
      const out = makeSheets(model, undefined, size).map((sheet) => {
        const url = URL.createObjectURL(new Blob([sheetToSvg(sheet)], { type: 'image/svg+xml' }));
        urls.current.push(url);
        return { sheet, url };
      });
      if (!out.length) setError('There is nothing in this model to draw.');
      forModel.current = table;
      setMade(out);
    } catch (e) {
      setError(explain(e, 'Could not make the drawings.'));
    } finally {
      setProgress(null);
    }
  };

  const pdf = async () => {
    setProgress('Building the PDF…');
    try {
      const blob = await sheetsToPdf(made.map((m) => m.sheet));
      downloadBlob(blob, `${name}-drawings.pdf`, 'application/pdf');
    } catch (e) {
      setError(explain(e, 'Could not build the PDF.'));
    } finally {
      setProgress(null);
    }
  };

  const dxf = () => {
    const files: Record<string, Uint8Array> = {};
    for (const { sheet } of made) {
      if (sheet.cad) files[`${sheet.number}_${safe(sheet.title)}.dxf`] = strToU8(sheetToDxf(sheet));
    }
    downloadBlob(new Blob([zipSync(files) as BlobPart]), `${name}-dxf.zip`, 'application/zip');
  };

  return (
    <div>
      <Section title="Drawings from this model">
        <p className="text-sm text-white/70 leading-relaxed mb-3">
          Sheets to drafting conventions: floor plans with grid, dimensions, room names, door swings and tags, four elevations, two sections, and door and window schedules. DXF opens in AutoCAD and other CAD programs.
        </p>
        <label className="flex items-center gap-2 text-xs text-white/60 mb-2">
          Paper
          <select
            className="rounded-md bg-neutral-800 border border-white/10 px-2 py-1 text-white outline-none"
            value={paper}
            disabled={!!progress}
            onChange={(e) => {
              const size = e.target.value as Paper;
              setPaper(size);
              if (made.length) void generate(size);
            }}
          >
            <option value="A1">A1, for 1:50 and 1:100</option>
            <option value="A3">A3, for desk printing</option>
          </select>
        </label>
        <div className="flex flex-wrap gap-2">
          <button className={btnPrimary} disabled={!!progress} onClick={() => void generate()}>{made.length ? 'Make them again' : 'Make drawings'}</button>
          <button className={btnGhost} disabled={!made.length || !!progress} onClick={() => void pdf()}>
            <FileDown size={13} className="inline mr-1" />PDF
          </button>
          <button className={btnGhost} disabled={!made.length || !!progress} onClick={dxf}>
            <FileDown size={13} className="inline mr-1" />DXF
          </button>
        </div>
        {studio.edited && made.length === 0 && <p className="text-[11px] text-white/40 mt-2">These will include your edits.</p>}
      </Section>
      {progress && <Spinner label={progress} />}
      {error && (
        <div className="mx-4 my-2 rounded-lg bg-amber-500/15 border border-amber-500/30 text-amber-200 text-xs p-2.5">
          {error}
          {error === OUT_OF_DATE && (
            <>
              {studio.edited && ' Save your hand edits first, or they will be lost.'}
              <button className={`${btnGhost} mt-2 block`} onClick={() => window.location.reload()}>Reload page</button>
            </>
          )}
        </div>
      )}

      {made.length > 0 && (
        <Section title={`${made.length} sheets`}>
          <div className="grid grid-cols-2 gap-2.5">
            {made.map((m) => (
              <button key={m.sheet.number} className="text-left rounded-lg overflow-hidden bg-white border border-white/20 hover:border-blue-400" onClick={() => setBig(m)}>
                <img src={m.url} alt={m.sheet.title} className="w-full block" />
                <div className="px-2 py-1 bg-neutral-100 text-neutral-800 text-[11px] flex justify-between gap-2">
                  <span className="truncate">{m.sheet.title}</span>
                  <span className="shrink-0 text-neutral-500">{m.sheet.scale}</span>
                </div>
              </button>
            ))}
          </div>
        </Section>
      )}

      {big && createPortal(
        <div className="fixed inset-0 z-[20000] bg-black/80 backdrop-blur-sm flex flex-col items-center justify-center p-4" onClick={() => setBig(null)}>
          <div className="w-full max-w-[1400px] flex justify-between items-center text-white mb-2" onClick={(e) => e.stopPropagation()}>
            <div className="text-sm font-medium">{big.sheet.number} · {big.sheet.title}{big.sheet.scale && ` · ${big.sheet.scale}`}</div>
            <button className="p-2 rounded-lg bg-white/10 hover:bg-white/20" onClick={() => setBig(null)}><X size={16} /></button>
          </div>
          <img src={big.url} alt={big.sheet.title} className="max-h-[88vh] max-w-full bg-white rounded-md shadow-2xl" onClick={(e) => e.stopPropagation()} />
        </div>
        , document.body)}
    </div>
  );
}
