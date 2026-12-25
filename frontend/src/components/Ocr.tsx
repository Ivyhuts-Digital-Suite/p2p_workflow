import { useCallback, useRef, useState } from 'react';
import { errorMessage } from '../api/client';
import { ocrApi } from '../api/services';
import type { OcrConfidence, OcrField, OcrLine, OcrResult } from '../types';

/**
 * OCR auto-fill for a form: scan the chosen file, then fill only the fields the person has not touched. Every field
 * stays editable; what was filled is remembered so it can be marked, and low-confidence ones highlighted.
 */
export function useOcrAutofill() {
  const [state, setState] = useState<{ scanning: boolean; result: OcrResult | null; error: string | null }>({ scanning: false, result: null, error: null });
  const [filled, setFilled] = useState<Record<string, OcrConfidence>>({});
  const touched = useRef(new Set<string>());
  const lastFile = useRef<File | null>(null);

  /** Called from a field's onChange: OCR never overwrites it after this */
  const touch = useCallback((key: string) => {
    touched.current.add(key);
    setFilled((f) => {
      if (!(key in f)) return f;
      const next = { ...f };
      delete next[key];
      return next;
    });
  }, []);

  /** Sets one field from OCR, unless the person already edited it or OCR found nothing */
  const fill = useCallback(<T,>(key: string, field: OcrField<T | null> | undefined, set: (value: T) => void) => {
    if (!field || field.value === null || field.value === undefined || touched.current.has(key)) return false;
    set(field.value);
    setFilled((f) => ({ ...f, [key]: field.confidence }));
    return true;
  }, []);

  /** Reads a newly chosen file (the same file again is not re-read). Any failure just leaves the form as it is. */
  const scan = useCallback(async (file: File | undefined, ctx?: { expect?: 'GRN'; po?: string }): Promise<OcrResult | null> => {
    if (!file || file === lastFile.current) return null;
    lastFile.current = file;
    setState({ scanning: true, result: null, error: null });
    try {
      const result = await ocrApi.scan(file, ctx);
      setState({ scanning: false, result, error: null });
      return result;
    } catch (err) {
      setState({ scanning: false, result: null, error: errorMessage(err) });
      return null;
    }
  }, []);

  /** The class for a field: marked when OCR filled it, highlighted when OCR was unsure */
  const mark = (key: string) => (filled[key] === 'low' ? 'ocr-low' : filled[key] ? 'ocr-filled' : undefined);
  const title = (key: string) => (filled[key] === 'low' ? 'Auto-filled via OCR, but it was unsure: please check' : filled[key] ? 'Auto-filled via OCR' : undefined);
  return { ...state, filled, touch, fill, scan, mark, title };
}

/** "Reading the document…", "Auto-filled via OCR", or why it could not (the form still works by hand) */
export function OcrStatus({ ocr }: { ocr: ReturnType<typeof useOcrAutofill> }) {
  const count = Object.keys(ocr.filled).length;
  const low = Object.values(ocr.filled).filter((c) => c === 'low').length;
  if (ocr.scanning) return <span className="ocr-badge">Reading the document…</span>;
  if (ocr.error) return <span className="muted small">Not auto-filled: {ocr.error}</span>;
  if (!ocr.result) return null;
  if (!count) return <span className="muted small">Read the document, but found nothing to fill in.</span>;
  return (
    <span className="ocr-badge" title="Every field stays editable">
      ✨ Auto-filled via OCR ({count} {count === 1 ? 'field' : 'fields'}){low ? ` · check the ${low} highlighted` : ''}
    </span>
  );
}

const words = (s: string) => s.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * The OCR line for each of the form's lines: by name (one contains the other, or most words shared), else by position
 * when both have the same number of lines. A line OCR did not find is left alone.
 */
export function matchLines<T>(rows: T[], nameOf: (row: T) => string, lines: OcrLine[]): (OcrLine | undefined)[] {
  const used = new Set<number>();
  const byName = rows.map((row) => {
    const a = words(nameOf(row));
    const index = lines.findIndex((l, i) => {
      if (used.has(i) || !a) return false;
      const b = words(l.name.value);
      if (!b) return false;
      if (a.includes(b) || b.includes(a)) return true;
      const wa = new Set(a.split(' '));
      const shared = b.split(' ').filter((w) => w.length > 2 && wa.has(w)).length;
      return shared >= Math.max(1, Math.ceil(Math.min(wa.size, b.split(' ').length) / 2));
    });
    if (index >= 0) used.add(index);
    return index >= 0 ? lines[index] : undefined;
  });
  if (byName.every((l) => !l) && rows.length === lines.length) return lines;
  return byName;
}
