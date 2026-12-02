import axios from 'axios';

export const TOKEN_KEY = 'p2p_token';

export const api = axios.create({
  baseURL: import.meta.env.VITE_API_URL ?? '/api',
});

api.interceptors.request.use((config) => {
  const token = localStorage.getItem(TOKEN_KEY);
  if (token) config.headers.Authorization = `Bearer ${token}`;
  return config;
});

/** A 503 is usually a server instance still connecting to the database: worth one more try. */
const RETRY_503_AFTER_MS = 1500;

/** True for a failure that should clear up by itself: the API answered 503, or the request never got an answer. */
export function isTransientError(err: unknown): boolean {
  return axios.isAxiosError(err) && (!err.response || err.response.status === 503);
}

api.interceptors.response.use(
  (response) => response,
  async (error) => {
    const config = error?.config as (typeof error.config & { retried503?: boolean }) | undefined;
    if (axios.isAxiosError(error) && error.response?.status === 503 && config && !config.retried503) {
      config.retried503 = true;
      await new Promise((resolve) => setTimeout(resolve, RETRY_503_AFTER_MS));
      return api.request(config);
    }
    if (axios.isAxiosError(error) && error.response?.status === 401 && !error.config?.url?.includes('/auth/login')) {
      localStorage.removeItem(TOKEN_KEY);
      if (window.location.pathname !== '/login') window.location.assign('/login');
    }
    return Promise.reject(error);
  },
);

/** The structured details of an API error, for the rare screen that responds to them. */
export function errorDetails<T>(err: unknown): T | undefined {
  return axios.isAxiosError(err) ? ((err.response?.data as { details?: T } | undefined)?.details) : undefined;
}

/** Extracts a readable message (plus business-rule details) from an API error. */
export function errorMessage(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const data = err.response?.data as { message?: string; details?: unknown } | undefined;
    if (!data?.message) return err.message;
    if (Array.isArray(data.details)) {
      const lines = data.details.map((d: { message?: string }) => d.message ?? JSON.stringify(d));
      return `${data.message}: ${lines.join('; ')}`;
    }
    // zod validation errors: { formErrors: string[], fieldErrors: { field: string[] } }
    const fieldErrors = (data.details as { fieldErrors?: Record<string, string[]> } | undefined)?.fieldErrors;
    if (fieldErrors && Object.keys(fieldErrors).length) {
      const lines = Object.entries(fieldErrors).map(([field, msgs]) => `${field}: ${msgs.join(', ')}`);
      return `${data.message} - ${lines.join('; ')}`;
    }
    return data.message;
  }
  return err instanceof Error ? err.message : String(err);
}
