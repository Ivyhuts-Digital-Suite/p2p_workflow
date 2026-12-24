import { Schema, Types } from 'mongoose';

/**
 * A file uploaded to the app's Google Drive folder and attached to a record (a vendor licence, a PR, an RFQ, a quote,
 * a PO, a GRN or an invoice). Only its Drive id and details are kept; the bytes are streamed from Drive through the
 * record's own access check, so the Drive file itself stays private.
 */
export interface IStoredFile {
  _id: Types.ObjectId;
  driveFileId: string;
  name: string;
  mimeType: string;
  size: number;
  uploadedBy?: Types.ObjectId | null;
  uploadedAt: Date;
}

export const storedFileSchema = new Schema<IStoredFile>({
  driveFileId: { type: String, required: true },
  name: { type: String, required: true },
  mimeType: { type: String, required: true },
  size: { type: Number, required: true },
  uploadedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  uploadedAt: { type: Date, default: Date.now },
}, {
  // Files are opened through the API, never from Drive directly, so the Drive id is not sent out
  toJSON: { transform: (_doc, ret) => { delete (ret as { driveFileId?: string }).driveFileId; return ret; } },
});

/** Drops the Drive id from a record's JSON: files are opened through the API, never from Drive directly. */
export const storedFileView = (f: IStoredFile) => ({ _id: f._id, name: f.name, mimeType: f.mimeType, size: f.size, uploadedAt: f.uploadedAt });
