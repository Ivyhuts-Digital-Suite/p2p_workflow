import { Types } from 'mongoose';
import { EmailMessage, IOutAttachment } from '../models/EmailMessage';
import { GoodsReceipt } from '../models/GoodsReceipt';
import { Payment } from '../models/Payment';
import { ApiError } from '../utils/ApiError';
import { MAX_DRIVE_ATTACHMENT, readDriveFile } from './driveStorage.service';
import { gateway } from './googleGateway.service';
import { accessTokenFor } from './integrations.service';
import { purchaseOrderPdf, rfqPdf } from './pdf.service';

/**
 * Files attached to vendor emails from the send dialog. The browser only ever names them by key; the
 * server decides what each key may mean for the record being emailed, so nobody can attach another
 * record's files (or another vendor's quotation) by editing a request.
 *
 * Keys, as the dialog sends them:
 *   pdf:po       the purchase order, generated as a PDF
 *   pdf:rfq      the request for quotation, generated as a PDF
 *   grn:photos   the photos taken when the goods were received
 *   mail:<messageId>:<attachmentId>  a file from an email received about this PO or invoice
 */

/** All attachments on one email together, as Gmail allows 25 MB and encoding adds about a third */
export const MAX_EMAIL_ATTACHMENTS = 15 * 1024 * 1024;
export const MAX_ATTACHMENT_KEYS = 10;
/** The request header the send dialog uses: the chosen keys, comma separated */
export const ATTACHMENTS_HEADER = 'x-email-attachments';

const KEY = /^(pdf:po|pdf:rfq|grn:photos|mail:[a-f0-9]{24}:[a-f0-9]{24})$/;

/** The keys in a request header. Throws 422 for anything that is not a well-formed key. */
export function parseAttachmentKeys(header: string | undefined): string[] {
  if (!header?.trim()) return [];
  const keys = [...new Set(header.split(',').map((k) => k.trim()).filter(Boolean))];
  if (keys.length > MAX_ATTACHMENT_KEYS || keys.some((k) => !KEY.test(k))) throw ApiError.unprocessable('The email attachments are not valid');
  return keys;
}

/** The records an email is about; attachments must belong to one of them */
export interface AttachContext {
  purchaseOrder?: Types.ObjectId | null;
  rfq?: Types.ObjectId | null;
  invoice?: Types.ObjectId | null;
  grn?: Types.ObjectId | null;
}

/** Received mail about this PO or invoice. Deliberately not RFQ mail, which holds other vendors' quotations. */
const ownMail = (ctx: AttachContext) => {
  const or: Record<string, Types.ObjectId>[] = [];
  if (ctx.purchaseOrder) or.push({ 'links.purchaseOrder': ctx.purchaseOrder });
  if (ctx.invoice) or.push({ 'links.invoice': ctx.invoice });
  return or;
};

const dataUrlSize = (url: string) => Math.floor(((url.split(',')[1] ?? '').length * 3) / 4);

export interface Attachable {
  key: string;
  name: string;
  mimeType: string;
  size: number;
  source: 'generated' | 'grn' | 'email';
  /** For an email's file: the email it came with */
  detail?: string;
  /** Ticked when the dialog opens */
  selected: boolean;
}

/** What the send dialog offers for a record. */
export async function listAttachables(ctx: AttachContext, opts: { rfqPdf?: boolean; poPdf?: boolean; grnPhotos?: boolean }): Promise<Attachable[]> {
  const out: Attachable[] = [];
  if (opts.rfqPdf && ctx.rfq) {
    const pdf = await rfqPdf(ctx.rfq.toString());
    if (pdf) out.push({ key: 'pdf:rfq', name: pdf.name, mimeType: 'application/pdf', size: pdf.data.length, source: 'generated', selected: true });
  }
  if (opts.poPdf && ctx.purchaseOrder) {
    const pdf = await purchaseOrderPdf(ctx.purchaseOrder.toString());
    if (pdf) out.push({ key: 'pdf:po', name: pdf.name, mimeType: 'application/pdf', size: pdf.data.length, source: 'generated', selected: true });
  }
  if (opts.grnPhotos) out.push({ key: 'grn:photos', name: 'Photos taken at receipt', mimeType: 'image/jpeg', size: 0, source: 'grn', selected: true });
  const or = ownMail(ctx);
  if (or.length) {
    const messages = await EmailMessage.find({ direction: 'IN', $or: or, 'attachments.0': { $exists: true } }).sort({ receivedAt: -1 }).limit(30).select('subject attachments');
    for (const message of messages) {
      for (const a of message.attachments) {
        if (a.size > MAX_DRIVE_ATTACHMENT || (!a.driveFileId && !a.gmailAttachmentId)) continue;
        out.push({ key: `mail:${message.id}:${a._id}`, name: a.filename, mimeType: a.mimeType, size: a.size, source: 'email', detail: message.subject, selected: false });
      }
    }
  }
  return out;
}

/**
 * Turns the chosen keys into what is stored on the outgoing email, keeping only files that belong to
 * this email's records, and only as many as fit in the size limit. Never throws: email must not break the workflow.
 */
