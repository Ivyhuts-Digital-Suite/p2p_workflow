import { Types } from 'mongoose';
import { ROLES } from '../constants/roles';
import { EmailMessage } from '../models/EmailMessage';
import { User } from '../models/User';
import { Vendor } from '../models/Vendor';
import { loadSettings } from './integrations.service';

/** The document someone can email in instead of using the portal */
export type GuideKind = 'po' | 'grn' | 'invoice';

export interface EmailGuide {
  to: string[];
  /** The connected Pulse Save mailbox; without it nothing sent by email is picked up */
  cc: string | null;
  subject: string;
}

interface GuidePo {
  poNumber: string;
  vendor?: Types.ObjectId | null;
  createdBy?: Types.ObjectId | null;
}

const emails = async (filter: Record<string, unknown>) => (await User.find({ ...filter, isActive: true }).select('email').limit(10)).map((u) => u.email);

/**
 * How to send a PO, GRN or final invoice by email so Pulse Save files it on its own: the real addresses from the
 * database (the vendor, the PO's buyer, Finance), the connected mailbox in CC, and a subject the rules recognise.
 */
export async function emailGuide(kind: GuideKind, po: GuidePo): Promise<EmailGuide> {
  const cc = (await loadSettings()).gmailEmail ?? null;
  if (kind === 'po') {
    const vendor = po.vendor ? await Vendor.findById(po.vendor).select('email') : null;
    return { to: vendor?.email ? [vendor.email] : [], cc, subject: `Purchase Order ${po.poNumber}` };
  }
  const finance = await emails({ role: ROLES.FINANCE });
  if (kind === 'invoice') return { to: finance, cc, subject: `Invoice ${po.poNumber}` };
  const buyer = po.createdBy ? await emails({ _id: po.createdBy }) : [];
  return { to: [...new Set([...buyer, ...finance])], cc, subject: `GRN ${po.poNumber}` };
}

/** The guide as one line for a workflow email */
export function guideLine(what: string, g: EmailGuide, extra = ''): string | null {
  if (!g.cc || !g.to.length) return null;
  return `How to send by email: ${what} To: ${g.to.join(', ')} · CC: ${g.cc} · Subject: ${g.subject}.${extra ? ` ${extra}` : ''}`;
}

/**
 * POs whose final invoice came in by email (an incoming email filed as Document = Invoice), with when it was filed.
 * Shown as "Invoice received via email"; the Submit Invoice form stays available for the structured entry.
 */
export async function invoiceEmailsByPo(poIds: Types.ObjectId[]): Promise<Map<string, Date>> {
  if (!poIds.length) return new Map();
  const found = await EmailMessage.find({ direction: 'IN', 'document.type': 'INVOICE', 'document.purchaseOrder': { $in: poIds } })
    .select('document')
    .sort({ 'document.at': 1 })
    .limit(500);
  const byPo = new Map<string, Date>();
  for (const m of found) {
    const id = m.document?.purchaseOrder?.toString();
    if (id && !byPo.has(id)) byPo.set(id, m.document!.at);
  }
  return byPo;
}
