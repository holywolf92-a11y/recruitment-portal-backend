/**
 * One row per automatic WhatsApp reply decision (table wa_ai_decisions, migration 047):
 * what came in, what was decided, which model, tokens, cost, time taken, and any error.
 * Until migration 047 has run, logging is simply skipped. It never blocks a reply.
 */
import { supabaseAdminClient } from '../../config/database';
import { createLogger } from '../../utils/errorHandling';

const logger = createLogger('WaDecisionLog');

export interface AiDecisionRow {
  conversation_id: string | null;
  inbound_message_ids?: string[];
  /** legacy = today's regex router + OpenAI reply; file_ack / handoff = fixed wording from code. */
  engine: 'legacy' | 'assistant' | 'file_ack' | 'handoff';
  action: string;
  intent?: string | null;
  contact_type?: string | null;
  reply_language?: string | null;
  model?: string | null;
  module?: string | null;
  prompt_version?: string | null;
  input_tokens?: number | null;
  cached_tokens?: number | null;
  output_tokens?: number | null;
  cost_usd?: number | null;
  latency_ms?: number | null;
  output?: unknown;
  checks?: string[];
  actions?: string[];
  reply_text?: string | null;
  sent?: boolean;
  error?: string | null;
}

// USD per 1M tokens: [input, cached input, output]. Unknown models get no cost figure.
const PRICES: Record<string, [number, number, number]> = {
  'gpt-6-luna': [0.1, 0.01, 0.5],
  'gpt-4o-mini': [0.15, 0.075, 0.6],
  'gpt-4.1-mini': [0.4, 0.1, 1.6],
  'gpt-4.1-nano': [0.1, 0.025, 0.4],
};

export function estimateCostUsd(model: string | null | undefined, input = 0, cached = 0, output = 0): number | null {
  const key = Object.keys(PRICES).find((k) => String(model || '').startsWith(k));
  if (!key) return null;
  const [pIn, pCached, pOut] = PRICES[key];
  return Number((((input - cached) * pIn + cached * pCached + output * pOut) / 1_000_000).toFixed(6));
}

function isMissingTable(error: any): boolean {
  const code = String(error?.code ?? '');
  return code === '42P01' || code === 'PGRST205' || /does not exist|could not find the table/i.test(String(error?.message ?? ''));
}

let pausedUntil = 0;

export async function logAiDecision(row: AiDecisionRow): Promise<void> {
  if (Date.now() < pausedUntil) return;
  try {
    const { error } = await supabaseAdminClient()
      .from('wa_ai_decisions')
      .insert({
        ...row,
        inbound_message_ids: row.inbound_message_ids ?? [],
        checks: row.checks ?? [],
        actions: row.actions ?? [],
        reply_text: row.reply_text ? row.reply_text.slice(0, 4000) : null,
        error: row.error ? row.error.slice(0, 1000) : null,
        sent: row.sent ?? false,
      });
    if (!error) return;
    if (isMissingTable(error)) {
      pausedUntil = Date.now() + 10 * 60_000;
      logger.warn('wa_ai_decisions table missing (run migration 047); decision logging paused for 10 minutes');
      return;
    }
    logger.warn('Failed to log WhatsApp AI decision (non-fatal)', { err: error.message });
  } catch (err) {
    logger.warn('Failed to log WhatsApp AI decision (non-fatal)', { err: err instanceof Error ? err.message : String(err) });
  }
}
