import { HydratedDocument, Schema, Types, model } from 'mongoose';

export const ADDRESS_CATEGORIES = ['INTERNAL', 'VENDOR', 'EXTERNAL'] as const;
export type AddressCategory = (typeof ADDRESS_CATEGORIES)[number];

export interface IKnownAddress {
  label: string;
  category: AddressCategory;
  email: string;
  /** Only for a VENDOR address that belongs to a vendor on record */
  vendor?: Types.ObjectId | null;
  notes?: string;
  active: boolean;
}

/**
 * The company's one set of Google connections and email matching rules. There is a single document
 * (`key: 'default'`): Pulse Save has no tenants. Refresh tokens are stored encrypted and never selected by default.
 */
export interface IIntegrationSettings {
  key: string;
  gmailEmail?: string;
  gmailRefreshTokenEncrypted?: string;
  gmailScopes: string[];
  gmailConnectedAt?: Date;
  gmailLastCheckedAt?: Date;
  /** Gmail push is not started yet; it arrives with the mail poller */
  gmailPushStatus: 'NOT_STARTED' | 'ACTIVE' | 'ERROR';
  gmailNeedsReconnect: boolean;
  /** Where the last complete sync got to in the mailbox's change history. Empty until the first full sync. */
  gmailHistoryId?: string;
  /** When that history position was taken: mail added after it cannot have arrived earlier */
  gmailHistoryAt?: Date;
  gmailLastSyncAt?: Date;
  /** One sync at a time across every server instance; expires on its own if an instance dies mid-sync */
  gmailSyncLockUntil?: Date;
  /** A short code for the last failed sync, cleared by the next good one. Never a token or a message. */
  gmailLastSyncError?: string;
  driveEmail?: string;
  driveRefreshTokenEncrypted?: string;
  driveFolderId?: string;
  driveFolderName?: string;
  driveConnectedAt?: Date;
  driveNeedsReconnect: boolean;
  knownAddresses: IKnownAddress[];
  /** One-time consent states that have been issued and not yet used */
  pendingStates: { nonce: string; purpose: string; user: Types.ObjectId; expiresAt: Date }[];
}

export type IntegrationSettingsDocument = HydratedDocument<IIntegrationSettings>;

const knownAddressSchema = new Schema<IKnownAddress>(
  {
    label: { type: String, required: true, trim: true },
    category: { type: String, enum: ADDRESS_CATEGORIES, required: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    vendor: { type: Schema.Types.ObjectId, ref: 'Vendor', default: null },
    notes: { type: String, trim: true },
    active: { type: Boolean, default: true },
  },
  { _id: false },
);

const integrationSettingsSchema = new Schema<IIntegrationSettings>(
  {
    key: { type: String, required: true, unique: true, default: 'default' },
    gmailEmail: String,
    gmailRefreshTokenEncrypted: { type: String, select: false },
    gmailScopes: { type: [String], default: [] },
    gmailConnectedAt: Date,
    gmailLastCheckedAt: Date,
    gmailPushStatus: { type: String, enum: ['NOT_STARTED', 'ACTIVE', 'ERROR'], default: 'NOT_STARTED' },
    gmailNeedsReconnect: { type: Boolean, default: false },
    gmailHistoryId: String,
    gmailHistoryAt: Date,
    gmailLastSyncAt: Date,
    gmailSyncLockUntil: Date,
    gmailLastSyncError: String,
    driveEmail: String,
    driveRefreshTokenEncrypted: { type: String, select: false },
    driveFolderId: String,
    driveFolderName: String,
    driveConnectedAt: Date,
    driveNeedsReconnect: { type: Boolean, default: false },
    knownAddresses: { type: [knownAddressSchema], default: [] },
    pendingStates: {
      type: [{ _id: false, nonce: String, purpose: String, user: { type: Schema.Types.ObjectId, ref: 'User' }, expiresAt: Date }],
      default: [],
      select: false,
    },
  },
  { timestamps: true },
);

export const IntegrationSettings = model<IIntegrationSettings>('IntegrationSettings', integrationSettingsSchema);
