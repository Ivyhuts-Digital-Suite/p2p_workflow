import type { IMailAddress } from '../models/EmailMessage';
import { GmailMessage, GmailPart, fromBase64Url } from './googleGateway.service';

/** Longest plain-text body kept per message. The rest stays in Gmail. */
export const MAX_BODY_CHARS = 50_000;

export interface ParsedMail {
  gmailId: string;
  gmailThreadId: string;
  labelIds: string[];
  messageIdHeader?: string;
  inReplyTo?: string;
  references: string[];
  from: IMailAddress;
  replyTo?: IMailAddress;
  to: IMailAddress[];
  cc: IMailAddress[];
  subject: string;
  snippet: string;
  bodyText: string;
  receivedAt: Date;
  attachments: { filename: string; mimeType: string; size: number; gmailAttachmentId: string }[];
  senderVerified: boolean;
  /** Bulk mail headers (List-Unsubscribe, Precedence: bulk) */
  bulk: boolean;
}

const header = (part: GmailPart | undefined, name: string) => part?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value;
const headers = (part: GmailPart | undefined, name: string) => (part?.headers ?? []).filter((h) => h.name.toLowerCase() === name.toLowerCase()).map((h) => h.value);

/** Splits an address header on the commas that separate addresses, not those inside quoted names. */
export function parseAddresses(value?: string): IMailAddress[] {
  if (!value) return [];
  const out: IMailAddress[] = [];
  let current = '';
  let quoted = false;
  let angle = 0;
  for (const ch of value) {
    if (ch === '"') quoted = !quoted;
    if (!quoted && ch === '<') angle++;
    if (!quoted && ch === '>') angle = Math.max(0, angle - 1);
    if (ch === ',' && !quoted && angle === 0) {
      out.push(...parseOne(current));
      current = '';
    } else current += ch;
  }
  out.push(...parseOne(current));
  return out;
}

function parseOne(raw: string): IMailAddress[] {
  const text = raw.trim();
  if (!text) return [];
  const angled = text.match(/^(.*)<([^<>\s]+@[^<>\s]+)>\s*$/);
  if (angled) {
    const name = angled[1].trim().replace(/^"(.*)"$/, '$1').trim();
    return [{ email: angled[2].trim().toLowerCase(), ...(name && { name }) }];
  }
  const bare = text.match(/[^\s<>"]+@[^\s<>"]+/);
  return bare ? [{ email: bare[0].toLowerCase() }] : [];
}

const ENTITIES: Record<string, string> = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'" };

/** Readable text from an HTML body. The HTML itself is never stored or shown. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#\d+|#x[\da-f]+|\w+);/gi, (match, code: string) => {
      if (code.startsWith('#x') || code.startsWith('#X')) return String.fromCodePoint(parseInt(code.slice(2), 16) || 32);
      if (code.startsWith('#') && code !== '#39') return String.fromCodePoint(Number(code.slice(1)) || 32);
      return ENTITIES[code.toLowerCase()] ?? match;
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function walk(part: GmailPart | undefined, visit: (p: GmailPart) => void) {
  if (!part) return;
  visit(part);
  for (const child of part.parts ?? []) walk(child, visit);
}

const decode = (data?: string) => (data ? fromBase64Url(data).toString('utf8') : '');

/**
 * Whether Gmail's own check (the Authentication-Results header Google adds, never one the sender wrote)
 * says the From domain is genuine: DMARC passed, or DKIM or SPF passed for that same domain.
 */
export function senderIsVerified(results: string[], fromEmail: string): boolean {
  const fromDomain = fromEmail.split('@')[1]?.toLowerCase();
  const google = results.find((r) => /^\s*mx\.google\.com\s*;/i.test(r));
  if (!google || !fromDomain) return false;
  if (/\bdmarc=pass\b/i.test(google)) return true;
  const sameDomain = (domain?: string) => !!domain && (domain === fromDomain || domain.endsWith(`.${fromDomain}`) || fromDomain.endsWith(`.${domain}`));
  const dkim = google.match(/\bdkim=pass\b[^;]*?header\.(?:i|d)=@?([^\s;]+)/i)?.[1]?.toLowerCase();
  if (sameDomain(dkim?.split('@').pop())) return true;
  const spf = google.match(/\bspf=pass\b[^;]*?smtp\.mailfrom=([^\s;]+)/i)?.[1]?.toLowerCase();
  return sameDomain(spf?.split('@').pop());
}

export function parseGmailMessage(message: GmailMessage): ParsedMail {
  const top = message.payload;
  const plain: string[] = [];
  const html: string[] = [];
  const attachments: ParsedMail['attachments'] = [];
  walk(top, (part) => {
    if (part.filename && part.body?.attachmentId) {
      attachments.push({ filename: part.filename.slice(0, 200), mimeType: part.mimeType || 'application/octet-stream', size: part.body.size ?? 0, gmailAttachmentId: part.body.attachmentId });
      return;
    }
    if (part.filename) return;
    if (part.mimeType === 'text/plain' && part.body?.data) plain.push(decode(part.body.data));
    else if (part.mimeType === 'text/html' && part.body?.data) html.push(decode(part.body.data));
  });
  const bodyText = (plain.length ? plain.join('\n\n') : htmlToText(html.join('\n'))).replace(/\r\n/g, '\n').trim().slice(0, MAX_BODY_CHARS);
  const from = parseAddresses(header(top, 'From'))[0] ?? { email: 'unknown@unknown' };
  // The later of Gmail's own time and the Date header: a backdated value never moves a recent email down the list
  const dates = [message.internalDate ? new Date(Number(message.internalDate)) : null, header(top, 'Date') ? new Date(header(top, 'Date')!) : null].filter((d): d is Date => !!d && !Number.isNaN(d.getTime()));
  // ...nor can a future-dated header keep one pinned to the top: never later than now
  const date = dates.length ? new Date(Math.min(Date.now(), Math.max(...dates.map((d) => d.getTime())))) : new Date();
  const ids = (value?: string) => (value?.match(/<[^<>\s]+>/g) ?? []).slice(-50);
  return {
    gmailId: message.id,
    gmailThreadId: message.threadId,
    labelIds: message.labelIds ?? [],
    messageIdHeader: ids(header(top, 'Message-ID') ?? header(top, 'Message-Id'))[0],
    inReplyTo: ids(header(top, 'In-Reply-To'))[0],
    references: ids(header(top, 'References')),
    from,
    replyTo: parseAddresses(header(top, 'Reply-To'))[0],
    to: parseAddresses(header(top, 'To')).slice(0, 50),
    cc: parseAddresses(header(top, 'Cc')).slice(0, 50),
    subject: (header(top, 'Subject') ?? '').slice(0, 500),
    snippet: (message.snippet ?? bodyText.slice(0, 200)).slice(0, 300),
    bodyText,
    receivedAt: Number.isNaN(date.getTime()) ? new Date() : date,
    attachments: attachments.slice(0, 30),
    senderVerified: senderIsVerified(headers(top, 'Authentication-Results'), from.email),
    bulk: !!header(top, 'List-Unsubscribe') || /\b(bulk|list|junk)\b/i.test(header(top, 'Precedence') ?? ''),
  };
}

/** Document numbers the app issues, such as PO-2026-00005 or MW-GRN-2026-00012 */
export const DOC_NUMBER = /\b(MW-GRN|PR|RFQ|PO|INV)-(\d{4})-(\d{5})\b/gi;

export function documentNumbers(text: string): string[] {
  return [...new Set([...text.matchAll(DOC_NUMBER)].map((m) => m[0].toUpperCase()))].slice(0, 10);
}
