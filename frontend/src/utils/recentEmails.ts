/**
 * Emails recently signed in with on this browser, offered as suggestions on the Login page. Emails only: a password
 * is never stored. Kept in localStorage, which can be blocked or cleared, so every access is guarded.
 */
const KEY = 'pulse-save:recent-emails';
const MAX = 5;

export function recentEmails(): string[] {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(list) ? list.filter((e): e is string => typeof e === 'string').slice(0, MAX) : [];
  } catch {
    return [];
  }
}

export function rememberEmail(email: string) {
  const clean = email.trim().toLowerCase();
  if (!clean) return;
  try {
    localStorage.setItem(KEY, JSON.stringify([clean, ...recentEmails().filter((e) => e !== clean)].slice(0, MAX)));
  } catch {
    /* storage unavailable: nothing is remembered */
  }
}
