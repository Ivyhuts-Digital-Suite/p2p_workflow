import { ROLES } from '../constants/roles';
import { AuthUser } from '../types/auth';
import { ApiError } from './ApiError';

export const ADMIN_OVERRIDE = '(by Admin override)';

/**
 * Admin taking an approval or sign-off: the remarks say it was an Admin override, so the history, the card and the
 * audit trail show it. A remark is optional when approving; rejecting needs a reason. Anyone else's pass through.
 */
export function overrideRemarks(user: AuthUser, remarks?: string, reasonRequired = false): string | undefined {
  if (user.role !== ROLES.ADMIN) return remarks;
  const reason = remarks?.trim() ?? '';
  if (reasonRequired && reason.length < 3) throw ApiError.badRequest('Give the reason for rejecting');
  if (reason.includes(ADMIN_OVERRIDE)) return reason;
  return reason ? `${reason} ${ADMIN_OVERRIDE}` : ADMIN_OVERRIDE;
}
