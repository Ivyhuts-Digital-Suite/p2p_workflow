import { FormEvent, useEffect, useState } from 'react';
import { errorMessage } from '../../api/client';
import { filesApi, vendorApi } from '../../api/services';
import { FileLinks, FilePicker } from '../../components/Files';
import { toast } from '../../components/overlays';
import { Card, Empty, ErrorBanner, Page, StatusBadge } from '../../components/ui';
import { useAction, useApi } from '../../hooks/useApi';
import type { BankDetails, Vendor, VendorDocument } from '../../types';
import { LICENCE_LABELS } from '../../types';
import { formatDate } from '../../utils/format';

const EMPTY_BANK: BankDetails = { accountName: '', accountNumber: '', ifsc: '', bankName: '' };
const EMPTY_DOCUMENT = { type: 'DRUG_LICENCE', number: '', issuedBy: '', expiryDate: '', referenceUrl: '' };
const EXPIRY_ALERT_DAYS = 60;
const DAY_MS = 86_400_000;

/** How a document stands against today, for its alert. */
export function expiryState(document: Pick<VendorDocument, 'expiryDate'>) {
  const days = Math.ceil((new Date(document.expiryDate).getTime() - Date.now()) / DAY_MS);
  if (days <= 0) return { className: 'expiry-past', text: 'Expired' };
  if (days <= EXPIRY_ALERT_DAYS) return { className: 'expiry-soon', text: `Expires in ${days} day${days === 1 ? '' : 's'}` };
  return { className: '', text: formatDate(document.expiryDate) };
}

