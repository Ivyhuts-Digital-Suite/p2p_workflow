import dotenv from 'dotenv';

dotenv.config();

const nodeEnv = process.env.NODE_ENV ?? 'development';

function required(key: string, devFallback?: string, fromEnv = process.env[key]): string {
  const value = fromEnv ?? (nodeEnv === 'production' ? undefined : devFallback);
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}

/** Vercel sets VERCEL=1 in its builds and functions. */
const onVercel = !!process.env.VERCEL;

/** Trims spaces, line breaks and wrapping quotes that are easy to paste into a hosting dashboard by mistake. */
const cleanUri = (value?: string) =>
  value
    ?.trim()
    .replace(/^(['"])(.*)\1$/, '$2')
    .trim() || undefined;
const mongoUriFromEnv = cleanUri(process.env.MONGO_URI);

const trimmed = (value?: string) => cleanUri(value);
const stripSlash = (value: string) => value.replace(/\/+$/, '');
/** Vercel exposes the production domain (no scheme) when "Automatically expose System Environment Variables" is on. */
const vercelProductionUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : undefined;

export const env = {
  nodeEnv,
  isProduction: nodeEnv === 'production',
  onVercel,
  port: Number(process.env.PORT ?? 5001),
  // On Vercel there is no local MongoDB to fall back to, so a missing MONGO_URI is reported by /api/health instead.
  mongoUri: onVercel ? (mongoUriFromEnv ?? '') : required('MONGO_URI', 'mongodb://127.0.0.1:27017/p2p', mongoUriFromEnv),
  /** Whether MONGO_URI came from the environment rather than the local development default */
  mongoUriFromEnv: !!mongoUriFromEnv,
  // Never the public development secret on Vercel: without JWT_SECRET, sign-in fails and /api/health says so.
  jwtSecret: onVercel ? (process.env.JWT_SECRET ?? '') : required('JWT_SECRET', 'dev-only-insecure-secret'),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? '1d',
  clientOrigin: process.env.CLIENT_ORIGIN ?? 'http://localhost:5174',
  companyGstin: process.env.COMPANY_GSTIN ?? '27AABCU9603R1ZM',
  matchPriceTolerancePct: Number(process.env.MATCH_PRICE_TOLERANCE_PCT ?? 2),
  internalSignupCode: process.env.INTERNAL_SIGNUP_CODE,
  /** Stock expiring within this many days shows on the near-expiry report */
  nearExpiryDays: Number(process.env.NEAR_EXPIRY_DAYS ?? 90),
  /** Largest pre-tax value of a PO raised through the emergency route, without an RFQ */
  emergencyPoCap: Number(process.env.EMERGENCY_PO_CAP ?? 100_000),
  /** Bank or payment gateway. Without a URL, payments are simulated outside production and refused in it. */
  bankApiUrl: process.env.BANK_API_URL,
  bankApiKey: process.env.BANK_API_KEY,
  bankWebhookSecret: process.env.BANK_WEBHOOK_SECRET,
  bankTimeoutMs: Number(process.env.BANK_TIMEOUT_MS ?? 15_000),
  /** Google sign-in for the Gmail and Drive integrations (Settings page). Without these, the page says so. */
  googleClientId: trimmed(process.env.GOOGLE_CLIENT_ID),
  googleClientSecret: trimmed(process.env.GOOGLE_CLIENT_SECRET),
  /** Where Google sends the browser back to: this server's public address, with no trailing slash */
  googleRedirectBaseUrl: stripSlash(trimmed(process.env.GOOGLE_REDIRECT_BASE_URL) ?? vercelProductionUrl ?? `http://localhost:${process.env.PORT ?? 5001}`),
  /** The web app's address, where the browser lands after consent. Empty on Vercel, where the web app is the same origin. */
  appBaseUrl: stripSlash(trimmed(process.env.APP_BASE_URL) ?? (onVercel ? '' : (process.env.CLIENT_ORIGIN ?? 'http://localhost:5174'))),
  /** 64 hex characters (32 bytes). Encrypts the saved Google refresh tokens; keep it identical wherever the database is shared. */
  integrationEncryptionKey: trimmed(process.env.INTEGRATION_ENCRYPTION_KEY),
  driveFolderName: trimmed(process.env.DRIVE_FOLDER_NAME) ?? 'Pulse Save Documents',
  /** off | gmail. Only recorded for now; sending and receiving arrive in a later phase. */
  emailProvider: trimmed(process.env.EMAIL_PROVIDER)?.toLowerCase() ?? 'off',
};
