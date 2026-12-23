import { Types } from 'mongoose';
import { env } from '../config/env';
import { EmailMessage, EmailMessageDocument } from '../models/EmailMessage';
import { IntegrationSettings } from '../models/IntegrationSettings';
import { MAX_DRIVE_ATTACHMENT, saveAttachmentToDrive } from './driveStorage.service';
import { GoogleError, gateway } from './googleGateway.service';
import { accessTokenFor, driveReady, forgetAccessToken, loadSettings } from './integrations.service';
import { ClassifyInput, classifyMessage } from './mailClassify.service';
import { matchMessage } from './mailMatch.service';
import { ParsedMail, parseGmailMessage } from './mailParse';
import { drainOutbox } from './notify.service';

/** A sync run stops starting new work after this long, well inside a serverless function's limit. */
const RUN_BUDGET_MS = 8000;
/** An automatic sync (page open, polling, cron) is skipped if one finished this recently */
const AUTO_INTERVAL_MS = 30_000;
/** Even "Check now" waits this long between runs */
const MANUAL_INTERVAL_MS = 5000;
const LOCK_MS = 60_000;
const SKIP_LABELS = ['SENT', 'DRAFT', 'SPAM', 'TRASH', 'CHAT'];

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

/** Saves one Gmail message, linked and sorted. Returns null if it is not inbound mail or is already saved. */
async function importMessage(token: string, gmailId: string, allowGemini: boolean): Promise<EmailMessageDocument | null> {
  const raw = await gateway().getMessage(token, gmailId);
  if ((raw.labelIds ?? []).some((l) => SKIP_LABELS.includes(l))) return null;
  const mail = parseGmailMessage(raw);
  const settings = await loadSettings();
  const match = await matchMessage(mail, settings.knownAddresses);
  const linked = Object.values(match.links).some(Boolean);
  const classification = await classifyMessage(classifyInputOf(mail, match.senderType, linked), { allowGemini });
  const linkedIds = new Set(Object.values(match.links).filter(Boolean).map(String));
  const suggestions = [...match.suggestions, ...classification.suggestions].filter((s, i, all) => !linkedIds.has(String(s.id)) && all.findIndex((o) => String(o.id) === String(s.id)) === i);
  try {
    return await EmailMessage.create({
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
      senderType: match.senderType,
      links: match.links,
      matchMethod: match.method,
      suggestions,
      category: classification.category,
      categorySource: classification.source,
      classifyPending: classification.pending,
      summary: classification.summary,
    });
  } catch (err) {
    // Another instance saved it first.
    if ((err as { code?: number }).code === 11000) return null;
    throw err;
  }
}

/** New message ids since the last complete sync, and the position to record once they are all saved. */
async function newMessageIds(token: string, historyId: string | undefined, deadline: number): Promise<{ ids: string[]; nextHistoryId: string; complete: boolean }> {
  if (historyId) {
    try {
      const ids: string[] = [];
      let page: string | undefined;
      let latest = historyId;
      for (let n = 0; n < 5; n++) {
        const result = await gateway().listHistory(token, historyId, page);
        ids.push(...result.ids);
        latest = result.historyId;
        page = result.nextPageToken;
        if (!page || Date.now() > deadline) break;
      }
      return { ids: [...new Set(ids)], nextHistoryId: latest, complete: !page };
    } catch (err) {
      // The saved position is too old for Gmail to answer: start again from the initial window.
      if (!(err instanceof GoogleError && err.code === 'history_expired')) throw err;
    }
  }
  const { historyId: baseline } = await gateway().gmailProfile(token);
  const query = `newer_than:${env.mailSyncInitialDays}d -in:sent -in:drafts -in:spam -in:trash -in:chats`;
  const ids: string[] = [];
  let page: string | undefined;
  for (let n = 0; n < 5; n++) {
    const result = await gateway().listMessages(token, query, 100, page);
    ids.push(...result.ids);
    page = result.nextPageToken;
    if (!page || Date.now() > deadline) break;
  }
  return { ids, nextHistoryId: baseline, complete: !page };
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
    const { ids, nextHistoryId, complete } = await newMessageIds(token, settings.gmailHistoryId, deadline);
    const known = new Set(await EmailMessage.find({ gmailId: { $in: ids } }).distinct('gmailId'));
    const fresh = ids.filter((id) => !known.has(id));
    const batch = fresh.slice(0, env.mailSyncMaxMessages);
    let processed = 0;
    for (const id of batch) {
      if (Date.now() > deadline) break;
      try {
        const message = await importMessage(token, id, Date.now() + 3000 < deadline);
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
        $set: { gmailLastSyncAt: finished, gmailLastCheckedAt: finished, gmailNeedsReconnect: false, ...(!more && { gmailHistoryId: nextHistoryId }) },
        $unset: { gmailLastSyncError: '' },
      },
    );
    await saveLinkedAttachments(deadline);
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
