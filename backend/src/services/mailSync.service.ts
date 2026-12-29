import { FilterQuery, Types } from 'mongoose';
import { env } from '../config/env';
import { EmailMessage, EmailMessageDocument, IEmailMessage } from '../models/EmailMessage';
import { IntegrationSettings } from '../models/IntegrationSettings';
import { MAX_DRIVE_ATTACHMENT, saveAttachmentToDrive } from './driveStorage.service';
import { GmailMessage, GoogleError, gateway } from './googleGateway.service';
import { accessTokenFor, driveReady, forgetAccessToken, loadSettings } from './integrations.service';
import { ClassifyInput, classifyMessage, paymentChangeAlert } from './mailClassify.service';
import { matchMessage } from './mailMatch.service';
import { ParsedMail, parseGmailMessage } from './mailParse';
import { afterImport, backfillInvoiceOcr, recheckWaitingDocuments } from './mailWorkflow.service';
import { drainOutbox } from './notify.service';

/** A sync run stops starting new work after this long, well inside a serverless function's limit. */
const RUN_BUDGET_MS = 8000;
/** An automatic sync (page open, polling, cron) is skipped if one finished this recently */
const AUTO_INTERVAL_MS = 30_000;
/** Even "Check now" waits this long between runs */
const MANUAL_INTERVAL_MS = 5000;
const LOCK_MS = 60_000;
/** Never imported. Gmail spam is imported (as Spam), so a real email Gmail got wrong is not lost. */
const SKIP_LABELS = ['SENT', 'DRAFT', 'TRASH', 'CHAT'];
/** The first sync's search: every folder (spam included) except the skipped ones */
export const initialQuery = (days: number) => `newer_than:${days}d in:anywhere -in:sent -in:drafts -in:trash -in:chats`;

export interface SyncResult {
  status: 'synced' | 'skipped' | 'locked' | 'not_connected' | 'reconnect' | 'failed';
  saved: number;
  /** More new mail is waiting; the next run continues */
  more: boolean;
  lastSyncAt: Date | null;
}

const LINKED = { $or: [{ 'links.vendor': { $ne: null } }, { 'links.purchaseOrder': { $ne: null } }, { 'links.rfq': { $ne: null } }, { 'links.purchaseRequisition': { $ne: null } }, { 'links.invoice': { $ne: null } }] };

export const classifyInputOf = (mail: Pick<ParsedMail, 'from' | 'subject' | 'bodyText' | 'labelIds' | 'bulk'> & { attachments: { filename: string }[] }, senderType: string, linked: boolean): ClassifyInput => ({
  fromEmail: mail.from.email,
  fromName: mail.from.name,
  subject: mail.subject,
  bodyText: mail.bodyText,
  attachmentNames: mail.attachments.map((a) => a.filename),
  senderType,
  bulk: mail.bulk,
  labelIds: mail.labelIds,
  linked,
});

/** Links, category and suggestions for a message, as the rules (and Gemini, when allowed) see it. */
async function sortMessage(mail: ParsedMail, allowGemini: boolean) {
  const settings = await loadSettings();
  const match = await matchMessage(mail, settings.knownAddresses);
  const linked = Object.values(match.links).some(Boolean);
  const classification = await classifyMessage(classifyInputOf(mail, match.senderType, linked), { allowGemini });
  const linkedIds = new Set(Object.values(match.links).filter(Boolean).map(String));
  const suggestions = [...match.suggestions, ...classification.suggestions].filter((s, i, all) => !linkedIds.has(String(s.id)) && all.findIndex((o) => String(o.id) === String(s.id)) === i);
  return { match, classification, suggestions };
}

/** The stored fields for a sorted message */
const sortedFields = ({ match, classification, suggestions }: Awaited<ReturnType<typeof sortMessage>>) => ({
  senderType: match.senderType,
  links: match.links,
  matchMethod: match.method,
  suggestions,
  category: classification.category,
  categorySource: classification.source,
  classifyPending: classification.pending,
  summary: classification.summary,
});

