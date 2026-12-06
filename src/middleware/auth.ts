import { Request, Response, NextFunction } from 'express';
import { supabaseAdminClient } from '../config/database';
import { resolveAuthenticatedUserProfile } from '../services/userService';
import { findActiveTokenByHash, hashToken, touchLastUsed } from '../services/apiTokenService';

export interface AuthRequest extends Request {
  user?: { id: string; email?: string; role?: string; linkedCandidateId?: string | null; tokenId?: string };
}

const EXT_TOKEN_PREFIX = 'fal_ext_';

// Short-lived cache of verified Supabase sessions. Every API call used to do a Supabase
// auth round trip plus a users-table lookup (~0.5–1 s from Railway), so screens that make
// several calls (the WhatsApp inbox) felt slow. A verified token is reused for at most
// 60 s and never past its own expiry; a role change or deactivation takes effect within
// a minute.
type CachedAuthUser = NonNullable<AuthRequest['user']>;
const SESSION_CACHE_TTL_MS = 60_000;
const SESSION_CACHE_MAX = 1000;
const sessionCache = new Map<string, { user: CachedAuthUser; expiresAt: number }>();

function jwtExpiryMs(token: string): number | null {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] || '', 'base64url').toString('utf8'));
    return typeof payload?.exp === 'number' ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

function getCachedSession(key: string): CachedAuthUser | null {
  const hit = sessionCache.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    sessionCache.delete(key);
    return null;
  }
  return hit.user;
}

function cacheSession(key: string, token: string, user: CachedAuthUser) {
  const tokenExpiry = jwtExpiryMs(token);
  const expiresAt = Math.min(Date.now() + SESSION_CACHE_TTL_MS, tokenExpiry ?? Infinity);
  if (expiresAt <= Date.now()) return;
  if (sessionCache.size >= SESSION_CACHE_MAX) {
    const oldest = sessionCache.keys().next().value;
    if (oldest !== undefined) sessionCache.delete(oldest);
  }
  sessionCache.set(key, { user, expiresAt });
}

export async function authenticate(req: AuthRequest, res: Response, next: NextFunction) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing or invalid Authorization header' });
  }
  const token = auth.replace('Bearer ', '').trim();

  try {
    // ── Extension / personal-access token path ──────────────────────────────
    // Cheap prefix sniff lets us skip the Supabase JWT round-trip entirely.
    if (token.startsWith(EXT_TOKEN_PREFIX)) {
      const row = await findActiveTokenByHash(hashToken(token));
      if (!row) return res.status(401).json({ error: 'Unauthorized - Invalid or revoked token' });

      // Look up the linked user via Supabase admin API so we get email/role
      // through the same resolver as JWT auth (no behavior drift).
      const supabase = supabaseAdminClient();
      const { data: userRes, error: userErr } = await supabase.auth.admin.getUserById(row.user_id);
      if (userErr || !userRes?.user) {
        return res.status(401).json({ error: 'Unauthorized - Token user missing' });
      }
      const resolved = await resolveAuthenticatedUserProfile(userRes.user);
      if (!resolved.isActive) return res.status(403).json({ error: 'Account is inactive' });

      req.user = {
        id: userRes.user.id,
        email: userRes.user.email,
        role: resolved.role,
        linkedCandidateId: resolved.linkedCandidateId,
        tokenId: row.id,
      };
      touchLastUsed(row.id); // fire-and-forget
      return next();
    }

    // ── Supabase JWT path ────────────────────────────────────────────────────
    const cacheKey = hashToken(token);
    const cached = getCachedSession(cacheKey);
    if (cached) {
      req.user = { ...cached };
      return next();
    }

    const supabase = supabaseAdminClient();
    const { data: { user }, error } = await supabase.auth.getUser(token);

    if (error || !user) {
      console.error('Auth error:', error?.message || 'User not found');
      return res.status(401).json({ error: 'Unauthorized - Invalid token' });
    }

    const resolved = await resolveAuthenticatedUserProfile(user);

    if (!resolved.isActive) {
      return res.status(403).json({ error: 'Account is inactive' });
    }

    req.user = {
      id: user.id,
      email: user.email,
      role: resolved.role,
      linkedCandidateId: resolved.linkedCandidateId,
    };
    cacheSession(cacheKey, token, { ...req.user });

    next();
  } catch (err) {
    console.error('Auth error', err);
    return res.status(401).json({ error: 'Unauthorized' });
  }
}
