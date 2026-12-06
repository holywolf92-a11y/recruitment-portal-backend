/**
 * WHATSAPP_ASSISTANT_MODE on Railway (glorious-flexibility):
 *   off (default)  today's replies only
 *   shadow         the new assistant drafts beside today's reply; nothing extra is sent
 *   live / pilot   the new assistant answers; today's reply is the fallback
 * Kept in its own file so the menu bot can read it without importing the assistant.
 */
export type AssistantMode = 'off' | 'shadow' | 'live';

export function assistantMode(): AssistantMode {
  const raw = String(process.env.WHATSAPP_ASSISTANT_MODE || 'off').trim().toLowerCase();
  if (raw === 'shadow') return 'shadow';
  if (raw === 'live' || raw === 'pilot') return 'live';
  return 'off';
}
