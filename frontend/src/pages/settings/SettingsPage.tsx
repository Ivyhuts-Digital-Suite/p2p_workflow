import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { errorMessage } from '../../api/client';
import { integrationsApi, vendorApi } from '../../api/services';
import { confirmAction, toast } from '../../components/overlays';
import { Card, ErrorBanner, Page } from '../../components/ui';
import { useAction, useApi } from '../../hooks/useApi';
import type { AddressCategory, IntegrationStatus, KnownAddress } from '../../types';
import { formatDateTime } from '../../utils/format';

/** What the Google consent round trip reports back in the address bar. */
const RESULTS: Record<string, string> = {
  denied: 'Google sign-in was cancelled, so nothing was connected.',
  invalid_state: 'That sign-in link expired or was already used. Try connecting again.',
  forbidden: 'Only the administrator can connect Google.',
  no_refresh_token: 'Google did not give long-lived access. Remove Pulse Save from your Google account\u2019s connected apps, then connect again.',
  missing_scopes: 'Some permissions were not granted. Connect again and leave every box ticked.',
  failed: 'Google could not be connected. Try again in a moment.',
};
const CATEGORY_LABEL: Record<AddressCategory, string> = { INTERNAL: 'Hospital', VENDOR: 'Vendor', EXTERNAL: 'External' };
const EMPTY_ADDRESS: KnownAddress = { label: '', category: 'EXTERNAL', email: '', vendor: null, notes: '', active: true };

type Kind = 'gmail' | 'drive';

function GoogleCard({
  title,
  kind,
  status,
  busy,
  onConnect,
  onDisconnect,
  children,
  extra,
}: {
  title: string;
  kind: Kind;
  status: IntegrationStatus;
  busy: boolean;
  onConnect: (kind: Kind) => void;
  onDisconnect: (kind: Kind) => void;
  children: React.ReactNode;
  extra?: React.ReactNode;
}) {
  const part = status[kind];
  const name = kind === 'gmail' ? 'Gmail' : 'Google Drive';
  return (
    <Card title={title}>
      <div className="integration-body">{children}</div>
      <div className="integration-actions">
        <button className="btn btn-primary" disabled={busy || !status.configured} onClick={() => onConnect(kind)}>
          {part.connected ? `Reconnect ${name}` : `Connect ${name}`}
        </button>
        {extra}
        {part.connected && (
          <button className="btn btn-danger btn-sm" disabled={busy} onClick={() => onDisconnect(kind)}>
            Disconnect
          </button>
        )}
      </div>
    </Card>
  );
}

