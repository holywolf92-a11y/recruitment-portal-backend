// Nightly (configurable) automatic recruiter-lead sweep.
//
// Why: runSweep was only ever triggered by the "Run sweep now" button, so
// leads went stale for months between manual clicks. This runs the full
// configured matrix on a timer so fresh leads arrive without anyone clicking.
//
// Runs in the API process (same place the IMAP intake poller runs). Uses the
// in-flight guard in jobLeadsService, so it never overlaps a manual sweep.
import { supabaseAdminClient } from '../config/database';
import { startSweepBackground } from '../services/jobLeadsService';
import { createLogger } from '../utils/errorHandling';

const logger = createLogger('LeadSweepScheduler');

export function isLeadSweepEnabled(): boolean {
  // Default ON; set RUN_LEAD_SWEEP=false to disable.
  return String(process.env.RUN_LEAD_SWEEP ?? 'true').toLowerCase() !== 'false';
}

export function getLeadSweepIntervalHours(): number {
  const raw = Number(process.env.LEAD_SWEEP_INTERVAL_HOURS);
  if (!Number.isFinite(raw) || raw <= 0) return 24;
  // Clamp to a sane range: at least 1h, at most a week.
  return Math.max(1, Math.min(168, Math.floor(raw)));
}

async function hoursSinceLastRun(): Promise<number | null> {
  try {
    const db = supabaseAdminClient();
    const { data } = await db
      .from('job_search_runs')
      .select('ran_at')
      .order('ran_at', { ascending: false })
      .limit(1);
    const last = data?.[0]?.ran_at ? new Date(data[0].ran_at as string).getTime() : null;
    if (!last) return null;
    return (Date.now() - last) / (60 * 60 * 1000);
  } catch (err) {
    logger.warn('Could not read last sweep time', { error: err instanceof Error ? err.message : err });
    return null;
  }
}

let timer: NodeJS.Timeout | null = null;

export async function startLeadSweepScheduler(): Promise<boolean> {
  if (!isLeadSweepEnabled()) {
    logger.info('Lead sweep scheduler disabled (RUN_LEAD_SWEEP=false)');
    return false;
  }
  if (timer) return true;

  const intervalHours = getLeadSweepIntervalHours();
  const intervalMs = intervalHours * 60 * 60 * 1000;

  // Catch-up: if it's been longer than the interval (or we've never run),
  // kick one off shortly after boot. Delay a minute so startup settles first.
  const since = await hoursSinceLastRun();
  if (since === null || since >= intervalHours) {
    setTimeout(() => {
      const started = startSweepBackground({});
      logger.info('Startup catch-up sweep', { started, hoursSinceLastRun: since });
    }, 60_000);
  } else {
    logger.info('Skipping startup catch-up sweep', { hoursSinceLastRun: Math.round(since), intervalHours });
  }

  timer = setInterval(() => {
    const started = startSweepBackground({});
    logger.info('Scheduled sweep tick', { started, intervalHours });
  }, intervalMs);

  logger.info('Lead sweep scheduler started', { intervalHours });
  return true;
}