/** What mirroring Gmail's folder does to a saved message */
export type FolderAction = 'move-to-spam' | 'take-out-of-spam' | 're-sort';

/**
 * How a saved message should change, given whether Gmail has it in Spam now. Gmail's folder is the source of truth for
 * Spam, mirrored only when it changes (so a category a person chose afterwards is not undone), plus a one-time fix for
 * mail the rules or Gemini filed as Spam before Spam became Gmail's call.
 */
export function folderAction(message: Pick<EmailMessageDocument, 'gmailSpam' | 'category' | 'categorySource'>, inSpam: boolean): FolderAction | null {
  // Older mail has no record of its folder: only Gmail's own spam verdicts were imported from Spam.
  const wasSpam = message.gmailSpam ?? message.categorySource === 'gmail';
  if (inSpam && !wasSpam) return 'move-to-spam';
  if (!inSpam && wasSpam) return 'take-out-of-spam';
  if (!inSpam && message.category === 'SPAM' && (message.categorySource === 'rules' || message.categorySource === 'gemini')) return 're-sort';
  return null;
}

/**
 * Sorts a saved message again from Gmail's copy, as if it had just arrived. Links already on it (some added by hand)
 * are kept; matching only fills the empty ones. `only` guards the update, so a category someone set meanwhile wins.
 */
async function resortFromGmail(token: string, message: EmailMessageDocument, raw: GmailMessage, only: FilterQuery<IEmailMessage>, allowGemini: boolean): Promise<boolean> {
  const { links, matchMethod, suggestions, ...rest } = sortedFields(await sortMessage(parseGmailMessage(raw), allowGemini));
  const current = (message.links ?? {}) as Record<string, unknown>;
  const set: Record<string, unknown> = { ...rest, gmailSpam: false };
  for (const [kind, id] of Object.entries(links)) if (id && !current[kind]) set[`links.${kind}`] = id;
  if (!message.matchMethod && matchMethod) set.matchMethod = matchMethod;
  const known = new Set(message.suggestions.map((s) => String(s.id)));
  const result = await EmailMessage.updateOne({ _id: message._id, ...only }, { $set: set, $push: { suggestions: { $each: suggestions.filter((s) => !known.has(String(s.id))) } } });
  // Out of Spam, it is treated like new mail: an approval reply or a document is acted on now
  const fresh = result.modifiedCount > 0 ? await EmailMessage.findById(message._id) : null;
  if (fresh && fresh.category !== 'SPAM') await afterImport(fresh);
  return result.modifiedCount > 0;
}

/**
 * Mirrors a Gmail folder move on a saved message. Into Spam: filed as Spam unless a person chose its category (links
 * are kept: they were confirmed by a person or a verified sender). Out of Spam: sorted again if it was Gmail's spam.
 * `raw` is Gmail's copy when the caller has it. Returns whether the message changed.
 */
export async function applyFolderAction(token: string, message: EmailMessageDocument, action: FolderAction, allowGemini: boolean, raw?: GmailMessage): Promise<boolean> {
  if (action === 'move-to-spam') {
    const filed = await EmailMessage.updateOne(
      { _id: message._id, categorySource: { $ne: 'manual' } },
      { $set: { gmailSpam: true, category: 'SPAM', categorySource: 'gmail', classifyPending: false } },
    );
    if (filed.modifiedCount) return true;
    return (await EmailMessage.updateOne({ _id: message._id }, { $set: { gmailSpam: true } })).modifiedCount > 0;
  }
  const copy = raw ?? (await gateway().getMessage(token, message.gmailId!));
  const labels = copy.labelIds ?? [];
  // Moved again since it was listed, or deleted in Gmail: left for the next look.
  if (labels.includes('SPAM') || labels.some((l) => SKIP_LABELS.includes(l))) return false;
  if (action === 're-sort') return resortFromGmail(token, message, copy, { category: 'SPAM', categorySource: { $in: ['rules', 'gemini'] } }, allowGemini);
  if (message.categorySource === 'gmail' && (await resortFromGmail(token, message, copy, { categorySource: 'gmail' }, allowGemini))) return true;
  return (await EmailMessage.updateOne({ _id: message._id }, { $set: { gmailSpam: false } })).modifiedCount > 0;
}

