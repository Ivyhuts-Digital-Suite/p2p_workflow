import { Types } from 'mongoose';
import { EmailMessage } from '../models/EmailMessage';
import { GoodsReceipt, IGrnPhotoFile } from '../models/GoodsReceipt';
import { ApiError } from '../utils/ApiError';
import { GoogleError, gateway } from './googleGateway.service';
import { accessTokenFor, driveReady } from './integrations.service';

/** Largest email attachment copied to Drive. Gmail's own limit is 25 MB. */
export const MAX_DRIVE_ATTACHMENT = 15 * 1024 * 1024;

const DATA_URL = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/;
const EXTENSION: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

/** A safe file name for Drive: no path characters, a sensible length. */
const safeName = (name: string) => name.replace(/[\\/:*?"<>|\r\n\t]+/g, '_').slice(0, 180) || 'file';

async function upload(name: string, mimeType: string, data: Buffer): Promise<string> {
  const drive = await driveReady();
  if (!drive) throw new GoogleError('not_connected');
  const token = await accessTokenFor('drive');
  const { id } = await gateway().uploadFile(token, drive.folderId, { name: safeName(name), mimeType, data });
  return id;
}

/** Streams a file the app saved in Drive. Only ever called after the caller's own access check. */
export async function readDriveFile(fileId: string): Promise<{ data: Buffer; mimeType: string }> {
  const token = await accessTokenFor('drive');
  return gateway().downloadFile(token, fileId);
}

/**
 * Moves one GRN's stored photos into Drive. The database is changed in a single update, and only if the
 * photos are still the ones uploaded, so a second run (or two at once) never loses or doubles a photo.
 * Returns how many moved. Any Drive failure leaves the GRN exactly as it was.
 */
export async function moveGrnPhotosToDrive(grnId: Types.ObjectId | string): Promise<number> {
  const grn = await GoodsReceipt.findById(grnId).select('grnNumber photos photoFiles');
  if (!grn || !grn.photos.length) return 0;
  const originals = [...grn.photos];
  const files: IGrnPhotoFile[] = [];
  for (const [index, photo] of originals.entries()) {
    const match = photo.match(DATA_URL);
    if (!match) return 0;
    const data = Buffer.from(match[2], 'base64');
    const name = `${grn.grnNumber}-photo-${grn.photoFiles.length + index + 1}.${EXTENSION[match[1]]}`;
    files.push({ driveFileId: await upload(name, match[1], data), name, mimeType: match[1], size: data.length, savedAt: new Date() });
  }
  const moved = await GoodsReceipt.updateOne({ _id: grn._id, photos: originals }, { $set: { photos: [] }, $push: { photoFiles: { $each: files } } });
  return moved.modifiedCount ? files.length : 0;
}

/** Moves the stored photos of up to `limit` GRNs to Drive, oldest first. Safe to run again until nothing is left. */
export async function migrateGrnPhotos(limit = 10, deadline = Date.now() + 20_000): Promise<{ grns: number; photos: number; remaining: number; failed: number }> {
  if (!(await driveReady())) throw ApiError.unprocessable('Connect Google Drive in Settings first');
  const candidates = await GoodsReceipt.find({ 'photos.0': { $exists: true } }).sort({ createdAt: 1 }).limit(limit).select('_id');
  let grns = 0;
  let photos = 0;
  let failed = 0;
  for (const { _id } of candidates) {
    if (Date.now() > deadline) break;
    try {
      const n = await moveGrnPhotosToDrive(_id);
      if (n) {
        grns++;
        photos += n;
      }
    } catch (err) {
      failed++;
      console.warn(`[drive] GRN photo move failed (${err instanceof GoogleError ? err.code : 'error'})`);
      if (err instanceof GoogleError && (err.reauthRequired || err.code === 'not_connected')) break;
    }
  }
  const remaining = await GoodsReceipt.countDocuments({ 'photos.0': { $exists: true } });
  return { grns, photos, remaining, failed };
}

/**
 * Copies one email attachment from Gmail to Drive and records only the Drive id. Saving the same
 * attachment twice keeps the first copy.
 */
export async function saveAttachmentToDrive(messageId: string, attachmentId: string): Promise<{ driveFileId: string }> {
  const message = await EmailMessage.findById(messageId);
  if (!message) throw ApiError.notFound('Email');
  const attachment = message.attachments.find((a) => a._id.equals(attachmentId));
  if (!attachment) throw ApiError.notFound('Attachment');
  if (attachment.driveFileId) return { driveFileId: attachment.driveFileId };
  if (!message.gmailId || !attachment.gmailAttachmentId) throw ApiError.unprocessable('This attachment cannot be fetched from Gmail');
  if (attachment.size > MAX_DRIVE_ATTACHMENT) throw ApiError.unprocessable('This attachment is larger than 15 MB. Open it in Gmail instead.');
  if (!(await driveReady())) throw ApiError.unprocessable('Connect Google Drive in Settings first');

  const gmailToken = await accessTokenFor('gmail');
  const data = await gateway().getAttachment(gmailToken, message.gmailId, attachment.gmailAttachmentId);
  const driveFileId = await upload(attachment.filename, attachment.mimeType, data);
  const saved = await EmailMessage.findOneAndUpdate(
    { _id: message._id, attachments: { $elemMatch: { _id: attachment._id, driveFileId: { $exists: false } } } },
    { $set: { 'attachments.$.driveFileId': driveFileId, 'attachments.$.driveSavedAt': new Date() }, $unset: { 'attachments.$.driveSkipped': '' } },
    { new: true },
  );
  if (!saved) {
    const current = await EmailMessage.findById(message._id);
    return { driveFileId: current?.attachments.find((a) => a._id.equals(attachmentId))?.driveFileId ?? driveFileId };
  }
  return { driveFileId };
}
