import { supabaseAdminClient } from '../../config/database';
import { pickReplyLanguage, languageForPhone, type ReplyLanguage } from './language';

/** Reply language for a chat, from the customer's recent text messages (or their phone's country). */
export async function conversationReplyLanguage(conversationId: string | null, phone: string): Promise<ReplyLanguage> {
  if (!conversationId) return languageForPhone(phone);
  try {
    const { data } = await supabaseAdminClient()
      .from('whatsapp_messages')
      .select('body,message_type')
      .eq('conversation_id', conversationId)
      .eq('direction', 'inbound')
      .order('created_at', { ascending: false })
      .limit(10);
    const texts = ((data as any[]) || [])
      .filter((m) => (m.message_type ?? 'text') === 'text' && m.body && !String(m.body).startsWith('['))
      .map((m) => String(m.body))
      .reverse();
    return pickReplyLanguage(texts, phone);
  } catch {
    return languageForPhone(phone);
  }
}
