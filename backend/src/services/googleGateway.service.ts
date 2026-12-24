import axios from 'axios';
import { OAuth2Client } from 'google-auth-library';
import { env } from '../config/env';

export type GoogleKind = 'gmail' | 'drive';

export const GOOGLE_SCOPES: Record<GoogleKind, string[]> = {
  gmail: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'],
  // drive.file only reaches files and folders this app creates.
  drive: ['https://www.googleapis.com/auth/drive.file'],
};

/** A Google call failed. Carries only a short code, never the request, headers or tokens. */
export class GoogleError extends Error {
  constructor(readonly code: string) {
    super(`Google request failed (${code})`);
  }
  /** The refresh token was revoked or has expired: the administrator has to connect again. */
  get reauthRequired() {
    return this.code === 'invalid_grant';
  }
}

/** Reduces any library error to a code. Axios and OAuth errors hold the Authorization header, so they are never passed on. */
function safeError(err: unknown): GoogleError {
  if (err instanceof GoogleError) return err;
  const e = err as { code?: unknown; response?: { status?: number; data?: { error?: unknown } }; message?: string };
  const apiError = e?.response?.data?.error;
  if (typeof apiError === 'string') return new GoogleError(apiError);
  if (e?.response?.status) return new GoogleError(`http_${e.response.status}`);
  if (e?.code === 'ECONNABORTED' || e?.code === 'ETIMEDOUT') return new GoogleError('timeout');
  return new GoogleError('network');
}

/** The parts of a Gmail message (format=full) the sync reads. */
export interface GmailPart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { size?: number; data?: string; attachmentId?: string };
  parts?: GmailPart[];
}
export interface GmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: GmailPart;
}

export interface GoogleGateway {
  isConfigured(): boolean;
  authUrl(kind: GoogleKind, state: string): string;
  exchangeCode(kind: GoogleKind, code: string): Promise<{ refreshToken?: string; accessToken: string; scopes: string[] }>;
  accessToken(refreshToken: string): Promise<string>;
  gmailAddress(accessToken: string): Promise<string>;
  /** The mailbox's address and its current position in the change history */
  gmailProfile(accessToken: string): Promise<{ email: string; historyId: string }>;
  /** Message ids matching a Gmail search, newest first */
  listMessages(accessToken: string, query: string, maxResults: number, pageToken?: string): Promise<{ ids: string[]; nextPageToken?: string }>;
  /** Messages added since a history position. Throws GoogleError('history_expired') when the position is too old. */
  /** ids: new messages and ones moved into the Inbox; inboxed: just the moved ones (a saved Gmail-spam message moved back is taken out of Spam) */
  /** New messages, and (relabelled) ones moved into or out of Spam, or into the Inbox */
  listHistory(accessToken: string, startHistoryId: string, pageToken?: string): Promise<{ ids: string[]; relabelled?: string[]; nextPageToken?: string; historyId: string }>;
  getMessage(accessToken: string, id: string): Promise<GmailMessage>;
  getAttachment(accessToken: string, messageId: string, attachmentId: string): Promise<Buffer>;
  /** Sends a complete MIME message, in the given thread when there is one */
  sendMessage(accessToken: string, mime: string, threadId?: string): Promise<{ id: string; threadId: string }>;
  driveAccountEmail(accessToken: string, timeoutMs: number): Promise<string | null>;
  /** The app's folder: the saved one if it still exists, else one found by name, else a new one. With `parentId`, a folder inside it. */
  ensureFolder(accessToken: string, name: string, savedId?: string, parentId?: string): Promise<{ id: string; name: string }>;
  uploadFile(accessToken: string, folderId: string, file: { name: string; mimeType: string; data: Buffer }): Promise<{ id: string }>;
  downloadFile(accessToken: string, fileId: string): Promise<{ data: Buffer; mimeType: string }>;
  revoke(refreshToken: string): Promise<void>;
}

const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
/** Larger messages (ones with attachments) are sent through the upload endpoint */
const SMALL_SEND_BYTES = 3 * 1024 * 1024;
/** Gmail returns bodies and attachments as base64url */
export const fromBase64Url = (data: string) => Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
const toBase64Url = (data: Buffer | string) => Buffer.from(data).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export const redirectUri = (kind: GoogleKind) => `${env.googleRedirectBaseUrl}/api/admin/integrations/${kind}/callback`;

const client = (kind?: GoogleKind) => new OAuth2Client(env.googleClientId, env.googleClientSecret, kind ? redirectUri(kind) : undefined);
const authHeader = (accessToken: string) => ({ Authorization: `Bearer ${accessToken}` });
const DRIVE = 'https://www.googleapis.com/drive/v3';