/**
 * Saves one Gmail message, linked and sorted. Returns null if it is not inbound mail or is already saved.
 * Mail in Gmail's spam folder is saved as Spam, unlinked (so it shows on no record) and without asking Gemini;
 * moving it out of Spam in Gmail, or re-filing it here, brings it back. Once saved, a reply may approve a requisition
 * and a document may be attached to its purchase order (mailWorkflow.service.ts).
 */
export async function importMessage(token: string, gmailId: string, allowGemini: boolean, notBefore?: Date | null): Promise<EmailMessageDocument | null> {
  const raw = await gateway().getMessage(token, gmailId);
  if ((raw.labelIds ?? []).some((l) => SKIP_LABELS.includes(l))) return null;
  const mail = parseGmailMessage(raw);
  // Added since the saved history position, so it arrived after it, whatever date it carries
  if (notBefore && mail.receivedAt < notBefore) mail.receivedAt = notBefore;
  const inSpam = (raw.labelIds ?? []).includes('SPAM');
  const sorting = inSpam
    ? {
        senderType: (await matchMessage(mail, (await loadSettings()).knownAddresses)).senderType,
        links: {},
        matchMethod: undefined,
        suggestions: [],
        category: 'SPAM' as const,
        categorySource: 'gmail' as const,
        classifyPending: false,
        summary: undefined,
      }
    : sortedFields(await sortMessage(mail, allowGemini));
  let saved: EmailMessageDocument;
  try {
    saved = await EmailMessage.create({
      ...sorting,
      gmailSpam: inSpam,
      paymentAlert: paymentChangeAlert(mail),
      direction: 'IN',
      gmailId: mail.gmailId,
      gmailThreadId: mail.gmailThreadId,
      messageIdHeader: mail.messageIdHeader,
      inReplyTo: mail.inReplyTo,
      references: mail.references,
      from: mail.from,
      to: mail.to,
      cc: mail.cc,
      subject: mail.subject,
      snippet: mail.snippet,
      bodyText: mail.bodyText,
      receivedAt: mail.receivedAt,
      attachments: mail.attachments,
      senderVerified: mail.senderVerified,
    });
  } catch (err) {
    // Another instance saved it first.
    if ((err as { code?: number }).code === 11000) return null;
    throw err;
  }
  // An approver's "Approved" reply, or a PO, GRN or invoice document for a purchase order. Never for Spam.
  if (!inSpam) await afterImport(saved);
  return saved;
}

export interface CatchUpItem {
  gmailId: string;
  date: string;
  from: string;
  subject: string;
  action: 'import' | 'import-as-spam' | FolderAction;
  done?: boolean;
}

/** Every Gmail id a search finds, up to 1,000 */
async function searchIds(token: string, query: string, deadline: number) {
  const ids: string[] = [];
  let page: string | undefined;
  for (let n = 0; n < 10; n++) {
    const result = await gateway().listMessages(token, query, 100, page);
    ids.push(...result.ids);
    page = result.nextPageToken;
    if (!page || Date.now() > deadline) break;
  }
  return ids;
}

/**
 * Brings the last `days` days of received mail in line with Gmail: mail no sync has saved (skipped by an older
 * version, or missed while Gmail's change history had run out), folder moves the sync did not hear of, and mail the
 * rules or Gemini once filed as Spam although Gmail has it in the Inbox. Lists what it would do; with `apply` it does
 * it. Safe to repeat: nothing is saved twice. The daily cron runs it with a deadline; a later run finishes the rest.
 */
