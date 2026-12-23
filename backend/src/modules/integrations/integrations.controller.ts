import { Request, Response } from 'express';
import { currentUser } from '../../middleware/auth';
import { Vendor } from '../../models/Vendor';
import { GoogleKind } from '../../services/googleGateway.service';
import { migrateGrnPhotos } from '../../services/driveStorage.service';
import { disconnect, finishConsent, integrationStatus, landingUrl, recordAudit, saveKnownAddresses, startConsent } from '../../services/integrations.service';
import { syncMailbox } from '../../services/mailSync.service';
import { ApiError } from '../../utils/ApiError';
import { asyncHandler } from '../../utils/asyncHandler';

const kindOf = (req: Request): GoogleKind => {
  if (req.params.kind !== 'gmail' && req.params.kind !== 'drive') throw ApiError.notFound('Integration');
  return req.params.kind;
};

export const status = asyncHandler(async (_req, res) => {
  res.json(await integrationStatus());
});

/** Returns the Google consent address as JSON: a browser redirect could not carry the bearer token. */
export const connect = asyncHandler(async (req, res) => {
  res.json({ url: await startConsent(kindOf(req), currentUser(req).id) });
});

/** Google sends the browser here with no token; the signed, single-use state is the only thing trusted. */
export const callback = (kind: GoogleKind) =>
  asyncHandler(async (req: Request, res: Response) => {
    const result = await finishConsent(kind, { code: asText(req.query.code), state: asText(req.query.state), error: asText(req.query.error) });
    res.redirect(302, landingUrl(kind, result));
  });

const asText = (value: unknown) => (typeof value === 'string' ? value : undefined);

/** Check Mail Now: a real sync of new mail, then the refreshed status. */
export const checkNow = asyncHandler(async (_req, res) => {
  const result = await syncMailbox({ force: true });
  if (result.status === 'not_connected') throw ApiError.unprocessable('Gmail is not connected');
  if (result.status === 'reconnect') throw ApiError.conflict('Gmail access was revoked or has expired. Reconnect Gmail.');
  if (result.status === 'failed') throw new ApiError(502, 'Could not reach Gmail right now. Try again in a moment.');
  res.json({ ...(await integrationStatus()), sync: result });
});

/** Moves a batch of stored GRN photos into Drive. Run again until nothing remains. */
export const migratePhotos = asyncHandler(async (req, res) => {
  const result = await migrateGrnPhotos(10);
  await recordAudit(currentUser(req).id, 'integrations.drive.migrate-photos', 'POST', '/api/admin/integrations/drive/migrate-photos', `${result.photos} photos from ${result.grns} GRNs moved`);
  res.json({ ...result, status: await integrationStatus() });
});

export const disconnectIntegration = asyncHandler(async (req, res) => {
  await disconnect(kindOf(req));
  res.json(await integrationStatus());
});

export const saveAddresses = asyncHandler(async (req, res) => {
  const addresses = req.body.addresses as { vendor?: string | null }[];
  const vendorIds = [...new Set(addresses.map((a) => a.vendor).filter((v): v is string => !!v))];
  if (vendorIds.length && (await Vendor.countDocuments({ _id: { $in: vendorIds } })) !== vendorIds.length) {
    throw ApiError.unprocessable('One of the linked vendors does not exist');
  }
  const saved = await saveKnownAddresses(req.body.addresses);
  await recordAudit(currentUser(req).id, 'settings.known-addresses.saved', 'PUT', '/api/admin/settings/known-addresses', `${saved.length} addresses`);
  res.json({ knownAddresses: saved });
});
