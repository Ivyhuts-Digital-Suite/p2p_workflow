import { openPreview } from './DocumentPreview';
import { useRef, useState } from 'react';
import { errorMessage } from '../api/client';
import { filesApi } from '../api/services';
import type { StoredFile } from '../types';
import { toast } from './overlays';

/** What may be uploaded, matching the server's check */
export const FILE_ACCEPT = '.pdf,.png,.jpg,.jpeg,.webp';
const TYPES = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp'];
/** Kept below Vercel's 4.5 MB request limit */
export const MAX_FILE_BYTES = 4 * 1024 * 1024;

export const fileSize = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

/** Why a file cannot be uploaded, or null if it can */
export function fileProblem(file: File): string | null {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  if (!TYPES.includes(file.type) || !['pdf', 'png', 'jpg', 'jpeg', 'webp'].includes(ext)) return `${file.name}: only PDF, PNG, JPG and WEBP files can be uploaded`;
  if (file.size > MAX_FILE_BYTES) return `${file.name} is larger than 4 MB. Upload a smaller copy or share a link instead.`;
  if (!file.size) return `${file.name} is empty`;
  return null;
}

/** Uploads files one by one to a record. Returns the messages of any that failed (the rest are saved). */
export async function uploadFiles(path: string, files: File[]): Promise<string[]> {
  const failed: string[] = [];
  for (const file of files) {
    try {
      await filesApi.upload(path, file);
    } catch (err) {
      failed.push(`${file.name}: ${errorMessage(err)}`);
    }
  }
  return failed;
}

/**
 * "Choose File": picks PDF or image files (checked for type and size here as well as on the server) and lists the
 * chosen names, each removable. Uploading is left to the form, once its record exists.
 */
export function FilePicker({ files, onChange, multiple = false, disabled, label = 'Choose file' }: { files: File[]; onChange: (files: File[]) => void; multiple?: boolean; disabled?: boolean; label?: string }) {
  const input = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const pick = (list: FileList | null) => {
    const chosen = Array.from(list ?? []);
    const bad = chosen.map(fileProblem).find(Boolean) ?? null;
    setProblem(bad);
    const good = chosen.filter((f) => !fileProblem(f));
    onChange(multiple ? [...files, ...good].slice(0, 5) : good.slice(0, 1));
    if (input.current) input.current.value = '';
  };
  return (
    <span className="file-picker">
      <input ref={input} type="file" accept={FILE_ACCEPT} multiple={multiple} disabled={disabled} hidden onChange={(e) => pick(e.target.files)} />
      <button type="button" className="btn btn-sm" disabled={disabled} onClick={() => input.current?.click()}>
        📎 {label}
      </button>
      {files.map((f, i) => (
        <span key={`${f.name}-${i}`} className="file-chip">
          {f.name} <span className="muted">({fileSize(f.size)})</span>
          <button type="button" className="file-chip-x" disabled={disabled} aria-label={`Remove ${f.name}`} onClick={() => onChange(files.filter((_, n) => n !== i))}>
            ×
          </button>
        </span>
      ))}
      {!files.length && !problem && <span className="muted small">PDF, PNG, JPG or WEBP, up to 4 MB</span>}
      {problem && <span className="save-error small">{problem}</span>}
    </span>
  );
}

/** Opens a stored file: a PDF or image in a new tab, fetched with the sign-in token; anything else downloads. */
export async function openStoredFile(path: string, file: Pick<StoredFile, 'name' | 'mimeType'>) {
  const previewable = TYPES.includes(file.mimeType);
  const tab = previewable ? window.open('', '_blank') : null;
  try {
    const blob = await filesApi.fetch(path);
    const url = URL.createObjectURL(new Blob([blob], { type: file.mimeType }));
    if (tab) {
      tab.opener = null;
      tab.location.href = url;
    } else {
      const link = document.createElement('a');
      link.href = url;
      link.download = file.name;
      document.body.appendChild(link);
      link.click();
      link.remove();
    }
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch (err) {
    tab?.close();
    toast(`Could not open ${file.name}: ${errorMessage(err)}`, 'info');
  }
}

/** The files on a record, each opened through `<basePath>/<file id>` */
export function FileLinks({ files, basePath }: { files?: StoredFile[]; basePath: string }) {
  if (!files?.length) return null;
  return (
    <span className="file-links">
      {files.map((f) => (
        <button key={f._id} type="button" className="btn btn-sm btn-ghost" title={`${f.name} · ${fileSize(f.size)}`} onClick={() => openPreview(files.map((x) => ({ name: x.name, mimeType: x.mimeType, path: `${basePath}/${x._id}` })), files.indexOf(f))}>
          📄 {f.name}
        </button>
      ))}
    </span>
  );
}

/**
 * A record's files with, for those who may add them, a picker that uploads at once (showing "Uploading…"). `basePath`
 * is the record's files path, such as /requisitions/<id>/files.
 */
export function RecordFiles({ files, basePath, canUpload, onUploaded, emptyText = 'No files attached.' }: { files?: StoredFile[]; basePath: string; canUpload?: boolean; onUploaded?: (files: StoredFile[]) => void; emptyText?: string }) {
  const [shown, setShown] = useState<StoredFile[]>(files ?? []);
  const [chosen, setChosen] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const upload = async () => {
    setBusy(true);
    try {
      let latest = shown;
      for (const file of chosen) latest = (await filesApi.upload(basePath, file)).files;
      setShown(latest);
      setChosen([]);
      onUploaded?.(latest);
      toast(chosen.length === 1 ? `${chosen[0].name} uploaded` : `${chosen.length} files uploaded`);
    } catch (err) {
      toast(errorMessage(err), 'info');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="record-files">
      {shown.length ? <FileLinks files={shown} basePath={basePath} /> : <span className="muted small">{emptyText}</span>}
      {canUpload && (
        <span className="record-files-add">
          <FilePicker files={chosen} onChange={setChosen} multiple disabled={busy} label="Attach file" />
          {chosen.length > 0 && (
            <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void upload()}>
              {busy ? 'Uploading…' : 'Upload'}
            </button>
          )}
        </span>
      )}
    </div>
  );
}