/** Vendor self-service: Procurement cannot approve KYC until bank details are on file here. */
export function VendorProfilePage() {
  const { data: vendor, error, reload } = useApi(() => vendorApi.me());
  const [tab, setTab] = useState<'company' | 'documents'>('company');
  const [bank, setBank] = useState<BankDetails>(EMPTY_BANK);
  const [documentForm, setDocumentForm] = useState(EMPTY_DOCUMENT);
  // The copy: an uploaded file, or the link above (either will do)
  const [documentFile, setDocumentFile] = useState<File[]>([]);
  const action = useAction(reload);
  const documentAction = useAction(async () => {
    setDocumentForm(EMPTY_DOCUMENT);
    setDocumentFile([]);
    await reload();
  });

  useEffect(() => {
    if (vendor?.bankDetails) setBank({ ...EMPTY_BANK, ...vendor.bankDetails });
  }, [vendor]);

  const set = (field: keyof BankDetails) => (e: { target: { value: string } }) => setBank((b) => ({ ...b, [field]: e.target.value }));
  const setDocument = (field: keyof typeof EMPTY_DOCUMENT) => (e: { target: { value: string } }) => setDocumentForm((d) => ({ ...d, [field]: e.target.value }));

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void action.run(() => vendorApi.updateMe({ bankDetails: bank }), 'Bank details saved');
  };

  const addDocument = (e: FormEvent) => {
    e.preventDefault();
    void documentAction.run(async () => {
      const saved = await vendorApi.addDocument({
        type: documentForm.type,
        number: documentForm.number,
        issuedBy: documentForm.issuedBy || undefined,
        expiryDate: documentForm.expiryDate,
        referenceUrl: documentForm.referenceUrl || undefined,
      });
      // The new document is the last one; its copy is uploaded to Google Drive once it exists
      const added = saved.documents?.[saved.documents.length - 1];
      if (documentFile[0] && added) {
        try {
          return await filesApi.upload<Vendor>(`/vendors/me/documents/${added._id}/file`, documentFile[0]);
        } catch (err) {
          toast(`The document was added, but the file was not uploaded: ${errorMessage(err)}. Attach it again from the list.`, 'info');
        }
      }
      return saved;
    }, 'Document added. Procurement will verify it.');
  };

  const documents = vendor?.documents ?? [];
  const alerts = documents.filter((d) => d.status !== 'REJECTED' && expiryState(d).className);

  return (
    <Page title="Company Profile">
      <ErrorBanner message={error ?? action.error ?? documentAction.error} onClose={action.error ? action.clearError : documentAction.clearError} />
      <div className="tabs" role="tablist">
        <button role="tab" aria-selected={tab === 'company'} className={`tab${tab === 'company' ? ' tab-active' : ''}`} onClick={() => setTab('company')}>
          Company
        </button>
        <button role="tab" aria-selected={tab === 'documents'} className={`tab${tab === 'documents' ? ' tab-active' : ''}`} onClick={() => setTab('documents')}>
          Documents{alerts.length ? ` (${alerts.length} to renew)` : ''}
        </button>
      </div>

      {tab === 'company' && (
        <>
          {vendor && (
            <Card title={vendor.companyName}>
              <dl className="kv kv-left">
                <dt>Vendor code</dt>
                <dd className="mono">{vendor.vendorCode}</dd>
                <dt>Status</dt>
                <dd>
                  <StatusBadge status={vendor.status} />
                </dd>
                <dt>Contact</dt>
                <dd>
                  {vendor.contactPerson} · {vendor.email} · {vendor.phone ?? '-'}
                </dd>
                <dt>GSTIN</dt>
                <dd className="mono">{vendor.gstin ?? '-'}</dd>
                <dt>PAN</dt>
                <dd className="mono">{vendor.pan ?? '-'}</dd>
              </dl>
            </Card>
          )}
          <form className="card form" onSubmit={onSubmit}>
            <h2>Bank details for payment</h2>
            <div className="grid-2">
              <label>
                Account name
                <input value={bank.accountName} onChange={set('accountName')} required minLength={2} />
              </label>
              <label>
                Account number
                <input value={bank.accountNumber} onChange={set('accountNumber')} required pattern="\d{9,18}" title="9 to 18 digits" />
              </label>
              <label>
                IFSC
                <input value={bank.ifsc} onChange={set('ifsc')} required placeholder="HDFC0000123" maxLength={11} />
              </label>
              <label>
                Bank name
                <input value={bank.bankName} onChange={set('bankName')} required minLength={2} />
              </label>
            </div>
            <button className="btn btn-primary" disabled={action.busy}>
              Save bank details
            </button>
          </form>
        </>
      )}

      {tab === 'documents' && (
        <>
          {alerts.map((d) => (
            <div key={d._id} className={`alert ${expiryState(d).className === 'expiry-past' ? 'alert-error' : 'alert-warning'}`}>
              <span>
                {LICENCE_LABELS[d.type]} {d.number}: {expiryState(d).text.toLowerCase()}.
                {expiryState(d).className === 'expiry-past' ? ' You cannot bid or be awarded until you add the renewal.' : ' Add the renewal before it lapses.'}
              </span>
            </div>
          ))}
          <Card title="Licences and certificates">
            {!documents.length ? (
              <Empty>No documents yet. Some RFQs need a verified licence before you can bid.</Empty>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th>Type</th>
                    <th>Number</th>
                    <th>Issued by</th>
                    <th>Expiry</th>
                    <th>Status</th>
                    <th>Remarks</th>
                    <th>Copy</th>
                  </tr>
                </thead>
                <tbody>
                  {documents.map((d) => (
                    <tr key={d._id}>
                      <td>{LICENCE_LABELS[d.type]}</td>
                      <td className="mono">{d.referenceUrl ? <a href={d.referenceUrl} target="_blank" rel="noreferrer">{d.number}</a> : d.number}</td>
                      <td>{d.issuedBy ?? '-'}</td>
                      <td className={expiryState(d).className}>{expiryState(d).text}</td>
                      <td>
                        <StatusBadge status={d.status} />
                      </td>
                      <td>{d.remarks ?? '-'}</td>
                      <td>
                        {d.file && vendor ? <FileLinks files={[d.file]} basePath={`/vendors/${vendor._id}/documents/${d._id}/file`} /> : d.referenceUrl ? <a href={d.referenceUrl} target="_blank" rel="noreferrer">Link</a> : null}
                        {!d.file && d.status === 'PENDING' && <AttachCopy docId={d._id} onDone={reload} />}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>
          <form className="card form" onSubmit={addDocument}>
            <h2>Add a licence or renewal</h2>
            <div className="grid-2">
              <label>
                Type
                <select value={documentForm.type} onChange={setDocument('type')}>
                  {Object.entries(LICENCE_LABELS).map(([type, label]) => (
                    <option key={type} value={type}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Licence number *
                <input value={documentForm.number} onChange={setDocument('number')} required minLength={2} />
              </label>
              <label>
                Issued by
                <input value={documentForm.issuedBy} onChange={setDocument('issuedBy')} />
              </label>
              <label>
                Expiry date *
                <input type="date" value={documentForm.expiryDate} onChange={setDocument('expiryDate')} required />
              </label>
            </div>
            <div className="grid-2">
              <label>
                Upload your copy
                <FilePicker files={documentFile} onChange={setDocumentFile} disabled={documentAction.busy} />
              </label>
              <label>
                Or a link to your copy
                <input type="url" value={documentForm.referenceUrl} onChange={setDocument('referenceUrl')} placeholder="https://" />
              </label>
            </div>
            <p className="muted small">Upload the file (kept in the hospital's Google Drive) or share a link Procurement can open to check it.</p>
            <button className="btn btn-primary" disabled={documentAction.busy}>
              {documentAction.busy ? (documentFile.length ? 'Uploading…' : 'Saving…') : 'Add document'}
            </button>
          </form>
        </>
      )}
    </Page>
  );
}

/** Uploads the copy of a document still waiting for verification */
function AttachCopy({ docId, onDone }: { docId: string; onDone: () => Promise<void> | void }) {
  const [file, setFile] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const upload = async () => {
    setBusy(true);
    try {
      await filesApi.upload<Vendor>(`/vendors/me/documents/${docId}/file`, file[0]);
      toast(`${file[0].name} uploaded`);
      setFile([]);
      await onDone();
    } catch (err) {
      toast(errorMessage(err), 'info');
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="record-files-add">
      <FilePicker files={file} onChange={setFile} disabled={busy} label="Attach" />
      {file.length > 0 && (
        <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void upload()}>
          {busy ? 'Uploading…' : 'Upload'}
        </button>
      )}
    </span>
  );
}
