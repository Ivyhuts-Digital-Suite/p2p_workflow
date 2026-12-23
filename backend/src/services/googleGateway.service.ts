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

export interface GoogleGateway {
  isConfigured(): boolean;
  authUrl(kind: GoogleKind, state: string): string;
  exchangeCode(kind: GoogleKind, code: string): Promise<{ refreshToken?: string; accessToken: string; scopes: string[] }>;
  accessToken(refreshToken: string): Promise<string>;
  gmailAddress(accessToken: string): Promise<string>;
  driveAccountEmail(accessToken: string, timeoutMs: number): Promise<string | null>;
  /** The app's folder: the saved one if it still exists, else one found by name, else a new one. */
  ensureFolder(accessToken: string, name: string, savedId?: string): Promise<{ id: string; name: string }>;
  revoke(refreshToken: string): Promise<void>;
}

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

  async ensureFolder(accessToken, name, savedId) {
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
        params: { q: `name = '${escaped}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`, fields: 'files(id,name)', spaces: 'drive', pageSize: 1 },
        headers,
        timeout: 10_000,
      });
      if (found.data.files?.[0]) return found.data.files[0];
      const created = await axios.post<{ id: string; name: string }>(`${DRIVE}/files`, { name, mimeType: 'application/vnd.google-apps.folder' }, { params: { fields: 'id,name' }, headers, timeout: 10_000 });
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
