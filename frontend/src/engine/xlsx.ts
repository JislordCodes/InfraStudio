/**
 * The bill of quantities as an Excel workbook with live formulas: change a rate in the
 * sheet and the amounts, section totals and summary follow.
 */
import { strToU8, zipSync } from 'fflate';
import { NOT_MEASURED, round2, type Bill, type BillSettings } from './boq.ts';

type Style = 'text' | 'bold' | 'num' | 'boldnum' | 'wrap' | 'head';
const STYLE: Record<Style, number> = { text: 0, bold: 1, num: 2, boldnum: 3, wrap: 4, head: 5 };

type Cell = { v?: string | number; f?: string; s?: Style } | null;

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const col = (i: number) => String.fromCharCode(65 + i);

function sheetXml(rows: Cell[][], widths: number[]): string {
  const cols = widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('');
  const body = rows
    .map((row, r) => {
      const cells = row
        .map((c, i) => {
          if (!c) return '';
          const ref = `${col(i)}${r + 1}`;
          const s = STYLE[c.s ?? 'text'];
          if (c.f) return `<c r="${ref}" s="${s}"><f>${esc(c.f)}</f></c>`;
          if (typeof c.v === 'number') return `<c r="${ref}" s="${s}"><v>${c.v}</v></c>`;
          if (c.v == null || c.v === '') return `<c r="${ref}" s="${s}"/>`;
          return `<c r="${ref}" s="${s}" t="inlineStr"><is><t xml:space="preserve">${esc(c.v)}</t></is></c>`;
        })
        .join('');
      return `<row r="${r + 1}">${cells}</row>`;
    })
    .join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols>${cols}</cols><sheetData>${body}</sheetData><pageSetup paperSize="9" orientation="landscape"/></worksheet>`;
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="10"/><name val="Arial"/></font><font><b/><sz val="10"/><name val="Arial"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFD9D9D9"/></patternFill></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="6"><xf fontId="0" applyAlignment="1"><alignment vertical="top"/></xf><xf fontId="1" applyFont="1" applyAlignment="1"><alignment vertical="top"/></xf><xf numFmtId="4" fontId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="top"/></xf><xf numFmtId="4" fontId="1" applyNumberFormat="1" applyFont="1" applyAlignment="1"><alignment vertical="top"/></xf><xf fontId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf fontId="1" fillId="2" applyFont="1" applyFill="1"/></cellXfs></styleSheet>`;

export function billToXlsx(bill: Bill, settings: BillSettings, project: string, date = new Date().toISOString().slice(0, 10)): Uint8Array {
  const cur = settings.currency;
  const rows: Cell[][] = [
    [{ v: `Bill of quantities: ${project || 'Untitled project'}`, s: 'bold' }],
    [{ v: `Measured from the IFC model in NRM2 work section order. ${date}. Quantities are for early design and must be checked before tender.` }],
    [],
    ['Ref', 'Description', 'Unit', 'Quantity', `Rate (${cur})`, `Amount (${cur})`, 'Note'].map((v) => ({ v, s: 'head' as const })),
  ];
  const sectionTotals: { title: string; cell: string }[] = [];
  for (const sec of bill.sections) {
    rows.push([{ v: String(sec.number), s: 'bold' }, { v: sec.title, s: 'bold' }]);
    const first = rows.length + 1;
    for (const i of sec.items) {
      const r = rows.length + 1;
      const rate = settings.rates[i.key];
      const note = [i.allowance ? 'Allowance, not measured' : '', i.basis === 'assumed' ? 'Material assumed' : i.basis === 'none' ? 'Material not specified' : i.basis === 'name' ? 'Material read from element names' : '']
        .filter(Boolean)
        .join('. ');
      rows.push([
        { v: i.ref },
        { v: i.description, s: 'wrap' },
        { v: i.unit },
        { v: round2(i.quantity), s: 'num' },
        rate ? { v: rate, s: 'num' } : { s: 'num' },
        { f: `ROUND(D${r}*E${r},2)`, s: 'num' },
        { v: note, s: 'wrap' },
      ]);
    }
    const last = rows.length;
    rows.push([null, { v: `Total for ${sec.title}`, s: 'bold' }, null, null, null, { f: `SUM(F${first}:F${last})`, s: 'boldnum' }]);
    sectionTotals.push({ title: `${sec.number}. ${sec.title}`, cell: `Bill!F${rows.length}` });
    rows.push([]);
  }

  const sum: Cell[][] = [[{ v: `Summary: ${project || 'Untitled project'}`, s: 'bold' }], [], ['Work section', '%', `Amount (${cur})`].map((v) => ({ v, s: 'head' as const }))];
  const start = sum.length + 1;
  for (const t of sectionTotals) sum.push([{ v: t.title }, null, { f: t.cell, s: 'num' }]);
  const measured = sum.length + 1;
  sum.push([{ v: 'Measured works', s: 'bold' }, null, { f: `SUM(C${start}:C${measured - 1})`, s: 'boldnum' }]);
  const pre = sum.length + 1;
  sum.push([{ v: 'Preliminaries' }, { v: settings.prelims, s: 'num' }, { f: `ROUND(C${measured}*B${pre}/100,2)`, s: 'num' }]);
  const ohp = sum.length + 1;
  sum.push([{ v: 'Overheads and profit' }, { v: settings.ohp, s: 'num' }, { f: `ROUND((C${measured}+C${pre})*B${ohp}/100,2)`, s: 'num' }]);
  const con = sum.length + 1;
  sum.push([{ v: 'Contingency' }, { v: settings.contingency, s: 'num' }, { f: `ROUND((C${measured}+C${pre}+C${ohp})*B${con}/100,2)`, s: 'num' }]);
  const vat = sum.length + 1;
  sum.push([{ v: 'VAT' }, { v: settings.vat, s: 'num' }, { f: `ROUND((C${measured}+C${pre}+C${ohp}+C${con})*B${vat}/100,2)`, s: 'num' }]);
  sum.push([{ v: 'Total', s: 'bold' }, null, { f: `C${measured}+C${pre}+C${ohp}+C${con}+C${vat}`, s: 'boldnum' }]);
  sum.push([], [{ v: 'Not measured because it is not in the model', s: 'bold' }]);
  for (const n of NOT_MEASURED) sum.push([{ v: n }]);
  if (bill.included.length) {
    sum.push([], [{ v: 'Measured as part of other items', s: 'bold' }]);
    for (const i of bill.included) sum.push([{ v: `${i.count} ${i.what}` }]);
  }

  const files: Record<string, string> = {
    '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Summary" sheetId="1" r:id="rId1"/><sheet name="Bill" sheetId="2" r:id="rId2"/></sheets><calcPr fullCalcOnLoad="1"/></workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml': STYLES,
    'xl/worksheets/sheet1.xml': sheetXml(sum, [62, 10, 20]),
    'xl/worksheets/sheet2.xml': sheetXml(rows, [8, 70, 7, 12, 16, 18, 34]),
  };
  return zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])));
}
