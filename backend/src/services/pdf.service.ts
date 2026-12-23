import { PurchaseOrder } from '../models/PurchaseOrder';
import { RFQ } from '../models/RFQ';
import { Vendor } from '../models/Vendor';

/**
 * A small, dependency-free PDF writer for the documents attached to vendor emails (a PO, an RFQ).
 * Text only, in the two built-in Helvetica fonts, so nothing has to be embedded or bundled.
 */

type Cell = { text: string; x: number; width: number; bold?: boolean; right?: boolean };
export type PdfLine =
  | { text: string; bold?: boolean; size?: number; gap?: number; muted?: boolean }
  | { cells: Cell[]; size?: number; bold?: boolean }
  | { rule: true }
  | { space: number };

const PAGE_W = 595;
const PAGE_H = 842;
const MARGIN = 48;

/** Helvetica only covers Latin-1: anything else becomes '?', and the three PDF string specials are escaped. */
const pdfText = (value: string) =>
  value
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u20b9/g, 'INR ')
    .replace(/[^\x20-\x7e\xa0-\xff]/g, '?')
    .replace(/([\\()])/g, '\\$1');

/** About how many characters of Helvetica fit in a width: an average glyph is a little over half the font size. */
const fits = (width: number, size: number) => Math.max(1, Math.floor(width / (size * 0.52)));
const clip = (text: string, width: number, size: number) => {
  const max = fits(width, size);
  return text.length > max ? `${text.slice(0, max - 1)}.` : text;
};

function wrap(text: string, width: number, size: number): string[] {
  const max = fits(width, size);
  const out: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (const word of paragraph.split(/\s+/)) {
      if (!word) continue;
      const next = line ? `${line} ${word}` : word;
      if (next.length <= max) line = next;
      else {
        if (line) out.push(line);
        line = word.length > max ? word.slice(0, max) : word;
      }
    }
    out.push(line);
  }
  return out;
}

/** Lays the lines out on as many A4 pages as needed and returns the finished file. */
export function buildPdf(title: string, lines: PdfLine[]): Buffer {
  const pages: string[] = [];
  let ops: string[] = [];
  let y = PAGE_H - MARGIN;
  const newPage = () => {
    if (ops.length) pages.push(ops.join('\n'));
    ops = [];
    y = PAGE_H - MARGIN;
  };
  const room = (h: number) => {
    if (y - h < MARGIN) newPage();
  };
  const text = (value: string, x: number, size: number, bold = false, grey = false) =>
    ops.push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${grey ? '0.4 0.4 0.4' : '0.1 0.08 0.15'} rg ${x.toFixed(1)} ${y.toFixed(1)} Td (${pdfText(value)}) Tj ET`);

  for (const line of lines) {
    if ('space' in line) {
      y -= line.space;
      continue;
    }
    if ('rule' in line) {
      room(10);
      y -= 4;
      ops.push(`0.75 0.7 0.82 RG 0.6 w ${MARGIN} ${y.toFixed(1)} m ${PAGE_W - MARGIN} ${y.toFixed(1)} l S`);
      y -= 10;
      continue;
    }
    if ('cells' in line) {
      const size = line.size ?? 9;
      room(size + 5);
      y -= size;
      for (const cell of line.cells) {
        const value = clip(cell.text, cell.width, size);
        const x = cell.right ? cell.x + cell.width - value.length * size * 0.5 : cell.x;
        text(value, Math.max(cell.x, x), size, line.bold || cell.bold);
      }
      y -= 5;
      continue;
    }
    const size = line.size ?? 10;
    for (const part of wrap(line.text, PAGE_W - MARGIN * 2, size)) {
      room(size + 4);
      y -= size;
      text(part, MARGIN, size, line.bold, line.muted);
      y -= 4;
    }
    y -= line.gap ?? 0;
  }
  newPage();

  // Objects: 1 catalog, 2 page tree, 3 and 4 fonts, 5 info, then a page and its content stream for each page.
  const objects: string[] = [];
  const pageIds = pages.map((_, i) => 6 + i * 2);
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  objects[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
  objects[5] = `<< /Title (${pdfText(title)}) /Producer (Pulse Save) >>`;
  pages.forEach((content, i) => {
    const pageId = pageIds[i];
    objects[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageId + 1} 0 R >>`;
    objects[pageId + 1] = `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`;
  });

  let body = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = Buffer.byteLength(body, 'latin1');
    body += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(body, 'latin1');
  body += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) body += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

