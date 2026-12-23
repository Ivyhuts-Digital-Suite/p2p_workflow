import { z } from 'zod';
import { ADDRESS_CATEGORIES } from '../../models/IntegrationSettings';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');

const addressSchema = z
  .object({
    label: z.string().trim().min(1, 'Enter a label').max(80),
    category: z.enum(ADDRESS_CATEGORIES),
    email: z.string().trim().toLowerCase().email('Enter a valid email address').max(254),
    vendor: objectId.nullable().optional(),
    notes: z
      .string()
      .trim()
      .max(500)
      .optional()
      .transform((v) => v || undefined),
    active: z.boolean().default(true),
  })
  .refine((a) => !a.vendor || a.category === 'VENDOR', { message: 'Only a Vendor address can be linked to a vendor', path: ['vendor'] });

export const knownAddressesSchema = z
  .object({ addresses: z.array(addressSchema).max(200, 'At most 200 addresses') })
  .superRefine(({ addresses }, ctx) => {
    const seen = new Set<string>();
    addresses.forEach((a, index) => {
      if (seen.has(a.email)) ctx.addIssue({ code: 'custom', path: ['addresses', index, 'email'], message: `${a.email} is listed twice` });
      seen.add(a.email);
    });
  });