export async function resolveAttachments(keys: string[], ctx: AttachContext): Promise<IOutAttachment[]> {
  const out: IOutAttachment[] = [];
  let total = 0;
  const add = (a: IOutAttachment) => {
    if (total + a.size > MAX_EMAIL_ATTACHMENTS) return;
    total += a.size;
    out.push(a);
  };
  for (const key of keys) {
    try {
      if (key === 'pdf:po' && ctx.purchaseOrder) {
        const pdf = await purchaseOrderPdf(ctx.purchaseOrder.toString());
        if (pdf) add({ key: `pdf:po:${ctx.purchaseOrder}`, name: pdf.name, mimeType: 'application/pdf', size: pdf.data.length });
      } else if (key === 'pdf:rfq' && ctx.rfq) {
        const pdf = await rfqPdf(ctx.rfq.toString());
        if (pdf) add({ key: `pdf:rfq:${ctx.rfq}`, name: pdf.name, mimeType: 'application/pdf', size: pdf.data.length });
      } else if (key === 'grn:photos' && ctx.grn) {
        const grn = await GoodsReceipt.findById(ctx.grn).select('grnNumber photos photoFiles');
        const count = (grn?.photos.length ?? 0) + (grn?.photoFiles.length ?? 0);
        if (grn && count) {
          const size = grn.photos.reduce((n, p) => n + dataUrlSize(p), 0) + grn.photoFiles.reduce((n, f) => n + (f.size ?? 0), 0);
          add({ key: `grn:${grn._id}`, name: `${grn.grnNumber} photos (${count})`, mimeType: 'image/jpeg', size });
        }
      } else if (key.startsWith('payfile:') && ctx.invoice) {
        // Payment proof Finance attached to this invoice's payment (sent as its Drive file)
        const [, paymentId, fileId] = key.split(':');
        const payment = await Payment.findOne({ _id: paymentId, invoice: ctx.invoice }).select('files');
        const f = payment?.files?.find((x) => x._id.equals(fileId));
        if (f && f.size <= MAX_DRIVE_ATTACHMENT) add({ key: `drive:${f.driveFileId}`, name: f.name, mimeType: f.mimeType, size: f.size });
      } else if (key.startsWith('mail:')) {
        const [, messageId, attachmentId] = key.split(':');
        const or = ownMail(ctx);
        if (!or.length) continue;
        const message = await EmailMessage.findOne({ _id: messageId, direction: 'IN', $or: or }).select('attachments');
        const a = message?.attachments.find((x) => x._id.equals(attachmentId));
        if (a && a.size <= MAX_DRIVE_ATTACHMENT && (a.driveFileId || a.gmailAttachmentId)) add({ key, name: a.filename, mimeType: a.mimeType, size: a.size });
      }
    } catch (err) {
      console.warn(`[mail] attachment not added (${(err as Error).name})`);
    }
  }
  return out;
}

export interface LoadedFile {
  name: string;
  mimeType: string;
  data: Buffer;
}

const DATA_URL = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/;
const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

/** The bytes of one stored attachment, fetched when the email is sent. Throws if a file cannot be read right now. */
export async function loadAttachment(a: IOutAttachment): Promise<LoadedFile[]> {
  const [kind, x, y] = a.key.split(':');
  if (kind === 'pdf' && x === 'po') {
    const pdf = await purchaseOrderPdf(y);
    return pdf ? [{ name: pdf.name, mimeType: 'application/pdf', data: pdf.data }] : [];
  }
  if (kind === 'pdf' && x === 'rfq') {
    const pdf = await rfqPdf(y);
    return pdf ? [{ name: pdf.name, mimeType: 'application/pdf', data: pdf.data }] : [];
  }
  if (kind === 'grn') {
    const grn = await GoodsReceipt.findById(x).select('grnNumber photos photoFiles');
    if (!grn) return [];
    const files: LoadedFile[] = [];
    grn.photos.forEach((url, i) => {
      const match = url.match(DATA_URL);
      if (match) files.push({ name: `${grn.grnNumber}-photo-${i + 1}.${EXT[match[1]]}`, mimeType: match[1], data: Buffer.from(match[2], 'base64') });
    });
    for (const f of grn.photoFiles) files.push({ name: f.name, mimeType: f.mimeType, data: (await readDriveFile(f.driveFileId)).data });
    return files;
  }
  // A file saved with a portal GRN or invoice (only ever named by the server, for Finance's documents email)
  if (kind === 'drive') return [{ name: a.name, mimeType: a.mimeType, data: (await readDriveFile(x)).data }];
  if (kind === 'mail') {
    const message = await EmailMessage.findById(x).select('gmailId attachments');
    const att = message?.attachments.find((m) => m._id.equals(y));
    if (!message || !att) return [];
    if (att.driveFileId) return [{ name: att.filename, mimeType: att.mimeType, data: (await readDriveFile(att.driveFileId)).data }];
    if (message.gmailId && att.gmailAttachmentId) return [{ name: att.filename, mimeType: att.mimeType, data: await gateway().getAttachment(await accessTokenFor('gmail'), message.gmailId, att.gmailAttachmentId) }];
  }
  return [];
}
