import { createHmac, randomBytes } from 'crypto';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import { ROLES } from '../constants/roles';
import { AuditLog } from '../models/AuditLog';
import { GoodsReceipt } from '../models/GoodsReceipt';
import { IKnownAddress, IntegrationSettings, IntegrationSettingsDocument } from '../models/IntegrationSettings';
import { User } from '../models/User';
import { ApiError } from '../utils/ApiError';
import { oid } from '../utils/objectId';
import { decryptSecret, encryptSecret, isEncryptionReady } from '../utils/secretBox';
import { GOOGLE_SCOPES, GoogleError, GoogleKind, gateway, redirectUri } from './googleGateway.service';

const TOKEN_FIELD: Record<GoogleKind, 'gmailRefreshTokenEncrypted' | 'driveRefreshTokenEncrypted'> = {
  gmail: 'gmailRefreshTokenEncrypted',
  drive: 'driveRefreshTokenEncrypted',
};
const NEEDS_RECONNECT: Record<GoogleKind, 'gmailNeedsReconnect' | 'driveNeedsReconnect'> = { gmail: 'gmailNeedsReconnect', drive: 'driveNeedsReconnect' };

/** Where the browser lands after Google: the Settings page, with the outcome in the query string. */
export const landingUrl = (kind: GoogleKind, result: string) => `${env.appBaseUrl}/settings?integration=${kind}&result=${result}`;

/** The names (never the values) of the settings this server still needs before Google can be connected. */
export function missingConfig(): string[] {
  const missing: string[] = [];
  if (!env.googleClientId) missing.push('GOOGLE_CLIENT_ID');
  if (!env.googleClientSecret) missing.push('GOOGLE_CLIENT_SECRET');
  if (!isEncryptionReady()) missing.push('INTEGRATION_ENCRYPTION_KEY');
  if (!env.jwtSecret) missing.push('JWT_SECRET');
  return missing;
}

/** The one settings document, created on first use. */
export async function loadSettings(): Promise<IntegrationSettingsDocument> {
  const upsert = () => IntegrationSettings.findOneAndUpdate({ key: 'default' }, { $setOnInsert: { key: 'default' } }, { upsert: true, new: true, setDefaultsOnInsert: true });
  try {
    return (await upsert())!;
  } catch (err) {
    // Two first requests at once can both try to insert; the loser just reads the winner's document.
    if ((err as { code?: number }).code === 11000) return (await upsert())!;
    throw err;
  }
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new GoogleError('timeout')), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** Decrypts the saved refresh token. A token that cannot be read (changed key, altered value) counts as needing a reconnect. */
async function savedRefreshToken(kind: GoogleKind): Promise<string | null> {
  const field = TOKEN_FIELD[kind];
  const doc = await IntegrationSettings.findOne({ key: 'default' }).select(`+${field}`);
  const stored = doc?.[field];
  if (!stored) return null;
  try {
    return decryptSecret(stored, field);
  } catch {
    return null;
  }
}

/** Short-lived access tokens, kept per instance so a sync run asks Google once, not once per message. */
const accessCache = new Map<GoogleKind, { token: string; until: number }>();
export const resetAccessCache = () => accessCache.clear();
/** Drops a cached access token Google has refused (revoked early), so the next call refreshes it. */
export const forgetAccessToken = (kind: GoogleKind) => accessCache.delete(kind);

/**
 * An access token for the connected Gmail or Drive account. Throws GoogleError('not_connected') when there
 * is no usable connection; a revoked one is recorded as needing a reconnect.
 */
