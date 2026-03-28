const crypto = require('crypto');

async function supabaseRequest(path, method, body) {
  const url = `${process.env.SUPABASE_URL}/rest/v1/${path}`;
  const res = await fetch(url, {
    method,
    headers: {
      'apikey': process.env.SUPABASE_SERVICE_KEY,
      'Authorization': `Bearer ${process.env.SUPABASE_SERVICE_KEY}`,
      'Content-Type': 'application/json',
      'Prefer': method === 'POST' ? 'return=representation' : undefined,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const err = await res.text();
    console.error(`[Supabase Error] ${method} ${path}:`, err);
    return null;
  }
  return res.json();
}

async function sendInstagramDM(recipientId, text) {
  const url = `https://graph.facebook.com/v18.0/${process.env.INSTAGRAM_ACCOUNT_ID}/messages`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.META_PAGE_ACCESS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      recipient: { id: recipientId },
      message: { text },
    }),
  });
  const data = await res.json();
  if (data.error) console.error('[Meta DM Error]', data.error);
  return data;
}

async function replyToComment(commentId, text) {
  const url = `https://graph.facebook.com/v18.0/${commentId}/replies`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.META_PAGE_ACCESS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ message: text }),
  });
  const data = await res.json();
  if (data.error) console.error('[Meta Comment Reply Error]', data.error);
  return data;
}

async function sendToOpenClaw(userId, message, context) {
  const url = `${process.env.OPENCLAW_API_URL}/api/v1/chat`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.OPENCLAW_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        agent: 'warda-instagram',
        channel: 'instagram',
        session_id: `ig_${userId}`,
        message: message,
        context: { user_id: userId, ...context },
      }),
    });
    const data = await res.json();
    return data.response || data.message || null;
  } catch (err) {
    console.error('[OpenClaw Error]', err.message);
    return null;
  }
}

function verifySignature(payload, signature) {
  if (!process.env.META_APP_SECRET || !signature) return true;
  const expectedSig = 'sha256=' + crypto.createHmac('sha256', process.env.META_APP_SECRET).update(payload).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(expectedSig), Buffer.from(signature));
}

async function getOrCreateConversation(userId, source, postId) {
  const existing = await supabaseRequest(
    `ig_conversations?ig_user_id=eq.${userId}&status=neq.lost&status=neq.purchased&order=created_at.desc&limit=1`, 'GET'
  );
  if (existing && existing.length > 0) return existing[0];
  const created = await supabaseRequest('ig_conversations', 'POST', {
    ig_user_id: userId, source: source, status: 'new', source_post_id: postId || null,
  });
  return created ? created[0] : null;
}

async function logMessage(conversationId, direction, type, content, metaIds) {
  await supabaseRequest('ig_messages', 'POST', {
    conversation_id: conversationId, direction, message_type: type, content,
    ig_message_id: metaIds?.messageId || null, ig_comment_id: metaIds?.commentId || null,
  });
}

async function updateConversation(id, updates) {
  await supabaseRequest(`ig_conversations?id=eq.${id}`, 'PATCH', updates);
}

module.exports = async function handler(req, res) {
  if (req.method === 'GET') {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (mode === 'subscribe' && token === process.env.META_VERIFY_TOKEN) {
      console.log('[Webhook] Verified successfully');
      return res.status(200).send(challenge);
    }
    return res.status(403).json({ error: 'Verification failed' });
  }

  if (req.method === 'POST') {
    const signature = req.headers['x-hub-signature-256'];
    const rawBody = JSON.stringify(req.body);
    if (!verifySignature(rawBody, signature)) {
      console.error('[Webhook] Invalid signature');
      return res.status(401).json({ error: 'Invalid signature' });
    }

    const body = req.body;
    if (body.object !== 'instagram') {
      return res.status(200).json({ status: 'ignored', reason: 'not instagram' });
    }

    for (const entry of body.entry || []) {
      for (const change of entry.changes || []) {
        if (change.field === 'comments') {
          const comment = change.value;
          const userId = comment.from?.id;
          const commentText = comment.text;
          const commentId = comment.id;
          const postId = comment.media?.id;
          if (!userId || !commentText) continue;

          const conv = await getOrCreateConversation(userId, 'comment', postId);
          if (conv) await logMessage(conv.id, 'inbound', 'comment', commentText, { commentId });

          const wardaReply = await sendToOpenClaw(userId, commentText, {
            type: 'comment', post_id: postId, comment_id: commentId,
          });

          const replyText = wardaReply || '\u062d\u0644\u0648 \u0633\u0624\u0627\u0644\u0643 \ud83c\udf38\n\u0623\u0631\u0633\u0644\u062a \u0644\u0643 \u0627\u0644\u062a\u0641\u0627\u0635\u064a\u0644 \u0641\u064a \u0627\u0644\u062e\u0627\u0635 \ud83d\udc4c';
          await replyToComment(commentId, replyText);

          if (conv) {
            await logMessage(conv.id, 'outbound', 'comment_reply', replyText, { commentId });
            await updateConversation(conv.id, { last_message: commentText, last_warda_response: replyText });
          }

          const dmText = await sendToOpenClaw(userId, '[auto-dm-after-comment] ' + commentText, {
            type: 'auto_dm', original_comment: commentText, post_id: postId,
          });
          const dmMessage = dmText || '\u0623\u0647\u0644\u0627\u064b \ud83c\udf38\n\n\u0634\u0641\u062a \u062a\u0639\u0644\u064a\u0642\u0643 \u0648\u062d\u0628\u064a\u062a \u0623\u0631\u062f \u0639\u0644\u064a\u0643 \u0628\u0634\u0643\u0644 \u0623\u0648\u0636\u062d \u0647\u0646\u0627.\n\n\u0648\u0634 \u0623\u0643\u062b\u0631 \u0634\u064a\u0621 \u062a\u0628\u063a\u0649 \u062a\u0637\u0648\u0631\u0647 \u0641\u064a \u0646\u0641\u0633\u0643\u061f';
          await sendInstagramDM(userId, dmMessage);

          if (conv) {
            await logMessage(conv.id, 'outbound', 'dm', dmMessage, {});
            await updateConversation(conv.id, { status: 'interested' });
          }
        }
      }

      for (const messaging of entry.messaging || []) {
        if (messaging.message?.is_echo) continue;
        const userId = messaging.sender?.id;
        const messageText = messaging.message?.text;
        const messageId = messaging.message?.mid;
        if (!userId || !messageText) continue;

        const conv = await getOrCreateConversation(userId, 'dm', null);
        if (conv) await logMessage(conv.id, 'inbound', 'dm', messageText, { messageId });

        const wardaReply = await sendToOpenClaw(userId, messageText, {
          type: 'dm', conversation_status: conv?.status, conversation_interest: conv?.interest,
        });

        if (wardaReply) {
          await sendInstagramDM(userId, wardaReply);
          if (conv) {
            await logMessage(conv.id, 'outbound', 'dm', wardaReply, {});
            const updates = { last_message: messageText, last_warda_response: wardaReply };
            if (wardaReply.includes('wa.me') || wardaReply.includes('\u0648\u0627\u062a\u0633\u0627\u0628')) {
              updates.status = 'transferred_wa';
              updates.transferred_at = new Date().toISOString();
            } else if (conv.status === 'new') {
              updates.status = 'interested';
            }
            await updateConversation(conv.id, updates);
          }
        }
      }
    }
    return res.status(200).json({ status: 'ok' });
  }

  return res.status(405).json({ error: 'Method not allowed' });
};
