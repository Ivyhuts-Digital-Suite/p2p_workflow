import { HydratedDocument, Schema, Types, model } from 'mongoose';
import { IStoredFile, storedFileSchema } from './storedFile';
import { GRN_QUALITY_STATUS, GRN_STATUS, GrnQualityStatus, GrnStatus, enumValues } from '../constants/status';

export interface IGrnItem {
  _id: Types.ObjectId;
  poItem: Types.ObjectId;
  /** Product title, shown as "title x quantity". Optional: older lines have none and show the description. */
  title?: string;
  description: string;
  orderedQty: number;
  receivedQty: number;
  acceptedQty: number;
  rejectedQty: number;
  rejectionReason?: string;
  /** Outcome of the physical quality / damage inspection */
  qualityStatus: GrnQualityStatus;
  /** Quantity still missing against the PO after this delivery */
  shortageQty: number;
  shortageReason?: string;
  batchNumber?: string;
  expiryDate?: Date;
  serialNumbers: string[];
  /** Only on GRNs from when QC was a separate step. Otherwise the Store's acceptedQty is what counts as released. */
  qcReleasedQty?: number;
  /** Only on GRNs from when QC was a separate step: accepted at the dock, then rejected by QC */
  qcRejectedQty: number;
  /** Rejected goods already sent back on a return note */
  returnedQty: number;
}

export interface IGoodsReceipt {
  grnNumber: string;
  purchaseOrder: Types.ObjectId;
  vendor: Types.ObjectId;
  warehouse: string;
  /** Vendor's invoice / delivery challan number from the shipment paperwork */
  deliveryNoteNumber?: string;
  /** Physical box / carton count at the dock */
  physicalCheck?: { boxesExpected: number; boxesCounted: number };
  items: IGrnItem[];
  status: GrnStatus;
  qcRemarks?: string;
  /** Optional photos of the delivered goods, packaging or delivery challan, as image data URLs. Kept when Drive is not connected. */
  photos: string[];
  /** Photos saved in the app's Drive folder instead: only their Drive id and details are kept here */
  photoFiles: IGrnPhotoFile[];
  receivedBy: Types.ObjectId;
  receivedAt: Date;
  /** Documents uploaded to Google Drive for this record (see models/storedFile.ts) */
  files: IStoredFile[];
}

export interface IGrnPhotoFile {
  driveFileId: string;
  name: string;
  mimeType: string;
  size: number;
  savedAt: Date;
}

export type GoodsReceiptDocument = HydratedDocument<IGoodsReceipt>;

const grnItemSchema = new Schema<IGrnItem>({
  poItem: { type: Schema.Types.ObjectId, required: true },
  title: String,
  description: { type: String, required: true },
  orderedQty: { type: Number, required: true },
  receivedQty: { type: Number, required: true, min: 0 },
  acceptedQty: { type: Number, required: true, min: 0 },
  rejectedQty: { type: Number, default: 0, min: 0 },
  rejectionReason: String,
  qualityStatus: { type: String, enum: enumValues(GRN_QUALITY_STATUS), default: GRN_QUALITY_STATUS.PASSED },
  shortageQty: { type: Number, default: 0, min: 0 },
  shortageReason: String,
  batchNumber: String,
  expiryDate: Date,
  serialNumbers: { type: [String], default: [] },
  qcReleasedQty: Number,
  qcRejectedQty: { type: Number, default: 0, min: 0 },
  returnedQty: { type: Number, default: 0, min: 0 },
});

const grnSchema = new Schema<IGoodsReceipt>(
  {
    grnNumber: { type: String, required: true, unique: true },
    purchaseOrder: { type: Schema.Types.ObjectId, ref: 'PurchaseOrder', required: true, index: true },
    vendor: { type: Schema.Types.ObjectId, ref: 'Vendor', required: true },
    warehouse: { type: String, required: true },
    deliveryNoteNumber: String,
    physicalCheck: { boxesExpected: Number, boxesCounted: Number },
    items: [grnItemSchema],
    status: { type: String, enum: enumValues(GRN_STATUS), required: true },
    qcRemarks: String,
    photos: { type: [String], default: [] },
    photoFiles: {
      type: [{ _id: false, driveFileId: { type: String, required: true }, name: String, mimeType: String, size: Number, savedAt: Date }],
      default: [],
    },
    receivedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    receivedAt: { type: Date, default: Date.now },
    files: { type: [storedFileSchema], default: [] },
  },
  {
    timestamps: true,
    toJSON: {
      // The page keeps reading one list of image sources: stored images first, then a link per Drive photo,
      // which the API streams to signed-in users with access. The Drive id never leaves the server.
      transform(_doc, ret: Record<string, unknown>) {
        const files = (ret.photoFiles as IGrnPhotoFile[] | undefined) ?? [];
        ret.photos = [...((ret.photos as string[] | undefined) ?? []), ...files.map((_, n) => `/api/grn/${String(ret._id)}/photos/${n}`)];
        ret.photoFiles = files.map((f) => ({ name: f.name, mimeType: f.mimeType, size: f.size, savedAt: f.savedAt }));
        return ret;
      },
    },
  },
);

export const GoodsReceipt = model<IGoodsReceipt>('GoodsReceipt', grnSchema);