const googleGateway: GoogleGateway = {
  isConfigured: () => !!env.googleClientId && !!env.googleClientSecret,

  authUrl: (kind, state) =>
    client(kind).generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope: GOOGLE_SCOPES[kind], state, include_granted_scopes: false }),

  async exchangeCode(kind, code) {
    try {
      const { tokens } = await client(kind).getToken(code);
      if (!tokens.access_token) throw new GoogleError('no_access_token');
      return { refreshToken: tokens.refresh_token ?? undefined, accessToken: tokens.access_token, scopes: (tokens.scope ?? '').split(' ').filter(Boolean) };
    } catch (err) {
      throw safeError(err);
    }
  },

  async accessToken(refreshToken) {
    try {
      const oauth = client();
      oauth.setCredentials({ refresh_token: refreshToken });
      const { token } = await oauth.getAccessToken();
      if (!token) throw new GoogleError('no_access_token');
      return token;
    } catch (err) {
      throw safeError(err);
    }
  },

  async gmailAddress(accessToken) {
    try {
      const { data } = await axios.get<{ emailAddress?: string }>('https://gmail.googleapis.com/gmail/v1/users/me/profile', { headers: authHeader(accessToken), timeout: 10_000 });
      if (!data.emailAddress) throw new GoogleError('no_email');
      return data.emailAddress.trim().toLowerCase();
    } catch (err) {
      throw safeError(err);
    }
  },

  async gmailProfile(accessToken) {
    try {
      const { data } = await axios.get<{ emailAddress?: string; historyId?: string }>(`${GMAIL}/profile`, { headers: authHeader(accessToken), timeout: 10_000 });
      if (!data.emailAddress || !data.historyId) throw new GoogleError('no_profile');
      return { email: data.emailAddress.trim().toLowerCase(), historyId: String(data.historyId) };
    } catch (err) {
      throw safeError(err);
    }
  },

  async listMessages(accessToken, query, maxResults, pageToken) {
    try {
      const { data } = await axios.get<{ messages?: { id: string }[]; nextPageToken?: string }>(`${GMAIL}/messages`, {
        params: { q: query, maxResults, pageToken },
        headers: authHeader(accessToken),
        timeout: 10_000,
      });
      return { ids: (data.messages ?? []).map((m) => m.id), nextPageToken: data.nextPageToken };
    } catch (err) {
      throw safeError(err);
    }
  },

  async listHistory(accessToken, startHistoryId, pageToken) {
    try {
      // New messages, and folder moves, which Gmail reports as label changes: into or out of Spam ("Report spam",
      // "Not spam"), or into the Inbox. historyTypes is repeated, not an array: axios would send historyTypes[]=…,
      // which Gmail ignores.
      const params = new URLSearchParams({ startHistoryId, maxResults: '100' });
      for (const type of ['messageAdded', 'labelAdded', 'labelRemoved']) params.append('historyTypes', type);
      if (pageToken) params.set('pageToken', pageToken);
      type Change = { message: { id: string }; labelIds?: string[] };
      const { data } = await axios.get<{ history?: { messagesAdded?: Change[]; labelsAdded?: Change[]; labelsRemoved?: Change[] }[]; nextPageToken?: string; historyId: string }>(`${GMAIL}/history?${params}`, {
        headers: authHeader(accessToken),
        timeout: 10_000,
      });
      const history = data.history ?? [];
      const relabelled = history.flatMap((h) => [
        ...(h.labelsAdded ?? []).filter((c) => c.labelIds?.some((l) => l === 'SPAM' || l === 'INBOX')),
        ...(h.labelsRemoved ?? []).filter((c) => c.labelIds?.includes('SPAM')),
      ]).map((c) => c.message.id);
      const added = history.flatMap((h) => (h.messagesAdded ?? []).map((m) => m.message.id));
      return { ids: [...new Set([...added, ...relabelled])], relabelled: [...new Set(relabelled)], nextPageToken: data.nextPageToken, historyId: String(data.historyId) };
    } catch (err) {
      if ((err as { response?: { status?: number } })?.response?.status === 404) throw new GoogleError('history_expired');
      throw safeError(err);
    }
  },

  async getMessage(accessToken, id) {
    try {
      const { data } = await axios.get<GmailMessage>(`${GMAIL}/messages/${encodeURIComponent(id)}`, { params: { format: 'full' }, headers: authHeader(accessToken), timeout: 10_000 });
      return data;
    } catch (err) {
      throw safeError(err);
    }
  },

  async getAttachment(accessToken, messageId, attachmentId) {
    try {
      const { data } = await axios.get<{ data?: string }>(`${GMAIL}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`, {
        headers: authHeader(accessToken),
        timeout: 20_000,
      });
      if (!data.data) throw new GoogleError('no_attachment');
      return fromBase64Url(data.data);
    } catch (err) {
      throw safeError(err);
    }
  },

  async sendMessage(accessToken, mime, threadId) {
    try {
      if (Buffer.byteLength(mime) < SMALL_SEND_BYTES) {
        const { data } = await axios.post<{ id: string; threadId: string }>(`${GMAIL}/messages/send`, { raw: toBase64Url(mime), ...(threadId && { threadId }) }, { headers: authHeader(accessToken), timeout: 15_000 });
        return { id: data.id, threadId: data.threadId };
      }
      // A message with attachments goes through Gmail's upload endpoint, which takes up to 35 MB.
      const boundary = `pulse-${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(threadId ? { threadId } : {})}\r\n--${boundary}\r\nContent-Type: message/rfc822\r\n\r\n`),
        Buffer.from(mime),
        Buffer.from(`\r\n--${boundary}--`),
      ]);
      const { data } = await axios.post<{ id: string; threadId: string }>('https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send', body, {
        params: { uploadType: 'multipart' },
        headers: { ...authHeader(accessToken), 'Content-Type': `multipart/related; boundary=${boundary}` },
        timeout: 60_000,
        maxBodyLength: Infinity,
      });
      return { id: data.id, threadId: data.threadId };
    } catch (err) {
      throw safeError(err);
    }
  },

  async uploadFile(accessToken, folderId, file) {
    const boundary = `pulse-${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
    const meta = JSON.stringify({ name: file.name, mimeType: file.mimeType, parents: [folderId] });
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${file.mimeType}\r\n\r\n`),
      file.data,
      Buffer.from(`\r\n--${boundary}--`),
    ]);
    try {
      const { data } = await axios.post<{ id: string }>('https://www.googleapis.com/upload/drive/v3/files', body, {
        params: { uploadType: 'multipart', fields: 'id' },
        headers: { ...authHeader(accessToken), 'Content-Type': `multipart/related; boundary=${boundary}` },
        timeout: 30_000,
        maxBodyLength: Infinity,
      });
      return { id: data.id };
    } catch (err) {
      throw safeError(err);
    }
  },

  async downloadFile(accessToken, fileId) {
    try {
      const response = await axios.get<ArrayBuffer>(`${DRIVE}/files/${encodeURIComponent(fileId)}`, { params: { alt: 'media' }, headers: authHeader(accessToken), responseType: 'arraybuffer', timeout: 20_000 });
      return { data: Buffer.from(response.data), mimeType: String(response.headers['content-type'] ?? 'application/octet-stream') };
    } catch (err) {
      throw safeError(err);
    }
  },

  async driveAccountEmail(accessToken, timeoutMs) {
    try {
      const { data } = await axios.get<{ user?: { emailAddress?: string } }>(`${DRIVE}/about`, {
        params: { fields: 'user(emailAddress)' },
        headers: authHeader(accessToken),
        timeout: timeoutMs,
      });
      return data.user?.emailAddress?.trim().toLowerCase() || null;
    } catch (err) {
      throw safeError(err);
    }
  },

  async ensureFolder(accessToken, name, savedId, parentId) {
    const headers = authHeader(accessToken);
    try {
      if (savedId) {
        const saved = await axios.get<{ id: string; name: string; trashed?: boolean }>(`${DRIVE}/files/${encodeURIComponent(savedId)}`, { params: { fields: 'id,name,trashed' }, headers, timeout: 10_000 }).catch((err) => {
          if (err?.response?.status === 404) return null;
          throw err;
        });
        if (saved && !saved.data.trashed) return { id: saved.data.id, name: saved.data.name };
      }
      const escaped = name.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
      const found = await axios.get<{ files?: { id: string; name: string }[] }>(`${DRIVE}/files`, {
        params: {
          q: `name = '${escaped}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false${parentId ? ` and '${parentId.replace(/[^A-Za-z0-9_-]/g, '')}' in parents` : ''}`,
          fields: 'files(id,name)',
          spaces: 'drive',
          pageSize: 1,
        },
        headers,
        timeout: 10_000,
      });
      if (found.data.files?.[0]) return found.data.files[0];
      const created = await axios.post<{ id: string; name: string }>(`${DRIVE}/files`, { name, mimeType: 'application/vnd.google-apps.folder', ...(parentId && { parents: [parentId] }) }, { params: { fields: 'id,name' }, headers, timeout: 10_000 });
      return created.data;
    } catch (err) {
      throw safeError(err);
    }
  },

  async revoke(refreshToken) {
    try {
      await client().revokeToken(refreshToken);
    } catch (err) {
      throw safeError(err);
    }
  },
};

let active: GoogleGateway = googleGateway;
export const gateway = () => active;
/** Tests swap in a fake so no request leaves the machine. */
export const setGoogleGateway = (replacement?: GoogleGateway) => {
  active = replacement ?? googleGateway;
};
