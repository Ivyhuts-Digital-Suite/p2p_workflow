import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { rawUpload, readUpload } from '../../services/fileUpload.service';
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
    try {
      res.json(await readDocument(file.data, file.mimeType));
    } catch (err) {
      const code = (err as Error).message;
      if (code === 'ocr_not_configured') throw new ApiError(503, 'Automatic reading is not set up, so fill the form in by hand.');
      throw new ApiError(502, 'The document could not be read automatically right now. Fill the form in by hand.');
    }
  }),
);

export default router;
