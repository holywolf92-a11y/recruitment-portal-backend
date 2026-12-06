// Who may use which API routes.
//
// Staff (admin, or any worker role: manager, recruiter, employee, viewer, staff) may use
// every staff route. Candidates, partners and employers sign in to their own portals and
// may only use the few routes those portals need, and only for their own records:
//   - a candidate: their own linked candidate record
//   - a partner: candidates they submitted
//   - an employer: their own job requests (employer_leads) and its recommendations
import { NextFunction, Response } from 'express';
import { AuthRequest, authenticate } from './auth';
import { supabaseAdminClient } from '../config/database';
import { createLogger } from '../utils/errorHandling';

const logger = createLogger('Access');

type AuthUser = NonNullable<AuthRequest['user']>;
export type PortalRole = 'candidate' | 'partner' | 'employer';

export function isStaff(user?: AuthRequest['user']): boolean {
  return user?.role === 'admin' || user?.role === 'worker';
}

/** Staff only. Run after `authenticate`. */
export function requireStaff(req: AuthRequest, res: Response, next: NextFunction) {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  if (!isStaff(req.user)) return res.status(403).json({ error: 'Forbidden' });
  next();
}

/** A partner owns candidates tagged with their id (or, for older records, "Partner|<id>|…" as source). */
export async function partnerOwnsCandidate(partnerId: string, candidateId: string): Promise<boolean> {
  const { data } = await supabaseAdminClient()
    .from('candidates')
    .select('id, partner_id, source')
    .eq('id', candidateId)
    .maybeSingle();
  if (!data) return false;
  if (data.partner_id && data.partner_id === partnerId) return true;
  return String(data.source || '').toLowerCase().startsWith(`partner|${partnerId.toLowerCase()}|`);
}

/** Staff, the candidate themself, or the partner who submitted them (as allowed by `roles`). */
export async function canAccessCandidate(
  user: AuthRequest['user'],
  candidateId: string | undefined | null,
  roles: PortalRole[],
): Promise<boolean> {
  if (!user || !candidateId) return false;
  if (isStaff(user)) return true;
  if (roles.includes('candidate') && user.role === 'candidate') return user.linkedCandidateId === candidateId;
  if (roles.includes('partner') && user.role === 'partner') return partnerOwnsCandidate(user.id, candidateId);
  return false;
}

/** An employer owns the job requests linked to their account or their email. */
export async function employerOwnsJob(user: AuthUser, jobId: string): Promise<boolean> {
  const db = supabaseAdminClient();
  const { data: job } = await db.from('employer_leads').select('id, user_id, email').eq('id', jobId).maybeSingle();
  if (!job) return false;
  if (job.user_id && job.user_id === user.id) return true;
  const { data: appUser } = await db.from('users').select('email').eq('id', user.id).maybeSingle();
  const email = String(appUser?.email || '').trim().toLowerCase();
  return !!email && String(job.email || '').trim().toLowerCase() === email;
}

export async function employerOwnsRecommendation(user: AuthUser, recommendationId: string): Promise<boolean> {
  const { data: rec } = await supabaseAdminClient()
    .from('job_candidate_recommendations')
    .select('id, job_id')
    .eq('id', recommendationId)
    .maybeSingle();
  return !!rec?.job_id && employerOwnsJob(user, rec.job_id);
}

export type PortalRule = {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Matched against the path inside the router (req.path). */
  path: RegExp;
  roles: PortalRole[];
  /** Ownership check; the request is allowed only when it returns true. */
  check?: (req: AuthRequest, match: RegExpMatchArray) => Promise<boolean> | boolean;
};

/**
 * Router-level guard (after `authenticate`): staff may use every route of the router;
 * other signed-in users only the routes listed in `rules`, and only when the rule's
 * ownership check passes. Everything else is 403.
 */
export function requireStaffExcept(rules: PortalRule[]) {
  return async (req: AuthRequest, res: Response, next: NextFunction) => {
    const user = req.user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (isStaff(user)) return next();
    try {
      for (const rule of rules) {
        if (rule.method !== req.method) continue;
        const match = req.path.match(rule.path);
        if (!match || !rule.roles.includes(user.role as PortalRole)) continue;
        if (!rule.check || (await rule.check(req, match))) return next();
      }
    } catch (error: any) {
      logger.error('Access check failed', { path: req.path, message: error?.message });
      return res.status(500).json({ error: 'Could not check access' });
    }
    return res.status(403).json({ error: 'Forbidden' });
  };
}

/**
 * The employer-safe CV is public: it is what shared CV links and the public profile page
 * download. Any other CV format (internal, standard) needs a staff login.
 */
export function staffUnlessEmployerSafeCv(req: AuthRequest, res: Response, next: NextFunction) {
  const format = String(req.query.format || 'employer-safe');
  if (format === 'employer-safe') return next();
  return authenticate(req, res, () => requireStaff(req, res, next));
}
