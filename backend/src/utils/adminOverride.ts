import { ROLES } from '../constants/roles';
import { AuthUser } from '../types/auth';
import { ApiError } from './ApiError';

export const ADMIN_OVERRIDE = '(by Admin override)';

/**
 * Admin taking an approval or sign-off that is someone else's: a reason is required, and the remarks say it was an
 * override, so the history, the card and the audit trail show it. Anyone else's remarks pass through unchanged.
 */
export function overrideRemarks(user: AuthUser, remarks?: string): string | undefined {
  if (user.role !== ROLES.ADMIN) return remarks;
  const reason = remarks?.trim() ?? '';
  if (reason.length < 3) throw ApiError.badRequest('Give the reason for doing this step yourself (Admin override)');
  return reason.includes(ADMIN_OVERRIDE) ? reason : `${reason} ${ADMIN_OVERRIDE}`;
}