export async function accessTokenFor(kind: GoogleKind): Promise<string> {
  const cached = accessCache.get(kind);
  if (cached && cached.until > Date.now()) return cached.token;
  const settings = await loadSettings();
  const connected = kind === 'gmail' ? settings.gmailConnectedAt && !settings.gmailNeedsReconnect : settings.driveConnectedAt && !settings.driveNeedsReconnect;
  if (!connected) throw new GoogleError('not_connected');
  const refreshToken = await savedRefreshToken(kind);
  if (!refreshToken) {
    await IntegrationSettings.updateOne({ key: 'default' }, { $set: { [NEEDS_RECONNECT[kind]]: true } });
    throw new GoogleError('invalid_grant');
  }
  try {
    const token = await withTimeout(gateway().accessToken(refreshToken), 8000);
    accessCache.set(kind, { token, until: Date.now() + 45 * 60_000 });
    return token;
  } catch (err) {
    if (err instanceof GoogleError && err.reauthRequired) {
      await IntegrationSettings.updateOne({ key: 'default' }, { $set: { [NEEDS_RECONNECT[kind]]: true } });
      if (kind === 'drive') resetDriveCache();
    }
    throw err;
  }
}

/** Whether Drive is connected and usable, without calling Google. */
export async function driveReady(): Promise<{ folderId: string } | null> {
  const s = await loadSettings();
  return s.driveConnectedAt && !s.driveNeedsReconnect && s.driveFolderId ? { folderId: s.driveFolderId } : null;
}

// ---- Status ------------------------------------------------------------------------------------

const SIX_HOURS = 6 * 60 * 60 * 1000;
const driveCache = { email: null as string | null, until: 0, failedUntil: 0 };
export const resetDriveCache = () => Object.assign(driveCache, { email: null, until: 0, failedUntil: 0 });

/**
 * The Drive account's email. A good answer is kept for 6 hours and a failed one is not retried for a minute,
 * so a slow Google never slows the page. A revoked token is recorded; any other failure just falls back to "Connected.".
 */
async function driveAccount(settings: IntegrationSettingsDocument): Promise<{ email: string | null; needsReconnect: boolean }> {
  if (settings.driveNeedsReconnect) return { email: settings.driveEmail ?? null, needsReconnect: true };
  const now = Date.now();
  if (driveCache.until > now) return { email: driveCache.email, needsReconnect: false };
  if (driveCache.failedUntil > now) return { email: settings.driveEmail ?? null, needsReconnect: false };
  try {
    const refreshToken = await savedRefreshToken('drive');
    if (!refreshToken) return { email: settings.driveEmail ?? null, needsReconnect: true };
    const accessToken = await withTimeout(gateway().accessToken(refreshToken), 5000);
    const email = await withTimeout(gateway().driveAccountEmail(accessToken, 5000), 5000);
    Object.assign(driveCache, { email: email ?? settings.driveEmail ?? null, until: now + SIX_HOURS });
    return { email: driveCache.email, needsReconnect: false };
  } catch (err) {
    if (err instanceof GoogleError && err.reauthRequired) {
      await IntegrationSettings.updateOne({ key: 'default' }, { $set: { driveNeedsReconnect: true } });
      return { email: settings.driveEmail ?? null, needsReconnect: true };
    }
    driveCache.failedUntil = now + 60_000;
    return { email: settings.driveEmail ?? null, needsReconnect: false };
  }
}

const addressView = (a: IKnownAddress) => ({
  label: a.label,
  category: a.category,
  email: a.email,
  vendor: a.vendor ? String(a.vendor) : null,
  notes: a.notes ?? '',
  active: a.active,
});

/** What the Settings page shows. Built by hand, so no token or encrypted field can ever leak into it. */
export async function integrationStatus() {
  const s = await loadSettings();
  const missing = missingConfig();
  const driveConnected = !!s.driveConnectedAt;
  const drive = driveConnected ? await driveAccount(s) : { email: null, needsReconnect: false };
  return {
    configured: missing.length === 0,
    missingConfig: missing,
    emailProvider: env.emailProvider,
    geminiConfigured: !!env.geminiApiKey,
    gmail: {
      connected: !!s.gmailConnectedAt,
      email: s.gmailEmail ?? null,
      connectedAt: s.gmailConnectedAt ?? null,
      lastCheckedAt: s.gmailLastCheckedAt ?? null,
      lastSyncAt: s.gmailLastSyncAt ?? null,
      lastSyncError: s.gmailLastSyncError ?? null,
      pushStatus: s.gmailPushStatus,
      needsReconnect: s.gmailNeedsReconnect,
    },
    drive: {
      connected: driveConnected,
      email: drive.email,
      folderName: s.driveFolderName ?? env.driveFolderName,
      connectedAt: s.driveConnectedAt ?? null,
      needsReconnect: drive.needsReconnect,
      /** GRNs whose photos are still stored in the database rather than Drive */
      grnsWithStoredPhotos: await GoodsReceipt.countDocuments({ 'photos.0': { $exists: true } }),
    },
    knownAddresses: s.knownAddresses.map(addressView),
  };
}