function AddressesCard({ initial, reload }: { initial: KnownAddress[]; reload: () => unknown }) {
  const vendors = useApi(() => vendorApi.list());
  const [rows, setRows] = useState<KnownAddress[]>(initial);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const edit = (index: number, patch: Partial<KnownAddress>) => {
    setFeedback(null);
    setRows((all) => all.map((row, i) => (i === index ? { ...row, ...patch, ...(patch.category && patch.category !== 'VENDOR' ? { vendor: null } : {}) } : row)));
  };

  const save = async () => {
    setSaving(true);
    setFeedback(null);
    try {
      const { knownAddresses } = await integrationsApi.saveAddresses(rows.map((r) => ({ ...r, email: r.email.trim(), label: r.label.trim() })));
      setRows(knownAddresses);
      setFeedback({ ok: true, text: 'Saved.' });
      await reload();
    } catch (err) {
      setFeedback({ ok: false, text: errorMessage(err) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card title="Additional email addresses">
      <p className="muted small">
        Mail from every registered vendor&rsquo;s email and every active user&rsquo;s email is recognised automatically, so they don&rsquo;t need adding here. Use this list only for
        additional or alternate addresses, such as a vendor&rsquo;s billing@ address or a shared team inbox. Link a vendor address to its vendor so its mail follows that
        vendor&rsquo;s RFQs and POs. An address listed here takes priority over the automatic match.
      </p>
      {rows.length > 0 && (
        <div className="table-wrap">
          <table className="table address-table">
            <thead>
              <tr>
                <th>Label</th>
                <th>Type</th>
                <th>Email</th>
                <th>Vendor</th>
                <th>Notes</th>
                <th>Active</th>
                <th aria-label="Remove" />
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => (
                <tr key={index}>
                  <td>
                    <input aria-label="Label" value={row.label} onChange={(e) => edit(index, { label: e.target.value })} />
                  </td>
                  <td>
                    <select aria-label="Type" value={row.category} onChange={(e) => edit(index, { category: e.target.value as AddressCategory })}>
                      {(Object.keys(CATEGORY_LABEL) as AddressCategory[]).map((c) => (
                        <option key={c} value={c}>
                          {CATEGORY_LABEL[c]}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    <input aria-label="Email" type="email" value={row.email} onChange={(e) => edit(index, { email: e.target.value })} />
                  </td>
                  <td>
                    <select aria-label="Vendor" value={row.vendor ?? ''} disabled={row.category !== 'VENDOR'} onChange={(e) => edit(index, { vendor: e.target.value || null })}>
                      <option value="">{row.category === 'VENDOR' ? 'Not linked' : '-'}</option>
                      {(vendors.data ?? []).map((v) => (
                        <option key={v._id} value={v._id}>
                          {v.companyName}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    <input aria-label="Notes" value={row.notes} onChange={(e) => edit(index, { notes: e.target.value })} />
                  </td>
                  <td>
                    <input aria-label="Active" type="checkbox" checked={row.active} onChange={(e) => edit(index, { active: e.target.checked })} />
                  </td>
                  <td>
                    <button className="btn btn-danger btn-sm" onClick={() => setRows((all) => all.filter((_, i) => i !== index))}>
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {!rows.length && <p className="muted empty">No addresses yet.</p>}
      <div className="integration-actions">
        <button className="btn" onClick={() => setRows((all) => [...all, { ...EMPTY_ADDRESS }])}>
          + Add Address
        </button>
        <button className="btn btn-primary" disabled={saving} onClick={save}>
          Save Addresses
        </button>
        {feedback && (
          <span className={feedback.ok ? 'save-ok' : 'save-error'} role="status">
            {feedback.text}
          </span>
        )}
      </div>
    </Card>
  );
}

export function SettingsPage() {
  const { data, error, reload } = useApi(() => integrationsApi.status());
  const action = useAction(reload);
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [notice, setNotice] = useState<string | null>(null);
  const handled = useRef(false);

  // Google sends the administrator back here with the outcome in the address; say it once, then tidy the address.
  useEffect(() => {
    const integration = params.get('integration');
    const result = params.get('result');
    if (!integration || !result || handled.current) return;
    handled.current = true;
    if (result === 'connected') toast(`${integration === 'drive' ? 'Google Drive' : 'Gmail'} connected.`);
    else setNotice(RESULTS[result] ?? RESULTS.failed);
    navigate('/settings', { replace: true });
  }, [params, navigate]);

  const connect = (kind: Kind) =>
    void action.run(async () => {
      const { url } = await integrationsApi.connect(kind);
      window.location.assign(url);
    });

  const checkMail = () =>
    action.run(async () => {
      const result = await integrationsApi.checkNow();
      const saved = result.sync?.saved ?? 0;
      toast(result.sync?.status === 'skipped' ? 'Mail was checked a moment ago.' : `Mail checked: ${saved} new ${saved === 1 ? 'message' : 'messages'}${result.sync?.more ? ', more on the next check' : ''}.`);
    });

  const movePhotos = () =>
    action.run(async () => {
      const result = await integrationsApi.migratePhotos();
      toast(`${result.photos} photos from ${result.grns} GRNs moved to Drive${result.remaining ? `; ${result.remaining} GRNs left, run it again` : ''}${result.failed ? `; ${result.failed} could not be moved` : ''}.`, result.failed ? 'info' : 'success');
    });

  const disconnect = async (kind: Kind) => {
    const name = kind === 'gmail' ? 'Gmail' : 'Google Drive';
    const sure = await confirmAction(`Disconnect ${name}?`, `Pulse Save will lose access to ${name} and the saved connection is removed. You can connect again at any time.`, 'Disconnect');
    if (sure) void action.run(() => integrationsApi.disconnect(kind), `${name} disconnected.`);
  };

  return (
    <Page title="Settings">
      <ErrorBanner message={error ?? action.error} onClose={action.clearError} />
      <ErrorBanner message={notice} onClose={() => setNotice(null)} />
      {data && !data.configured && (
        <div className="alert alert-warning" role="status">
          <span>Google sign-in is not set up on this server yet. Missing: {data.missingConfig.join(', ')}.</span>
        </div>
      )}
      {data && (
        <>
          <GoogleCard
            title="Gmail integration"
            kind="gmail"
            status={data}
            busy={action.busy}
            onConnect={connect}
            onDisconnect={disconnect}
            extra={
              <button className="btn" disabled={action.busy || !data.gmail.connected || data.gmail.needsReconnect} onClick={() => void checkMail()}>
                Check Mail Now
              </button>
            }
          >
            <p className="integration-status">
              {!data.gmail.connected ? 'Not connected' : data.gmail.needsReconnect ? 'Connection lost: reconnect Gmail.' : `Connected as ${data.gmail.email}.`}
            </p>
            <p className="muted small">
              Last synced: {data.gmail.lastSyncAt ? formatDateTime(data.gmail.lastSyncAt) : 'never'}
              {data.gmail.lastSyncError && ` · Last attempt failed (${data.gmail.lastSyncError}); it is retried automatically`}
            </p>
            <p className="muted small">
              Sorting: {data.geminiConfigured ? 'built-in rules, then Gemini when unsure' : 'built-in rules (set GEMINI_API_KEY to add Gemini)'} · Workflow emails:{' '}
              {data.emailProvider === 'gmail' ? 'on, sent from this account' : 'off (EMAIL_PROVIDER=off)'}
            </p>
          </GoogleCard>

          <GoogleCard title="Google Drive storage" kind="drive" status={data} busy={action.busy} onConnect={connect} onDisconnect={disconnect}>
            <p className="integration-status">
              {!data.drive.connected ? 'Not connected' : data.drive.needsReconnect ? 'Connection lost: reconnect Google Drive.' : data.drive.email ? `Connected as ${data.drive.email}.` : 'Connected.'}
            </p>
            <p className="muted small">GRN photos and email attachments are saved in the "{data.drive.folderName}" folder.</p>
            {data.drive.connected && !data.drive.needsReconnect && data.drive.grnsWithStoredPhotos > 0 && (
              <p className="muted small">
                {data.drive.grnsWithStoredPhotos} earlier {data.drive.grnsWithStoredPhotos === 1 ? 'GRN still keeps its' : 'GRNs still keep their'} photos in the database.{' '}
                <button className="btn btn-sm" disabled={action.busy} onClick={() => void movePhotos()}>
                  Move them to Drive
                </button>
              </p>
            )}
          </GoogleCard>

          <AddressesCard key={JSON.stringify(data.knownAddresses)} initial={data.knownAddresses} reload={reload} />
        </>
      )}
    </Page>
  );
}