const money = (n?: number) => (n ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const day = (d?: Date) => (d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '');

/** The purchase order as the vendor receives it. Null if there is no such PO. */
export async function purchaseOrderPdf(id: string): Promise<{ name: string; data: Buffer } | null> {
  const po = await PurchaseOrder.findById(id);
  if (!po) return null;
  const [vendor, rfq] = await Promise.all([Vendor.findById(po.vendor).select('companyName contactPerson email gstin'), RFQ.findById(po.rfq).select('title rfqNumber')]);
  const x = MARGIN;
  const head = { size: 9, bold: true, cells: [
    { text: '#', x, width: 18 },
    { text: 'Item', x: x + 20, width: 190 },
    { text: 'Qty', x: x + 214, width: 40, right: true },
    { text: 'UOM', x: x + 258, width: 34 },
    { text: 'Unit price', x: x + 296, width: 70, right: true },
    { text: 'Tax %', x: x + 370, width: 36, right: true },
    { text: 'Line total', x: x + 410, width: 89, right: true },
  ] };
  const lines: PdfLine[] = [
    { text: 'Pulse Save', size: 11, bold: true, muted: true },
    { text: `Purchase order ${po.poNumber}`, size: 18, bold: true, gap: 4 },
    { text: `Date: ${day(po.issuedAt ?? new Date())}${rfq ? `   ·   Against RFQ ${rfq.rfqNumber}` : ''}`, muted: true },
    { rule: true },
    { text: 'Vendor', bold: true },
    { text: [vendor?.companyName, vendor?.contactPerson, vendor?.email, vendor?.gstin ? `GSTIN ${vendor.gstin}` : ''].filter(Boolean).join('\n') || 'Vendor', gap: 6 },
    ...(rfq?.title ? [{ text: `For: ${rfq.title}`, gap: 4 }] : []),
    { rule: true },
    head,
    { rule: true },
    ...po.items.map((item, i) => ({
      size: 9,
      cells: [
        { text: String(i + 1), x, width: 18 },
        { text: item.title || item.description, x: x + 20, width: 190 },
        { text: String(item.quantity), x: x + 214, width: 40, right: true },
        { text: item.uom, x: x + 258, width: 34 },
        { text: money(item.unitPrice), x: x + 296, width: 70, right: true },
        { text: String(item.taxRate), x: x + 370, width: 36, right: true },
        { text: money(item.lineTotal || item.quantity * item.unitPrice), x: x + 410, width: 89, right: true },
      ],
    })),
    { rule: true },
    { size: 10, cells: [{ text: 'Subtotal', x: x + 296, width: 110 }, { text: money(po.subtotal), x: x + 410, width: 89, right: true }] },
    { size: 10, cells: [{ text: 'Tax', x: x + 296, width: 110 }, { text: money(po.taxTotal), x: x + 410, width: 89, right: true }] },
    { size: 11, bold: true, cells: [{ text: `Total (${po.currency || 'INR'})`, x: x + 296, width: 110 }, { text: money(po.grandTotal), x: x + 410, width: 89, right: true }] },
    { space: 12 },
    { text: `Payment terms: ${po.paymentTerms}` },
    ...(po.expectedDeliveryDate ? [{ text: `Expected delivery: ${day(po.expectedDeliveryDate)}` }] : []),
    ...(po.deliveryAddress ? [{ text: `Deliver to: ${po.deliveryAddress}` }] : []),
    { space: 10 },
    { text: `Quote ${po.poNumber} on your invoice and delivery challan.`, bold: true },
    { space: 16 },
    { text: 'Generated by Pulse Save. The purchase order in the vendor portal is the authoritative copy.', size: 8, muted: true },
  ];
  return { name: `${po.poNumber}.pdf`, data: buildPdf(`Purchase order ${po.poNumber}`, lines) };
}

/** The request for quotation, without anything about other vendors. Null if there is no such RFQ. */
export async function rfqPdf(id: string): Promise<{ name: string; data: Buffer } | null> {
  const rfq = await RFQ.findById(id);
  if (!rfq) return null;
  const x = MARGIN;
  const lines: PdfLine[] = [
    { text: 'Pulse Save', size: 11, bold: true, muted: true },
    { text: `Request for quotation ${rfq.rfqNumber}`, size: 18, bold: true, gap: 4 },
    { text: rfq.title, size: 12, bold: true },
    { text: `Bidding opens ${day(rfq.openAt)} and closes ${day(rfq.closeAt)}`, muted: true },
    ...(rfq.description ? [{ space: 4 } as PdfLine, { text: rfq.description }] : []),
    { rule: true },
    { size: 9, bold: true, cells: [
      { text: '#', x, width: 18 },
      { text: 'Item', x: x + 20, width: 200 },
      { text: 'Specifications', x: x + 224, width: 190 },
      { text: 'Qty', x: x + 418, width: 40, right: true },
      { text: 'UOM', x: x + 464, width: 35 },
    ] },
    { rule: true },
    ...rfq.items.map((item, i) => ({
      size: 9,
      cells: [
        { text: String(i + 1), x, width: 18 },
        { text: item.title || item.description, x: x + 20, width: 200 },
        { text: item.specifications ?? '', x: x + 224, width: 190 },
        { text: String(item.quantity), x: x + 418, width: 40, right: true },
        { text: item.uom, x: x + 464, width: 35 },
      ],
    })),
    { rule: true },
    { space: 8 },
    { text: 'Submit your bid in the Pulse Save vendor portal before the closing date. Quote prices per unit, before tax, with the tax rate.', bold: true },
    { space: 16 },
    { text: 'Generated by Pulse Save.', size: 8, muted: true },
  ];
  return { name: `${rfq.rfqNumber}.pdf`, data: buildPdf(`Request for quotation ${rfq.rfqNumber}`, lines) };
}