export async function catchUpMail(opts: { days: number; apply: boolean; deadline?: number }): Promise<CatchUpItem[]> {
  const deadline = opts.deadline ?? Infinity;
  const token = await accessTokenFor('gmail');
  const ids = await searchIds(token, initialQuery(opts.days), deadline);
  const spam = new Set(await searchIds(token, `newer_than:${opts.days}d in:spam`, deadline));
  const listed = new Set([...ids, ...spam]);
  const items: CatchUpItem[] = [];
  const saved = await EmailMessage.find({ direction: 'IN', gmailId: { $in: [...listed] } });
  const known = new Set(saved.map((m) => m.gmailId));
  // Folder fixes first: they need no Gmail call unless the message is sorted again.
  for (const message of saved) {
    if (Date.now() > deadline) return items;
    const action = folderAction(message, spam.has(message.gmailId!));
    if (!action) continue;
    const item: CatchUpItem = { gmailId: message.gmailId!, date: message.receivedAt.toISOString(), from: message.from.email, subject: message.subject, action };
    if (opts.apply) {
      try {
        item.done = await applyFolderAction(token, message, action, Date.now() + 3000 < deadline);
      } catch (err) {
        if (!(err instanceof GoogleError && err.code === 'http_404')) throw err;
        item.done = false;
      }
    }
    items.push(item);
  }
  for (const id of [...listed].filter((x) => !known.has(x))) {
    if (Date.now() > deadline) return items;
    let raw: GmailMessage;
    try {
      raw = await gateway().getMessage(token, id);
    } catch (err) {
      if (err instanceof GoogleError && err.code === 'http_404') continue;
      throw err;
    }
    const labels = raw.labelIds ?? [];
    if (labels.some((l) => SKIP_LABELS.includes(l))) continue;
    const mail = parseGmailMessage(raw);
    const item: CatchUpItem = { gmailId: id, date: mail.receivedAt.toISOString(), from: mail.from.email, subject: mail.subject, action: labels.includes('SPAM') ? 'import-as-spam' : 'import' };
    if (opts.apply) item.done = !!(await importMessage(token, id, Date.now() + 3000 < deadline));
    items.push(item);
  }
  return items;
}

/** New message ids since the last complete sync, and the position to record once they are all saved. */
async function newMessageIds(token: string, historyId: string | undefined, deadline: number): Promise<{ ids: string[]; relabelled: string[]; nextHistoryId: string; complete: boolean; fromHistory: boolean }> {
  if (historyId) {
    try {
      const ids: string[] = [];
      const relabelled: string[] = [];
      let page: string | undefined;
      let latest = historyId;
      for (let n = 0; n < 5; n++) {
        const result = await gateway().listHistory(token, historyId, page);
        ids.push(...result.ids);
        relabelled.push(...(result.relabelled ?? []));
        latest = result.historyId;
        page = result.nextPageToken;
        if (!page || Date.now() > deadline) break;
      }
      return { ids: [...new Set(ids)], relabelled: [...new Set(relabelled)], nextHistoryId: latest, complete: !page, fromHistory: true };
    } catch (err) {
      // The saved position is too old for Gmail to answer: start again from the initial window.
      if (!(err instanceof GoogleError && err.code === 'history_expired')) throw err;
    }
  }
  const { historyId: baseline } = await gateway().gmailProfile(token);
  const query = initialQuery(env.mailSyncInitialDays);
  const ids: string[] = [];
  let page: string | undefined;
  for (let n = 0; n < 5; n++) {
    const result = await gateway().listMessages(token, query, 100, page);
    ids.push(...result.ids);
    page = result.nextPageToken;
    if (!page || Date.now() > deadline) break;
  }
  // A fresh start sees new messages in their current folder; moves of saved ones wait for the daily catch-up.
  return { ids, relabelled: [], nextHistoryId: baseline, complete: !page, fromHistory: false };
}

