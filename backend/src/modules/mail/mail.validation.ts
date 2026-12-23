import { z } from 'zod';
import { LINK_KINDS, MAIL_CATEGORIES } from '../../models/EmailMessage';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');

/** A suggestion's kind and id, or a document number a person typed (PO-2026-00005) */
export const linkSchema = z
  .object({ kind: z.enum(LINK_KINDS).optional(), id: objectId.optional(), number: z.string().trim().min(4).max(40).optional() })
  .refine((b) => (b.kind && b.id) || b.number, { message: 'Give a record or a document number' });
export const unlinkSchema = z.object({ kind: z.enum(LINK_KINDS) });
export const statusSchema = z.object({ status: z.enum(['NEW', 'REVIEWED', 'DISMISSED']) });
export const categorySchema = z.object({ category: z.enum(MAIL_CATEGORIES) });
export const readAllSchema = z.object({ direction: z.enum(['IN', 'OUT']) });
