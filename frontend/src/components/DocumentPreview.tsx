import { useEffect, useState } from 'react';
import { errorMessage } from '../api/client';
import { filesApi } from '../api/services';

/** One document to show: fetched from an API path with the sign-in token, or a local file not yet uploaded */
export interface PreviewDoc {
  name: string;
  mimeType: string;
  path?: string;
  file?: File;
}

const SHOWN = ['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp'];

let current: { docs: PreviewDoc[]; index: number } | null = null;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((l) => l());

/** Opens the in-app preview at one document of a list; Previous/Next (and ← →) move through the rest */
export function openPreview(docs: PreviewDoc[], index = 0) {
  if (!docs.length) return;
  current = { docs, index: Math.min(Math.max(index, 0), docs.length - 1) };
  changed();
}

const close = () => {
  current = null;
  changed();
};

/** Mounted once: the preview layer, above any other dialog */
export function PreviewHost() {
  const [, setTick] = useState(0);
  useEffect(() => {
    const listener = () => setTick((n) => n + 1);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
  return current ? <PreviewModal key={current.docs.map((d) => d.name).join('|')} docs={current.docs} start={current.index} /> : null;
}

function PreviewModal({ docs, start }: { docs: PreviewDoc[]; start: number }) {
  const [index, setIndex] = useState(start);
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const doc = docs[index];
  const mime = (doc.mimeType || doc.file?.type || '').toLowerCase();
  const prev = () => setIndex((i) => Math.max(0, i - 1));
  const next = () => setIndex((i) => Math.min(docs.length - 1, i + 1));

  // The file as a local URL: a chosen file directly, a stored one fetched with the sign-in token
  useEffect(() => {
    let live = true;
    let made: string | null = null;
    setUrl(null);
    setError(null);
    const show = (blob: Blob) => {
      made = URL.createObjectURL(new Blob([blob], { type: mime || blob.type }));
      if (live) setUrl(made);
      else URL.revokeObjectURL(made);
    };
    if (doc.file) show(doc.file);
    else if (doc.path) filesApi.fetch(doc.path).then(show, (err) => live && setError(errorMessage(err)));
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [doc, mime]);

  // ← and → move between documents (not while typing), Esc closes the preview only
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing = !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        e.preventDefault();
        close();
      } else if (!typing && e.key === 'ArrowLeft') {
        e.preventDefault();
        prev();
      } else if (!typing && e.key === 'ArrowRight') {
        e.preventDefault();
        next();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  return (
    <div className="modal-backdrop preview-layer" role="dialog" aria-modal="true" aria-label={`Preview: ${doc.name}`} onClick={(e) => e.target === e.currentTarget && close()}>
      <div className="modal preview-modal">
        <div className="preview-head">
          <strong className="preview-name" title={doc.name}>
            {doc.name}
          </strong>
          {docs.length > 1 && (
            <span className="muted small">
              {index + 1} / {docs.length}
            </span>
          )}
          <button type="button" className="btn btn-sm btn-ghost" onClick={close} aria-label="Close preview">
            ✕
          </button>
        </div>
        <div className="preview-body">
          {error ? (
            <p className="alert alert-error">{error}</p>
          ) : !url ? (
            <p className="muted">Loading…</p>
          ) : mime.startsWith('image/') ? (
            <img className="preview-image" src={url} alt={doc.name} />
          ) : mime === 'application/pdf' ? (
            <iframe className="preview-frame" src={url} title={doc.name} />
          ) : (
            <p className="muted">This file type cannot be shown here. Use “Open in new tab” to download it.</p>
          )}
        </div>
        <div className="preview-foot">
          <button type="button" className="btn btn-sm" onClick={prev} disabled={index === 0} aria-label="Previous document">
            ← Previous
          </button>
          {url && (
            <a className="muted small" href={url} target="_blank" rel="noopener noreferrer" download={SHOWN.includes(mime) ? undefined : doc.name}>
              Open in new tab
            </a>
          )}
          <button type="button" className="btn btn-sm" onClick={next} disabled={index === docs.length - 1} aria-label="Next document">
            Next →
          </button>
        </div>
      </div>
    </div>
  );
}