// ---- Consent: signed, single-use state -----------------------------------------------------------

/**
 * The state is signed with its own key and carries `uid`, not `sub`: a session token reads `sub`, so this
 * token can never be replayed as a login. Each one can also be used once, within ten minutes.
 */
const stateSecret = () => createHmac('sha256', env.jwtSecret).update('google-consent-state').digest('hex');
const purposeOf = (kind: GoogleKind) => `google-${kind}`;

export async function startConsent(kind: GoogleKind, adminId: string): Promise<string> {
  const missing = missingConfig();
  if (missing.length) throw ApiError.badRequest(`Google sign-in is not set up on this server yet. Missing: ${missing.join(', ')}`);
  await loadSettings();
  const nonce = randomBytes(16).toString('hex');
  const now = new Date();
  await IntegrationSettings.updateOne({ key: 'default' }, { $pull: { pendingStates: { expiresAt: { $lt: now } } } });
  await IntegrationSettings.updateOne({ key: 'default' }, { $push: { pendingStates: { nonce, purpose: purposeOf(kind), user: oid(adminId), expiresAt: new Date(now.getTime() + 10 * 60_000) } } });
  const state = jwt.sign({ purpose: purposeOf(kind), uid: adminId, nonce }, stateSecret(), { expiresIn: '10m' });
  await recordAudit(adminId, `integrations.${kind}.connect`, 'GET', `/api/admin/integrations/${kind}/connect`, 'Started Google consent');
  return gateway().authUrl(kind, state);
}

/** The administrator who started this consent, or null if the state is forged, expired, for something else, or already used. */
async function consumeState(kind: GoogleKind, token: string): Promise<string | null> {
  let payload: { purpose?: string; uid?: string; nonce?: string };
  try {
    payload = jwt.verify(token, stateSecret()) as typeof payload;
  } catch {
    return null;
  }
  if (payload.purpose !== purposeOf(kind) || !payload.uid || !payload.nonce) return null;
  const used = await IntegrationSettings.findOneAndUpdate(
    { key: 'default', pendingStates: { $elemMatch: { nonce: payload.nonce, purpose: payload.purpose, user: oid(payload.uid), expiresAt: { $gt: new Date() } } } },
    { $pull: { pendingStates: { nonce: payload.nonce } } },
  );
  return used ? payload.uid : null;
}

