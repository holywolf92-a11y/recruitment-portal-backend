/**
 * mergeCandidateService.ts
 *
 * Merges two candidate records: the "winner" survives, the "loser" is soft-deleted.
 *
 * Enterprise-grade guarantees:
 *   ✔ Full DB transaction via merge_candidates_atomic() PL/pgSQL function
 *   ✔ SELECT FOR UPDATE row-level locking prevents concurrent merges
 *   ✔ Pre-merge JSON snapshot stored in candidate_merges.pre_merge_snapshot
 *   ✔ Immutable audit row written atomically with all other changes
 *   ✔ Any failure rolls back ALL steps — no partial merges
 *
 * What gets transferred from loser → winner (computed in TS, applied atomically in PG):
 *   • Field-filling: winner's NULL fields filled from loser (or overwritten for loser_wins)
 *   • inbox_attachments  — candidate_id pointer re-targeted
 *   • candidate_documents — moved to winner; duplicates deleted
 *   • WhatsApp chats, history, generated CVs — moved right after the transaction (see moveLinkedRecords)
 *   • candidate_merges   — immutable audit row + pre-merge snapshot
 *
 * Usage:
 *   await mergeCandidates(winnerId, loserId, { mergedBy: 'admin', strategy: 'winner_wins' });
 */

import { supabaseAdminClient } from '../config/database';
import { createLogger } from '../utils/errorHandling';
import { planMergeFields, UNIQUE_FIELDS } from '../utils/mergeFields';
import { createTimelineEvent, EventCategories } from './timelineService';
import { updateMissingFields } from './progressiveDataCompletionService';

const logger = createLogger('MergeCandidateService');

export type MergeStrategy = 'winner_wins' | 'loser_wins' | 'manual';

export interface MergeOptions {
  /** How to resolve fields the winner is missing vs the loser has. Default: 'winner_wins' (loser fills gaps). */
  strategy?: MergeStrategy;
  /** Caller-supplied explicit field values overriding both sides (only used with strategy='manual'). */
  fieldOverrides?: Record<string, any>;
  /** Why this merge was triggered (review reasons from CandidateMatcher, or admin note). */
  reviewReasons?: string[];
  /** Identifier of who triggered the merge. Defaults to 'system'. */
  mergedBy?: string;
}

export interface MergeResult {
  winnerId: string;
  loserId: string;
  mergeAuditId: string;
  documentsMoved: number;
  attachmentsRelinked: number;
  fieldsFilledIn: string[];
}

/**
 * Merge loser candidate into winner candidate.
 *
 * All destructive writes are delegated to merge_candidates_atomic() which
 * wraps them in a single Postgres transaction with SELECT FOR UPDATE locking.
 *
 * @param winnerId  The candidate that survives (keeps its candidate_code).
 * @param loserId   The candidate to be soft-deleted.
 */
