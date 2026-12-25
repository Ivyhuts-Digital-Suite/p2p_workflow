import { z } from 'zod';
import { DOCUMENT_TYPES, LINK_KINDS, MAIL_CATEGORIES } from '../../models/EmailMessage';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');

/** A suggestion's kind and id, or a document number a person typed (PO-2026-00005) */
export const linkSchema = z
  .object({ kind: z.enum(LINK_KINDS).optional(), id: objectId.optional(), number: z.string().trim().min(4).max(40).optional() })
  .refine((b) => (b.kind && b.id) || b.number, { message: 'Give a record or a document number' });
export const unlinkSchema = z.object({ kind: z.enum(LINK_KINDS) });
export const statusSchema = z.object({ status: z.enum(['NEW', 'REVIEWED', 'DISMISSED']) });
export const categorySchema = z.object({ category: z.enum(MAIL_CATEGORIES) });
export const readAllSchema = z.object({ direction: z.enum(['IN', 'OUT']) });
/** A person says which document an email carries (and for which PO, by number), that it carries none, or clears it */
export const documentSchema = z
  .object({ type: z.enum([...DOCUMENT_TYPES, 'NONE']).nullable(), number: z.string().trim().min(4).max(40).optional() })
  .refine((b) => b.type === null || b.type === 'NONE' || !!b.number, { message: 'Give the PO, PR or RFQ number it belongs to' });
export const verifyDocumentsSchema = z.object({ remarks: z.string().trim().max(500).optional() });

const objectIdText = z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid id');

/** The buyer's review of an emailed invoice: accept with the reviewed fields (creating the portal invoice), or reject with a reason */
export const invoiceReviewSchema = z.discriminatedUnion('decision', [
  z.object({
    decision: z.literal('ACCEPT'),
    invoiceNumber: z.string().trim().min(1).max(32),
    invoiceDate: z.coerce.date().refine((d) => d <= new Date(), 'Invoice date cannot be in the future'),
    claimedTotal: z.number().nonnegative(),
    items: z.array(z.object({ poItemId: objectIdText, quantity: z.number().positive(), unitPrice: z.number().nonnegative(), taxRate: z.number().nonnegative() })).min(1, 'Bill at least one line'),
  }),
  z.object({ decision: z.literal('REJECT'), reason: z.string().trim().min(3, 'Give the reason for rejecting').max(500) }),
]);
