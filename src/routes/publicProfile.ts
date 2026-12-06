// Public candidate profile, as shared with employers through /profile/:id links.
//
// No login: anyone with the link may see what the profile page shows: a short list of
// non-sensitive fields, the profile photo, and the candidate's verified documents (never
// the original CV; the employer-safe CV comes from /cv-generator). Phone, email, CNIC,
// passport number, date of birth and address are never returned here.
import { Router, Request, Response } from 'express';
import { asyncHandler } from '../utils/errorHandling';
import { getCandidateById } from '../services/candidateService';
import {
  getCandidateDocumentById,
  getCandidateDocumentSignedUrl,
  listCandidateDocumentsByCandidate,
} from '../services/candidateDocumentService';
import { signedProfilePhotoUrl } from '../controllers/candidateController';

const router = Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOWNLOAD_TTL_SECONDS = 10 * 60;

const PUBLIC_FIELDS = [
  'id', 'candidate_code', 'name', 'position', 'experience_years', 'country_of_interest',
  'nationality', 'professional_summary', 'languages', 'skills', 'status', 'ai_score',
  'passport_received', 'cv_received',
] as const;

/** Verified documents only, and never a CV/resume (those go through the employer-safe CV). */
function isShareableDocument(doc: any): boolean {
  const status = String(doc?.verification_status || '').toLowerCase();
  if (status !== 'verified' && status !== 'approved') return false;
  const cvWords = new Set(['cv_resume', 'cv', 'resume']);
  const category = String(doc?.category || '').toLowerCase();
  const detected = String(doc?.detected_category || '').toLowerCase();
  const type = String(doc?.document_type || '').toLowerCase();
  const fileName = String(doc?.file_name || '').toLowerCase();
  if (cvWords.has(category) || cvWords.has(detected) || type === 'cv' || type === 'resume') return false;
  if (fileName.includes('cv') || fileName.includes('resume')) return false;
  return true;
}

function badId(res: Response) {
  return res.status(404).json({ error: 'This candidate profile is not available or has been removed.' });
}

// GET /api/public-profile/:id
router.get('/:id', asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return badId(res);
  const candidate = await getCandidateById(id, 'public-profile');
  if (!candidate) return badId(res);

  const profile: Record<string, unknown> = {};
  for (const field of PUBLIC_FIELDS) profile[field] = (candidate as any)[field] ?? null;
  profile.profile_photo_signed_url = await signedProfilePhotoUrl(candidate);
  res.json({ candidate: profile });
}));

// GET /api/public-profile/:id/documents
router.get('/:id/documents', asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return badId(res);
  const candidate = await getCandidateById(id, 'public-profile');
  if (!candidate) return badId(res);

  const documents = (await listCandidateDocumentsByCandidate(id))
    .filter(isShareableDocument)
    .map((doc: any) => ({
      id: doc.id,
      file_name: doc.file_name,
      category: doc.category ?? null,
      detected_category: doc.detected_category ?? null,
      document_type: doc.document_type ?? null,
      verification_status: doc.verification_status ?? null,
    }));
  res.json({ documents });
}));

// GET /api/public-profile/:id/documents/:documentId/download
router.get('/:id/documents/:documentId/download', asyncHandler(async (req: Request, res: Response) => {
  const { id, documentId } = req.params;
  if (!UUID_RE.test(id) || !UUID_RE.test(documentId)) return badId(res);
  const candidate = await getCandidateById(id, 'public-profile');
  const doc: any = candidate ? await getCandidateDocumentById(documentId) : null;
  if (!candidate || !doc || doc.candidate_id !== id || !isShareableDocument(doc)) {
    return res.status(404).json({ error: 'Document not found' });
  }
  const signedUrl = await getCandidateDocumentSignedUrl(documentId, DOWNLOAD_TTL_SECONDS);
  res.json({ download_url: signedUrl, expiresIn: DOWNLOAD_TTL_SECONDS });
}));

export default router;