/** Finishes a consent. Returns the outcome code the Settings page turns into a message; never throws. */
export async function finishConsent(kind: GoogleKind, query: { code?: string; state?: string; error?: string }): Promise<string> {
  try {
    const adminId = typeof query.state === 'string' ? await consumeState(kind, query.state) : null;
    if (!adminId) return 'invalid_state';
    const admin = await User.findById(adminId);
    if (!admin || !admin.isActive || admin.role !== ROLES.ADMIN) return 'forbidden';
    if (query.error) return query.error === 'access_denied' ? 'denied' : 'failed';
    if (!query.code) return 'failed';

    const tokens = await gateway().exchangeCode(kind, query.code);
    // Google only returns a refresh token on a fresh consent. Never overwrite a good one with nothing.
    if (!tokens.refreshToken) return 'no_refresh_token';
    if (GOOGLE_SCOPES[kind].some((scope) => !tokens.scopes.includes(scope))) return 'missing_scopes';

    const now = new Date();
    if (kind === 'gmail') {
      const email = await gateway().gmailAddress(tokens.accessToken);
      await IntegrationSettings.updateOne(
        { key: 'default' },
        {
          $set: { gmailEmail: email, gmailRefreshTokenEncrypted: encryptSecret(tokens.refreshToken, TOKEN_FIELD.gmail), gmailScopes: tokens.scopes, gmailConnectedAt: now, gmailNeedsReconnect: false, gmailPushStatus: 'NOT_STARTED' },
          // A new connection starts its sync afresh; messages already saved are skipped.
          $unset: { gmailLastCheckedAt: '', gmailHistoryId: '', gmailLastSyncError: '' },
        },
      );
    } else {
      const previous = await loadSettings();
      const email = (await gateway().driveAccountEmail(tokens.accessToken, 10_000)) ?? previous.driveEmail ?? '';
      // A different Google account cannot see the old account's folder, so it gets its own.
      const savedId = previous.driveEmail === email ? previous.driveFolderId : undefined;
      const folder = await gateway().ensureFolder(tokens.accessToken, env.driveFolderName, savedId);
      await IntegrationSettings.updateOne(
        { key: 'default' },
        { $set: { driveEmail: email, driveRefreshTokenEncrypted: encryptSecret(tokens.refreshToken, TOKEN_FIELD.drive), driveFolderId: folder.id, driveFolderName: folder.name, driveConnectedAt: now, driveNeedsReconnect: false } },
      );
      resetDriveCache();
    }
    accessCache.delete(kind);
    await recordAudit(adminId, `integrations.${kind}.callback`, 'GET', `/api/admin/integrations/${kind}/callback`, 'Connected');
    return 'connected';
  } catch (err) {
    // Only a short code is logged: library errors can carry tokens.
    console.warn(`[integrations] ${kind} connect failed (${err instanceof GoogleError ? err.code : 'error'})`);
    return 'failed';
  }
}

// ---- Disconnect, known addresses ---------------------------------------------------------------------
// Check Mail Now is a real sync: see mailSync.service.

/** Revokes the token at Google (best effort) and removes the connection. The Drive folder itself is left alone. */
export async function disconnect(kind: GoogleKind): Promise<void> {
  const refreshToken = await savedRefreshToken(kind);
  if (refreshToken) await gateway().revoke(refreshToken).catch(() => undefined);
  const cleared =
    kind === 'gmail'
      ? {
          $set: { gmailScopes: [], gmailNeedsReconnect: false, gmailPushStatus: 'NOT_STARTED' },
          $unset: { gmailEmail: '', gmailRefreshTokenEncrypted: '', gmailConnectedAt: '', gmailLastCheckedAt: '', gmailHistoryId: '', gmailSyncLockUntil: '', gmailLastSyncError: '' },
        }
      : { $set: { driveNeedsReconnect: false }, $unset: { driveEmail: '', driveRefreshTokenEncrypted: '', driveFolderId: '', driveFolderName: '', driveConnectedAt: '' } };
  await IntegrationSettings.updateOne({ key: 'default' }, cleared);
  accessCache.delete(kind);
  if (kind === 'drive') resetDriveCache();
}

export async function saveKnownAddresses(addresses: IKnownAddress[]): Promise<ReturnType<typeof addressView>[]> {
  await loadSettings();
  const doc = await IntegrationSettings.findOneAndUpdate({ key: 'default' }, { $set: { knownAddresses: addresses } }, { new: true });
  return doc!.knownAddresses.map(addressView);
}

/** Connect and callback are plain GETs, which the automatic audit trail skips, so they are recorded here. */
export async function recordAudit(adminId: string, action: string, method: string, path: string, remarks: string) {
  const admin = await User.findById(adminId).select('email role');
  await AuditLog.create({ actor: oid(adminId), actorEmail: admin?.email, actorRole: admin?.role, module: 'admin', action, method, path, statusCode: 200, success: true, remarks }).catch(() => undefined);
}

export { redirectUri };