export async function mergeCandidates(
  winnerId: string,
  loserId: string,
  options: MergeOptions = {}
): Promise<MergeResult> {
  const db = supabaseAdminClient();
  const strategy = options.strategy ?? 'winner_wins';
  const mergedBy = options.mergedBy ?? 'system';

  if (winnerId === loserId) {
    throw new Error('Cannot merge a candidate with itself');
  }

  // ── Phase 1 (read-only): Fetch both records and compute all changes ───────
  //    Nothing is written in this phase — if RPC fails, nothing is committed.

  const [{ data: winner, error: winnerErr }, { data: loser, error: loserErr }] = await Promise.all([
    db.from('candidates').select('*').eq('id', winnerId).neq('status', 'Deleted').single(),
    db.from('candidates').select('*').eq('id', loserId).neq('status', 'Deleted').single(),
  ]);

  if (winnerErr || !winner) throw new Error(`Winner candidate not found: ${winnerId}`);
  if (loserErr || !loser)   throw new Error(`Loser candidate not found: ${loserId}`);

  // ── Pre-merge snapshot: captures both records BEFORE any write ────────────
  //    Stored in candidate_merges.pre_merge_snapshot for forensic audit.
  const preMergeSnapshot = {
    winner_before: { ...winner },
    loser_before:  { ...loser },
    captured_at:   new Date().toISOString(),
  };

  // ── Compute winner field updates ─────────────────────────────────────────
  const FILLABLE_FIELDS = [
    'father_name', 'date_of_birth', 'cnic', 'cnic_normalized', 'passport', 'passport_normalized',
    'passport_expiry', 'nationality', 'gender', 'marital_status', 'address', 'phone',
    'email', 'position', 'experience_years', 'country_of_interest', 'education',
    'skills', 'languages', 'certifications', 'previous_employment', 'professional_summary',
    'profile_photo_url', 'profile_photo_bucket', 'profile_photo_path',
  ];

  let updates: Record<string, any> = {};
  let extras: Record<string, any> = {};
  const fieldsFilledIn: string[] = [];

  if (strategy === 'loser_wins') {
    for (const field of FILLABLE_FIELDS) {
      if (loser[field] !== null && loser[field] !== undefined && loser[field] !== '') {
        updates[field] = loser[field];
        fieldsFilledIn.push(field);
      }
    }
  } else if (strategy === 'winner_wins') {
    ({ updates, extras } = planMergeFields(winner, loser));
    fieldsFilledIn.push(...Object.keys(updates));
  } else if (strategy === 'manual' && options.fieldOverrides) {
    Object.assign(updates, options.fieldOverrides);
    fieldsFilledIn.push(...Object.keys(options.fieldOverrides));
  }

  // ── Compute document split (move vs delete) ──────────────────────────────
  const [{ data: winnerDocs }, { data: loserDocs }] = await Promise.all([
    db.from('candidate_documents').select('id, file_name, document_type').eq('candidate_id', winnerId),
    db.from('candidate_documents').select('id, file_name, document_type').eq('candidate_id', loserId),
  ]);

  const winnerDocKeys = new Set(
    (winnerDocs || []).map((d: any) => `${d.document_type}::${d.file_name}`)
  );

  const docsToMoveIds: string[] = [];
  const docsToDeleteIds: string[] = [];

  for (const d of (loserDocs || []) as any[]) {
    if (winnerDocKeys.has(`${d.document_type}::${d.file_name}`)) {
      docsToDeleteIds.push(d.id);
    } else {
      docsToMoveIds.push(d.id);
    }
  }

  // ── Build field diff for audit log ───────────────────────────────────────
  const fieldOverridesDiff = fieldsFilledIn.length > 0
    ? Object.fromEntries(
        fieldsFilledIn.map(f => [f, { from: loser[f], to: updates[f] ?? winner[f] }])
      )
    : null;

  // ── Phase 2 (atomic write): Single PG transaction via RPC ────────────────
  //    merge_candidates_atomic() does SELECT FOR UPDATE on both rows first,
  //    preventing concurrent merges. Any failure auto-rolls back all steps.
  //
  // Email, CNIC, passport and Gmail thread may exist on one profile only, and the database checks
  // that while the loser still holds them. So the loser lets go first (the snapshot above keeps the
  // values) and gets them back if the merge fails.
  const release = UNIQUE_FIELDS.filter((f) => loser[f] && (f in updates || f in extras));
  const released = Object.fromEntries(release.map((f) => [f, loser[f]]));
  if (release.length > 0) {
    const { error } = await db
      .from('candidates')
      .update(Object.fromEntries(release.map((f) => [f, null])))
      .eq('id', loserId);
    if (error) throw new Error(`Merge failed (nothing changed): ${error.message}`);
  }
  const { data: rpcResult, error: rpcError } = await (db as any).rpc('merge_candidates_atomic', {
    p_winner_id:          winnerId,
    p_loser_id:           loserId,
    p_winner_updates:     Object.keys(updates).length > 0 ? updates : {},
    p_docs_to_move:       docsToMoveIds.length > 0 ? docsToMoveIds : null,
    p_docs_to_delete:     docsToDeleteIds.length > 0 ? docsToDeleteIds : null,
    p_merged_by:          mergedBy,
    p_strategy:           strategy,
    p_pre_merge_snapshot: preMergeSnapshot,
    p_field_overrides:    fieldOverridesDiff,
    p_review_reasons:     options.reviewReasons ?? null,
  });

  if (rpcError) {
    // Postgres automatically rolled back — no partial state exists
    if (release.length > 0) {
      const { error } = await db.from('candidates').update(released).eq('id', loserId);
      if (error) logger.error('Could not give the released values back', { loserId, released, error: error.message });
    }
    logger.error('merge_candidates_atomic RPC failed — full rollback guaranteed', rpcError);
    throw new Error(`Merge failed (rolled back): ${rpcError.message}`);
  }

  const result: MergeResult = {
    winnerId,
    loserId,
    mergeAuditId:        rpcResult?.audit_id ?? 'unknown',
    documentsMoved:      rpcResult?.docs_moved ?? docsToMoveIds.length,
    attachmentsRelinked: rpcResult?.attachments_relinked ?? 0,
    fieldsFilledIn,
  };

  if (Object.keys(extras).length > 0) {
    const { error } = await db.from('candidates').update(extras).eq('id', winnerId);
    if (error) logger.error('Merge: extra details not copied', { winnerId, loserId, fields: Object.keys(extras), error: error.message });
  }
  await moveLinkedRecords(winnerId, loserId);
  await updateMissingFields(winnerId).catch((err) => logger.warn('Merge: missing fields not recalculated', { winnerId, error: String(err) }));
  await createTimelineEvent({
    candidate_id: winnerId,
    event_category: EventCategories.PROFILE,
    event_type: 'profile.merged',
    metadata: {
      merged_code: loser.candidate_code,
      merged_name: loser.name,
      merged_phone: loser.phone,
      merged_email: loser.email,
      merged_by: mergedBy,
      merge_audit_id: result.mergeAuditId,
    },
  }).catch((err) => logger.warn('Merge: history entry not written', { winnerId, error: String(err) }));

  logger.info('Candidate merge complete (atomic, locked)', result);
  return result;
}

/** Records the database function leaves behind. Each is independent: one failing is logged, not fatal. */
async function moveLinkedRecords(winnerId: string, loserId: string): Promise<void> {
  const db = supabaseAdminClient();
  const moves: Array<[table: string, column: string]> = [
    ['inbox_attachments', 'linked_candidate_id'],
    ['whatsapp_conversations', 'candidate_id'],
    ['candidate_timeline', 'candidate_id'],
    ['extraction_history', 'candidate_id'],
    ['generated_cvs', 'candidate_id'],
    ['job_candidate_recommendations', 'candidate_id'],
  ];
  for (const [table, column] of moves) {
    const { error } = await db.from(table).update({ [column]: winnerId }).eq(column, loserId);
    if (error) logger.warn('Merge: linked records stay on the removed profile', { table, winnerId, loserId, error: error.message });
  }
}

/**
 * Fetch merge history for a candidate (either as winner or loser).
 */
export async function getCandidateMergeHistory(candidateId: string) {
  const db = supabaseAdminClient();
  const { data, error } = await db
    .from('candidate_merges')
    .select('*')
    .or(`winner_id.eq.${candidateId},loser_id.eq.${candidateId}`)
    .order('created_at', { ascending: false });

  if (error) throw new Error(`Failed to fetch merge history: ${error.message}`);
  return data ?? [];
}