/** Copies attachments of linked mail into Drive, a few per run. Ones that are too large are marked and left in Gmail. */
async function saveLinkedAttachments(deadline: number) {
  if (!(await driveReady())) return;
  const pending = await EmailMessage.find({ direction: 'IN', ...LINKED, attachments: { $elemMatch: { driveFileId: { $exists: false }, driveSkipped: { $exists: false } } } })
    .sort({ receivedAt: -1 })
    .limit(5);
  for (const message of pending) {
    for (const attachment of message.attachments.filter((a) => !a.driveFileId && !a.driveSkipped)) {
      if (Date.now() > deadline) return;
      if (attachment.size > MAX_DRIVE_ATTACHMENT || !attachment.gmailAttachmentId) {
        await EmailMessage.updateOne({ _id: message._id, 'attachments._id': attachment._id }, { $set: { 'attachments.$.driveSkipped': attachment.gmailAttachmentId ? 'too_large' : 'not_available' } });
        continue;
      }
      try {
        await saveAttachmentToDrive(message.id, attachment._id.toString());
      } catch (err) {
        console.warn(`[mail] attachment not saved to Drive (${err instanceof GoogleError ? err.code : 'error'})`);
        return;
      }
    }
  }
}

/** Asks Gemini again about messages it could not classify during an earlier run. One retry each. */
async function retryClassification(deadline: number, skip: Types.ObjectId[]) {
  // Not the ones this run just saved: their retry belongs to a later run.
  const pending = await EmailMessage.find({ direction: 'IN', classifyPending: true, _id: { $nin: skip } }).sort({ receivedAt: -1 }).limit(5);
  for (const message of pending) {
    if (Date.now() + 3000 > deadline) return;
    await reclassify(message, true);
  }
}

/** Sorts a saved message again (the Re-classify button, or a retry). A category a person chose is replaced only when they ask. */
export async function reclassify(message: EmailMessageDocument, allowGemini: boolean) {
  const linked = Object.values(message.links ?? {}).some(Boolean);
  const result = await classifyMessage(
    classifyInputOf({ from: message.from, subject: message.subject, bodyText: message.bodyText, labelIds: [], bulk: false, attachments: message.attachments }, message.senderType, linked),
    { allowGemini },
  );
  const linkedIds = new Set(Object.values(message.links ?? {}).filter(Boolean).map(String));
  const existing = new Set(message.suggestions.map((s) => String(s.id)));
  const added = result.suggestions.filter((s) => !linkedIds.has(String(s.id)) && !existing.has(String(s.id)));
  message.category = result.category;
  message.categorySource = result.source;
  message.classifyPending = false;
  if (result.summary) message.summary = result.summary;
  message.suggestions.push(...added);
  await message.save();
  return message;
}

/**
 * One bounded sync run: new mail since the last complete run, then attachments and retries while time
 * allows, then any queued outgoing mail. Only one instance runs at a time (a lock in the database that
 * expires by itself), and an automatic run is skipped if one finished in the last 30 seconds.
 */
