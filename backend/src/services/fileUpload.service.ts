import express, { Request, Response } from 'express';
import { Types } from 'mongoose';
import { IStoredFile } from '../models/storedFile';
import { ApiError } from '../utils/ApiError';
import { GoogleError, gateway } from './googleGateway.service';
import { accessTokenFor, driveReady } from './integrations.service';
import { readDriveFile } from './driveStorage.service';

/**
 * Direct file uploads to the app's Google Drive folder, for any record that takes a document: vendor licences, PR
 * attachments, RFQ documents, quotes, POs, GRNs and invoices. A file comes as the raw request body (its type in
 * Content-Type, its name in X-File-Name), is checked, and is saved in a subfolder of the app's Drive folder.
 */

/** Vercel refuses request bodies over 4.5 MB, so files are capped a little below that */
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;

/** What may be uploaded, recognised by the file's first bytes and not only by what the browser says it is */
const TYPES: Record<string, { ext: string[]; sniff: (b: Buffer) => boolean }> = {
  'application/pdf': { ext: ['pdf'], sniff: (b) => b.subarray(0, 5).toString('latin1') === '%PDF-' },
  'image/png': { ext: ['png'], sniff: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  'image/jpeg': { ext: ['jpg', 'jpeg'], sniff: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'image/webp': { ext: ['webp'], sniff: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
};

/** The subfolders of "Pulse Save Documents" */
export const DRIVE_SUBFOLDERS = {
  vendorDocuments: 'Vendor Documents',
  prAttachments: 'PR Attachments',
  rfqDocuments: 'RFQ Documents',
  quotes: 'Vendor Quotes',
  poGrnInvoices: 'PO-GRN-Invoices',
} as const;
export type DriveSubfolder = (typeof DRIVE_SUBFOLDERS)[keyof typeof DRIVE_SUBFOLDERS];

/** Reads the raw file body on the upload routes only (everything else stays JSON) */
export const rawUpload = express.raw({ type: () => true, limit: MAX_UPLOAD_BYTES + 1024 });

export const NOT_CONNECTED = 'Google Drive is not connected, so files cannot be uploaded right now. Ask an administrator to connect it in Settings, or share a link instead.';

const safeName = (name: string) => name.replace(/[\\/:*?"<>|\r\n\t]+/g, '_').trim().slice(0, 150) || 'file';

/** The file in the request, checked: an allowed type that matches its contents, not empty, not over the limit. */
export function readUpload(req: Request): { name: string; mimeType: string; data: Buffer } {
  const data = req.body;
  if (!Buffer.isBuffer(data) || !data.length) throw ApiError.badRequest('Choose a file to upload');
  if (data.length > MAX_UPLOAD_BYTES) throw ApiError.unprocessable('The file is larger than 4 MB. Upload a smaller copy or share a link instead.');
  let name = 'file';
  try {
    name = safeName(decodeURIComponent(String(req.get('x-file-name') ?? 'file')));
  } catch {
    name = safeName(String(req.get('x-file-name') ?? 'file'));
  }
  const mimeType = String(req.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  const type = TYPES[mimeType];
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (!type || !type.ext.includes(ext)) throw ApiError.unprocessable('Only PDF, PNG, JPG and WEBP files can be uploaded');
  if (!type.sniff(data)) throw ApiError.unprocessable('The file does not look like the type its name says. Upload the original PDF or image.');
  return { name, mimeType, data };
}

/** Folder ids by parent and name, so each subfolder is looked up once per instance */
const folderCache = new Map<string, string>();

/** Saves the request's file in a Drive subfolder and returns what to store on the record. */
export async function storeUpload(req: Request, folder: DriveSubfolder, userId: string, prefix?: string): Promise<IStoredFile> {
  const file = readUpload(req);
  const drive = await driveReady();
  if (!drive) throw ApiError.unprocessable(NOT_CONNECTED);
  try {
    const token = await accessTokenFor('drive');
    const key = `${drive.folderId}:${folder}`;
    let folderId = folderCache.get(key);
    if (!folderId) {
      folderId = (await gateway().ensureFolder(token, folder, undefined, drive.folderId)).id;
      folderCache.set(key, folderId);
    }
    const name = prefix ? safeName(`${prefix} - ${file.name}`) : file.name;
    const { id } = await gateway().uploadFile(token, folderId, { name, mimeType: file.mimeType, data: file.data });
    return { _id: new Types.ObjectId(), driveFileId: id, name: file.name, mimeType: file.mimeType, size: file.data.length, uploadedBy: new Types.ObjectId(userId), uploadedAt: new Date() };
  } catch (err) {
    if (err instanceof GoogleError) {
      folderCache.clear();
      console.warn(`[drive] upload failed (${err.code})`);
      throw new ApiError(502, err.reauthRequired ? 'Google Drive needs to be reconnected in Settings before files can be uploaded.' : 'Google Drive did not accept the file. Try again in a moment.');
    }
    throw err;
  }
}

/** Sends a stored file as a download (the browser previews PDFs and images from it). Call only after the record's access check. */
export async function sendStoredFile(res: Response, files: IStoredFile[] | undefined, fileId: string) {
  const file = (files ?? []).find((f) => f._id.equals(Types.ObjectId.isValid(fileId) ? fileId : new Types.ObjectId()));
  if (!file) throw ApiError.notFound('File');
  try {
    const { data } = await readDriveFile(file.driveFileId);
    res.setHeader('Content-Type', file.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(data);
  } catch (err) {
    if (err instanceof GoogleError) throw new ApiError(502, err.code === 'http_404' ? 'This file is no longer in Google Drive.' : 'Could not fetch the file from Google Drive right now.');
    throw err;
  }
}
