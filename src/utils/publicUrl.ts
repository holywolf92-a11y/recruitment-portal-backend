export const CANONICAL_FRONTEND_URL = 'https://falishajobs.com';
export const CANONICAL_BACKEND_URL = 'https://api.falishajobs.com';
// Public job list lives on the website (falishajobs.com/jobs is the staff portal and shows a login).
export const PUBLIC_JOBS_URL = 'https://falishamanpower.com/jobs';

const LEGACY_FRONTEND_HOSTS = [
  'falishajobs.up.railway.app',
  'falishamanpower.up.railway.app',
  'recruitment-portal-frontend-production.up.railway.app',
  'exquisite-surprise-production.up.railway.app',
  'falishamanpower.com',
];

const LEGACY_BACKEND_HOSTS = [
  'glorious-flexibility-production.up.railway.app',
  'recruitment-portal-backend-production-d1f7.up.railway.app',
  'recruitment-portal-backend-production-2475.up.railway.app',
  'recruitment-portal-backend.up.railway.app',
];

export function resolveFrontendUrl(url?: string | null): string {
  const normalized = (url || '').trim().replace(/\/$/, '');

  if (!normalized) {
    return CANONICAL_FRONTEND_URL;
  }

  if (LEGACY_FRONTEND_HOSTS.some((host) => normalized.includes(host))) {
    return CANONICAL_FRONTEND_URL;
  }

  return normalized;
}

export function resolveBackendBaseUrl(url?: string | null): string {
  const normalized = (url || '').trim().replace(/\/$/, '');

  if (!normalized) {
    return CANONICAL_BACKEND_URL;
  }

  if (LEGACY_BACKEND_HOSTS.some((host) => normalized.includes(host))) {
    return CANONICAL_BACKEND_URL;
  }

  return normalized;
}

function hostPattern(hosts: string[]): RegExp {
  const escaped = hosts.map((h) => h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`(?:https?://)?(?:${escaped.join('|')})`, 'gi');
}
// Only Railway addresses are rewritten; falishamanpower.com is the real website and stays.
const LEGACY_FRONTEND_LINK = hostPattern(LEGACY_FRONTEND_HOSTS.filter((h) => h.endsWith('.up.railway.app')));
const LEGACY_BACKEND_LINK = hostPattern(LEGACY_BACKEND_HOSTS);
// The portal's /jobs page is staff-only (login screen); the public job list is on the website.
const PORTAL_JOBS_LINK = /(?<![\w.-])(?:https?:\/\/)?(?:www\.)?falishajobs\.com\/jobs(?![\w/-])/gi;

/**
 * Last-step guard for anything sent to the public (WhatsApp text, buttons, templates):
 * old Railway portal/API addresses become falishajobs.com / api.falishajobs.com, so a
 * link copied from old chat history (e.g. by the AI) never goes out with "railway" in it,
 * and a portal jobs link becomes the website's public job list.
 */
export function rewriteLegacyPublicLinks(text: string): string {
  return text
    .replace(LEGACY_BACKEND_LINK, CANONICAL_BACKEND_URL)
    .replace(LEGACY_FRONTEND_LINK, CANONICAL_FRONTEND_URL)
    .replace(PORTAL_JOBS_LINK, PUBLIC_JOBS_URL);
}

export function resolveBackendApiBaseUrl(url?: string | null): string {
  const baseUrl = resolveBackendBaseUrl(url);
  return baseUrl.endsWith('/api') ? baseUrl : `${baseUrl}/api`;
}