export async function syncMailbox(opts: { force?: boolean } = {}): Promise<SyncResult> {
  const settings = await loadSettings();
  const last = settings.gmailLastSyncAt ?? null;
  if (!settings.gmailConnectedAt) return { status: 'not_connected', saved: 0, more: false, lastSyncAt: last };
  if (settings.gmailNeedsReconnect) return { status: 'reconnect', saved: 0, more: false, lastSyncAt: last };
  const since = last ? Date.now() - last.getTime() : Infinity;
  if (since < (opts.force ? MANUAL_INTERVAL_MS : AUTO_INTERVAL_MS)) return { status: 'skipped', saved: 0, more: false, lastSyncAt: last };

  const now = new Date();
  const locked = await IntegrationSettings.findOneAndUpdate(
    { key: 'default', $or: [{ gmailSyncLockUntil: { $exists: false } }, { gmailSyncLockUntil: null }, { gmailSyncLockUntil: { $lt: now } }] },
    { $set: { gmailSyncLockUntil: new Date(now.getTime() + LOCK_MS) } },
  );
  if (!locked) return { status: 'locked', saved: 0, more: false, lastSyncAt: last };

  const deadline = Date.now() + RUN_BUDGET_MS;
  let saved = 0;
  let more = false;
  const imported: Types.ObjectId[] = [];
  try {
    const token = await accessTokenFor('gmail');
    const { ids, relabelled, nextHistoryId, complete, fromHistory } = await newMessageIds(token, settings.gmailHistoryId, deadline);
    const notBefore = fromHistory ? settings.gmailHistoryAt ?? null : null;
    // Saved mail moved into or out of Spam in Gmail follows it here.
    if (relabelled.length) {
      for (const message of await EmailMessage.find({ gmailId: { $in: relabelled }, direction: 'IN' })) {
        if (Date.now() > deadline) break;
        try {
          const raw = await gateway().getMessage(token, message.gmailId!);
          if ((raw.labelIds ?? []).some((l) => SKIP_LABELS.includes(l))) continue;
          const action = folderAction(message, (raw.labelIds ?? []).includes('SPAM'));
          if (action) await applyFolderAction(token, message, action, Date.now() + 3000 < deadline, raw);
        } catch (err) {
          if (!(err instanceof GoogleError && err.code === 'http_404')) throw err;
        }
      }
    }
    const known = new Set(await EmailMessage.find({ gmailId: { $in: ids } }).distinct('gmailId'));
    const fresh = ids.filter((id) => !known.has(id));
    const batch = fresh.slice(0, env.mailSyncMaxMessages);
    let processed = 0;
    for (const id of batch) {
      if (Date.now() > deadline) break;
      try {
        const message = await importMessage(token, id, Date.now() + 3000 < deadline, notBefore);
        if (message) {
          saved++;
          imported.push(message._id);
        }
      } catch (err) {
        // A message deleted since it was listed is simply skipped; anything else ends this run, to retry later.
        if (!(err instanceof GoogleError && err.code === 'http_404')) throw err;
      }
      processed++;
    }
    more = !complete || processed < fresh.length;
    const finished = new Date();
    await IntegrationSettings.updateOne(
      { key: 'default' },
      {
        $set: { gmailLastSyncAt: finished, gmailLastCheckedAt: finished, gmailNeedsReconnect: false, ...(!more && { gmailHistoryId: nextHistoryId, gmailHistoryAt: now }) },
        $unset: { gmailLastSyncError: '' },
      },
    );
    await saveLinkedAttachments(deadline);
    if (Date.now() < deadline) await recheckWaitingDocuments({ limit: 10 }).catch(() => 0);
    // Emailed invoices not yet read by OCR: two at most, and only while a whole read fits in this run
    await backfillInvoiceOcr({ limit: 2, deadline }).catch(() => 0);
    await retryClassification(deadline, imported);
    await drainOutbox(deadline);
    return { status: 'synced', saved, more, lastSyncAt: finished };
  } catch (err) {
    const code = err instanceof GoogleError ? err.code : 'error';
    if (code === 'http_401') forgetAccessToken('gmail');
    console.warn(`[mail] sync failed (${code})`);
    await IntegrationSettings.updateOne({ key: 'default' }, { $set: { gmailLastSyncError: code, ...(err instanceof GoogleError && err.reauthRequired && { gmailNeedsReconnect: true }) } });
    return { status: err instanceof GoogleError && err.reauthRequired ? 'reconnect' : 'failed', saved, more: true, lastSyncAt: last };
  } finally {
    await IntegrationSettings.updateOne({ key: 'default' }, { $unset: { gmailSyncLockUntil: '' } });
  }
}
