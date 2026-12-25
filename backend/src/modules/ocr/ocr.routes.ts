import { Router } from 'express';
import { ROLES } from '../../constants/roles';
import { authenticate, currentUser } from '../../middleware/auth';
import { rawUpload, readUpload } from '../../services/fileUpload.service';
import { isValidObjectId } from 'mongoose';
import { PurchaseOrder } from '../../models/PurchaseOrder';
import { readDocument } from '../../services/ocr.service';
import { ApiError } from '../../utils/ApiError';
import { asyncHandler } from '../../utils/asyncHandler';

const router = Router();
router.use(authenticate);

/**
 * Reads an uploaded PDF or image (the file is the request body, as for uploads) and returns its fields with a
 * confidence each, to pre-fill a form. Nothing is stored. Any failure leaves the form to be filled by hand.
 */
router.post(
  '/scan',
  rawUpload,
  asyncHandler(async (req, res) => {
    const file = readUpload(req);
    // What the form expects (?expect=GRN&po=<id>): its PO number and items help match the lines, only for the prompt
    const expect = req.query.expect === 'GRN' ? 'GRN' : undefined;
    // Staff only: a vendor's scan is never given another order's items, which the model could echo back
    const po = currentUser(req).role !== ROLES.VENDOR && typeof req.query.po === 'string' && isValidObjectId(req.query.po) ? await PurchaseOrder.findById(req.query.po).select('poNumber items.title items.description') : null;
    const context = { expectedType: expect, poNumber: po?.poNumber, items: po?.items.map((i) => i.title || i.description).filter(Boolean) };
    try {
      res.json(await readDocument(file.data, file.mimeType, undefined, context));
    } catch (err) {
      const code = (err as Error).message;
      if (code === 'ocr_not_configured') throw new ApiError(503, 'Automatic reading is not set up, so fill the form in by hand.');
      throw new ApiError(502, 'The document could not be read automatically right now. Fill the form in by hand.');
    }
  }),
);

export default router;
