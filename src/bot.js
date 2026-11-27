/**
 * Escape special characters for Telegram HTML parse_mode.
 * @param {string} value Raw text.
 * @returns {string}
 */
export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/**
 * Format a compact HTML user summary card for the admin chat.
 * @param {object} from Telegram User object.
 * @returns {string}
 */
export function formatUserCard(from) {
  const fullName = [from.first_name, from.last_name].filter(Boolean).join(' ').trim() || 'Unknown';
  const username = from.username ? `@${escapeHtml(from.username)}` : '<i>No username</i>';
  return [
    `👤 <b>${escapeHtml(fullName)}</b> (${username})`,
    `🆔 UID: <code>${from.id}</code>`,
  ].join('\n');
}

/**
 * Extract the target user ID from a Telegram replied-to message using store mapping or forward metadata.
 * @param {object} replyToMessage Telegram Message being replied to by the admin.
 * @param {import('./store.js').JsonStore} store Persistent store.
 * @returns {{ userId: number, userMessageId: number | null } | null}
 */
export function resolveReplyTarget(replyToMessage, store, adminChatId) {
  if (!replyToMessage) {
    return null;
  }

  const mapped = store.getMapping(adminChatId, replyToMessage.message_id);
  if (mapped && mapped.userId) {
    return mapped;
  }

  if (replyToMessage.forward_from?.id) {
    return { userId: replyToMessage.forward_from.id, userMessageId: null };
  }

  if (replyToMessage.forward_origin?.type === 'user' && replyToMessage.forward_origin.sender_user?.id) {
    return { userId: replyToMessage.forward_origin.sender_user.id, userMessageId: null };
  }

  return null;
}

/**
 * Parse `/command arg1 arg2...` from message text.
 * @param {string} text Message text.
 * @returns {{ command: string, argsText: string } | null}
 */
function parseCommand(text) {
  if (!text || !text.startsWith('/')) {
    return null;
  }
  const match = text.match(/^\/([a-zA-Z0-9_]+)(?:@[a-zA-Z0-9_]+)?(?:\s+([\s\S]*))?$/);
  if (!match) {
    return null;
  }
  return {
    command: match[1].toLowerCase(),
    argsText: (match[2] || '').trim(),
  };
}

/**
 * Create an update handler for the TRADORA Live Helpline support bot.
 * @param {{ api: import('./telegram.js').TelegramClient, store: import('./store.js').JsonStore, config: { adminId?: number, adminIds?: number[], botName: string, loadingEmojiId?: string, loadingEmojiFallback?: string }, logger?: Console }} deps
 */
export function createBotHandler({ api, store, config, logger = console }) {
  const {
    adminId,
    botName,
    loadingEmojiId = '6154603635981423575',
    loadingEmojiFallback = '⏳',
  } = config;
  const adminIds =
    Array.isArray(config.adminIds) && config.adminIds.length > 0
      ? [...new Set(config.adminIds)]
      : [adminId];
  const adminSet = new Set(adminIds);

  async function safeReact(chatId, messageId, emoji) {
    try {
      await api.setMessageReaction(chatId, messageId, emoji);
    } catch {
      // Reactions are optional; ignore if Telegram or chat settings disallow them.
    }
  }

  async function sendLoadingEmoji(chatId, mediaGroupId = null) {
    const user = store.getUser(chatId);
    if (
      mediaGroupId &&
      user?.lastMediaGroupId === String(mediaGroupId) &&
      Array.isArray(user?.pendingLoadingMsgIds) &&
      user.pendingLoadingMsgIds.length > 0
    ) {
      return;
    }

    const fallback = escapeHtml(loadingEmojiFallback || '⏳');
    let sent = null;

    if (loadingEmojiId) {
      try {
        sent = await api.sendMessage(
          chatId,
          `<tg-emoji emoji-id="${escapeHtml(loadingEmojiId)}">${fallback}</tg-emoji>`,
          { parse_mode: 'HTML' },
        );
      } catch (err) {
        logger.warn(`Custom emoji send failed, falling back to plain emoji: ${err.message}`);
      }
    }

    if (!sent) {
      sent = await api.sendMessage(chatId, loadingEmojiFallback || '⏳');
    }

    if (sent?.message_id) {
      store.addPendingLoadingMsg(chatId, sent.message_id, mediaGroupId);
    }
  }

  async function deletePendingLoadingEmojis(userId) {
    const msgIds = store.consumePendingLoadingMsgs(userId);
    for (const msgId of msgIds) {
      try {
        await api.deleteMessage(userId, msgId);
      } catch {
        // Ignore if user already deleted the message or Telegram's 48h delete window expired.
      }
    }
  }

  async function forwardUserMessageToAdmin(targetAdminId, message, { isEdited = false } = {}) {
    const from = message.from;
    const userId = from.id;

    let forwarded = null;
    try {
      forwarded = await api.forwardMessage(targetAdminId, message.chat.id, message.message_id);
      store.saveMapping(targetAdminId, forwarded.message_id, {
        userId,
        userMessageId: message.message_id,
      });
    } catch (err) {
      // Fallback when message cannot be forwarded directly (e.g. protected content).
      logger.warn(
        `forwardMessage failed for user ${userId} -> admin ${targetAdminId}, falling back to copyMessage: ${err.message}`,
      );
      const copied = await api.copyMessage(targetAdminId, message.chat.id, message.message_id);
      store.saveMapping(targetAdminId, copied.message_id, {
        userId,
        userMessageId: message.message_id,
      });
      forwarded = copied;
    }

    // If user hides their profile on forwards (or forward fell back to copy),
    // send a compact info reply so the admin always knows who sent it.
    const isHiddenForward =
      forwarded?.forward_origin?.type === 'hidden_user' ||
      (!forwarded?.forward_from && forwarded?.forward_origin?.type !== 'user');

    if (isHiddenForward || isEdited) {
      const prefix = isEdited ? '✏️ <b>Edited message from:</b>\n' : '';
      const infoNote = await api.sendMessage(
        targetAdminId,
        `${prefix}${formatUserCard(from)}`,
        {
          parse_mode: 'HTML',
          reply_parameters: {
            message_id: forwarded.message_id,
            allow_sending_without_reply: true,
          },
        },
      );
      store.saveMapping(targetAdminId, infoNote.message_id, {
        userId,
        userMessageId: message.message_id,
      });
    }
  }

  async function forwardUserMessage(message, { isEdited = false } = {}) {
    let deliveredCount = 0;
    for (const targetAdminId of adminIds) {
      try {
        await forwardUserMessageToAdmin(targetAdminId, message, { isEdited });
        deliveredCount += 1;
      } catch (err) {
        logger.warn(`Could not forward user ${message.from.id} message to admin ${targetAdminId}: ${err.message}`);
      }
    }

    if (deliveredCount > 0) {
      store.incrementForwarded();
    }
  }

  async function handleUserMessage(message, { isEdited = false } = {}) {
    const from = message.from;
    if (!from || from.is_bot) {
      return;
    }

    const { user, isNew } = store.upsertUser(from);
    if (user.banned) {
      return;
    }

    const parsed = !isEdited ? parseCommand(message.text) : null;
    if (parsed?.command === 'start') {
      const welcomeHtml = [
        '<tg-emoji emoji-id="5397679249937155116">👋</tg-emoji> <b>Welcome to TRADORA <tg-emoji emoji-id="5852753450382659113">🔴</tg-emoji>LIVE HELPLINE!</b>',
        '',
        '<tg-emoji emoji-id="5440411975509096877">💬</tg-emoji> Send us your <b>message, question, or screenshot</b>.',
        '<tg-emoji emoji-id="6266794310671275367">💬</tg-emoji> Our support team will reply here <b>shortly</b>!',
        '',
        '<tg-emoji emoji-id="5206607081334906820">✔️</tg-emoji><tg-emoji emoji-id="5337080053119336309">👍</tg-emoji> <b>We\'re here to help!</b><tg-emoji emoji-id="5314504236132747481">⁉️</tg-emoji>',
      ].join('\n');

      const welcomeFallback = [
        '👋 <b>Welcome to TRADORA 🔴LIVE HELPLINE!</b>',
        '',
        '💬 Send us your <b>message, question, or screenshot</b>.',
        '💬 Our support team will reply here <b>shortly</b>!',
        '',
        '✔️👍 <b>We\'re here to help!</b>⁉️',
      ].join('\n');

      try {
        await api.sendMessage(message.chat.id, welcomeHtml, { parse_mode: 'HTML' });
      } catch (err) {
        logger.warn(`Welcome custom emoji send failed, falling back to plain welcome: ${err.message}`);
        await api.sendMessage(message.chat.id, welcomeFallback, { parse_mode: 'HTML' });
      }
      store.markUserAck(from.id);

      if (isNew) {
        for (const targetAdminId of adminIds) {
          try {
            const notice = await api.sendMessage(
              targetAdminId,
              `🆕 <b>New user started the bot</b>\n${formatUserCard(from)}`,
              { parse_mode: 'HTML' },
            );
            store.saveMapping(targetAdminId, notice.message_id, {
              userId: from.id,
              userMessageId: message.message_id,
            });
          } catch (err) {
            logger.warn(`Could not send new-user notice to admin ${targetAdminId}: ${err.message}`);
          }
        }
      }
      return;
    }

    await forwardUserMessage(message, { isEdited });

    if (!isEdited) {
      await sendLoadingEmoji(message.chat.id, message.media_group_id || null);
    }
  }

  async function deliverReplyToUser(adminMessage, targetUserId, targetUserMsgId = null) {
    const adminChatId = adminMessage.chat.id;
    const extra = targetUserMsgId
      ? {
          reply_parameters: {
            message_id: targetUserMsgId,
            allow_sending_without_reply: true,
          },
        }
      : {};

    try {
      try {
        await api.copyMessage(targetUserId, adminChatId, adminMessage.message_id, extra);
      } catch (err) {
        if (targetUserMsgId && /reply|message/i.test(err.message)) {
          await api.copyMessage(targetUserId, adminChatId, adminMessage.message_id);
        } else {
          throw err;
        }
      }

      await deletePendingLoadingEmojis(targetUserId);
      store.incrementReplies();
      await safeReact(adminChatId, adminMessage.message_id, '👍');
    } catch (err) {
      await api.sendMessage(
        adminChatId,
        `❌ Failed to send reply to UID <code>${targetUserId}</code>:\n<code>${escapeHtml(err.message)}</code>`,
        {
          parse_mode: 'HTML',
          reply_parameters: {
            message_id: adminMessage.message_id,
            allow_sending_without_reply: true,
          },
        },
      );
    }
  }

  function resolveAdminTargetId(message, argsText) {
    if (argsText) {
      const uid = Number(argsText.split(/\s+/)[0]);
      if (Number.isSafeInteger(uid) && uid > 0) {
        return uid;
      }
    }
    const resolved = resolveReplyTarget(message.reply_to_message, store, message.chat.id);
    return resolved?.userId || null;
  }

  async function handleAdminCommand(message, parsed) {
    const { command, argsText } = parsed;
    const adminChatId = message.chat.id;

    if (command === 'start' || command === 'help') {
      const helpText = [
        `🛡️ <b>${escapeHtml(botName)} — Admin Panel</b>`,
        '',
        '<b>How to reply to users:</b>',
        '• Simply <b>Reply</b> to any forwarded message (or user card) and your text, photo, video, voice, or file will be sent to that user from this bot.',
        '',
        '<b>Admin Commands:</b>',
        '• <code>/reply &lt;uid&gt; &lt;text&gt;</code> — Send a direct message to a user by UID',
        '• <code>/info</code> (reply or <code>/info &lt;uid&gt;</code>) — View user profile &amp; stats',
        '• <code>/ban</code> (reply or <code>/ban &lt;uid&gt;</code>) — Block a user from forwarding',
        '• <code>/unban</code> (reply or <code>/unban &lt;uid&gt;</code>) — Unblock a user',
        '• <code>/stats</code> — Bot usage summary',
      ].join('\n');
      await api.sendMessage(adminChatId, helpText, { parse_mode: 'HTML' });
      return;
    }

    if (command === 'stats') {
      const s = store.getStats();
      const text = [
        '📊 <b>Bot Statistics</b>',
        `• Active Admins: <b>${adminIds.length}</b>`,
        `• Total Users: <b>${s.totalUsers}</b>`,
        `• Banned Users: <b>${s.bannedUsers}</b>`,
        `• Forwarded Messages: <b>${s.totalForwarded}</b>`,
        `• Admin Replies Sent: <b>${s.totalReplies}</b>`,
      ].join('\n');
      await api.sendMessage(adminChatId, text, { parse_mode: 'HTML' });
      return;
    }

    if (command === 'info') {
      const targetId = resolveAdminTargetId(message, argsText);
      if (!targetId) {
        await api.sendMessage(adminChatId, '⚠️ Reply to a forwarded message or pass a UID: <code>/info 123456789</code>', {
          parse_mode: 'HTML',
        });
        return;
      }
      const user = store.getUser(targetId);
      if (!user) {
        await api.sendMessage(adminChatId, `ℹ️ UID <code>${targetId}</code> has no stored profile yet.`, {
          parse_mode: 'HTML',
        });
        return;
      }
      const fullName = [user.firstName, user.lastName].filter(Boolean).join(' ').trim() || 'Unknown';
      const username = user.username ? `@${escapeHtml(user.username)}` : '<i>None</i>';
      const text = [
        '👤 <b>User Info</b>',
        `• Name: <b>${escapeHtml(fullName)}</b>`,
        `• Username: ${username}`,
        `• UID: <code>${user.id}</code>`,
        `• Messages Sent: <b>${user.messageCount}</b>`,
        `• Banned: <b>${user.banned ? 'Yes' : 'No'}</b>`,
        `• First Seen: <code>${new Date(user.firstSeen).toISOString()}</code>`,
      ].join('\n');
      await api.sendMessage(adminChatId, text, { parse_mode: 'HTML' });
      return;
    }

    if (command === 'ban' || command === 'unban') {
      const targetId = resolveAdminTargetId(message, argsText);
      if (!targetId) {
        await api.sendMessage(
          adminChatId,
          `⚠️ Reply to a forwarded message or pass a UID: <code>/${command} 123456789</code>`,
          { parse_mode: 'HTML' },
        );
        return;
      }
      if (adminSet.has(targetId)) {
        await api.sendMessage(adminChatId, '⚠️ You cannot ban an admin ID.');
        return;
      }
      const isBan = command === 'ban';
      store.setUserBanned(targetId, isBan);
      await api.sendMessage(
        adminChatId,
        isBan
          ? `🚫 User <code>${targetId}</code> has been <b>banned</b>.`
          : `✅ User <code>${targetId}</code> has been <b>unbanned</b>.`,
        { parse_mode: 'HTML' },
      );
      return;
    }

    if (command === 'reply') {
      const match = message.text.match(/^\/reply(?:@[a-zA-Z0-9_]+)?\s+(\d+)\s+([\s\S]+)$/);
      if (!match) {
        await api.sendMessage(adminChatId, '⚠️ Usage: <code>/reply &lt;uid&gt; &lt;message&gt;</code>', {
          parse_mode: 'HTML',
        });
        return;
      }
      const targetId = Number(match[1]);
      const replyBody = match[2];
      const prefixLength = message.text.length - replyBody.length;
      const shiftedEntities = Array.isArray(message.entities)
        ? message.entities
            .filter((e) => e.offset >= prefixLength)
            .map((e) => ({ ...e, offset: e.offset - prefixLength }))
        : [];
      const extra = shiftedEntities.length > 0 ? { entities: shiftedEntities } : {};

      try {
        await api.sendMessage(targetId, replyBody, extra);
        await deletePendingLoadingEmojis(targetId);
        store.incrementReplies();
        await safeReact(adminChatId, message.message_id, '👍');
      } catch (err) {
        await api.sendMessage(
          adminChatId,
          `❌ Failed to send to UID <code>${targetId}</code>:\n<code>${escapeHtml(err.message)}</code>`,
          { parse_mode: 'HTML' },
        );
      }
      return;
    }

    await api.sendMessage(adminChatId, '❓ Unknown command. Send /help to see available admin commands.');
  }

  async function handleAdminMessage(message) {
    const adminChatId = message.chat.id;
    const parsed = parseCommand(message.text);
    if (parsed) {
      await handleAdminCommand(message, parsed);
      return;
    }

    if (!message.reply_to_message) {
      await api.sendMessage(
        adminChatId,
        '↩️ Please <b>reply</b> to a user’s forwarded message to respond, or use <code>/reply &lt;uid&gt; &lt;text&gt;</code>.',
        { parse_mode: 'HTML' },
      );
      return;
    }

    const target = resolveReplyTarget(message.reply_to_message, store, adminChatId);
    if (!target) {
      await api.sendMessage(
        adminChatId,
        '⚠️ Could not identify the user for that message. Reply directly to a forwarded user message or use <code>/reply &lt;uid&gt; &lt;text&gt;</code>.',
        { parse_mode: 'HTML' },
      );
      return;
    }

    await deliverReplyToUser(message, target.userId, target.userMessageId);
  }

  function reactionKey(r) {
    if (!r) return '';
    if (r.type === 'custom_emoji') return `custom:${r.custom_emoji_id}`;
    if (r.type === 'emoji') return `emoji:${r.emoji}`;
    return JSON.stringify(r);
  }

  async function handleAdminReaction(reactionUpdate) {
    const adminChatId = reactionUpdate.chat?.id;
    const actorId = reactionUpdate.user?.id || adminChatId;
    if (reactionUpdate.chat?.type !== 'private' || !adminSet.has(actorId)) {
      return;
    }

    const mapped = store.getMapping(adminChatId, reactionUpdate.message_id);
    if (!mapped || !mapped.userId || !mapped.userMessageId) {
      return;
    }

    const oldReactions = Array.isArray(reactionUpdate.old_reaction) ? reactionUpdate.old_reaction : [];
    const newReactions = Array.isArray(reactionUpdate.new_reaction) ? reactionUpdate.new_reaction : [];
    if (newReactions.length === 0) {
      try {
        await api.setMessageReaction(mapped.userId, mapped.userMessageId, []);
      } catch (err) {
        logger.warn(`Failed to clear reaction on user ${mapped.userId}: ${err.message}`);
      }
      return;
    }

    const oldKeys = new Set(oldReactions.map(reactionKey));
    const added = newReactions.find((r) => !oldKeys.has(reactionKey(r)));
    const targetReaction = added || newReactions[newReactions.length - 1];

    // Bots are limited to 1 reaction per message by Telegram; try the single target reaction directly
    // when multiple are present to avoid REACTIONS_TOO_MANY.
    const primaryPayload = newReactions.length === 1 ? newReactions : [targetReaction];

    let lastErr = null;
    try {
      await api.setMessageReaction(mapped.userId, mapped.userMessageId, primaryPayload);
      await deletePendingLoadingEmojis(mapped.userId);
      return;
    } catch (err) {
      lastErr = err;
    }

    if (targetReaction?.type === 'custom_emoji' && targetReaction.custom_emoji_id) {
      if (typeof api.getCustomEmojiStickers === 'function') {
        try {
          const stickers = await api.getCustomEmojiStickers([targetReaction.custom_emoji_id]);
          const fallbackEmoji = stickers?.[0]?.emoji;
          if (fallbackEmoji) {
            await api.setMessageReaction(mapped.userId, mapped.userMessageId, [
              { type: 'emoji', emoji: fallbackEmoji },
            ]);
            await deletePendingLoadingEmojis(mapped.userId);
            return;
          }
        } catch (fallbackErr) {
          lastErr = fallbackErr;
        }
      }

      logger.warn(
        `Telegram rejected custom_emoji reaction for user ${mapped.userId}: ${lastErr?.message || 'unknown error'}`,
      );
      await api.sendMessage(
        adminChatId,
        '⚠️ Telegram Bot API does not allow bots to set custom/premium emoji reactions on private user messages. Please use a standard reaction (e.g. 👍, ❤️, 🔥, 🎉, 🙏).',
        {
          reply_parameters: {
            message_id: reactionUpdate.message_id,
            allow_sending_without_reply: true,
          },
        },
      );
      return;
    }

    logger.warn(`Could not mirror admin reaction to user ${mapped.userId}: ${lastErr?.message || 'unknown error'}`);
  }

  /**
   * Process a single Telegram Update object.
   * @param {object} update Telegram Update.
   */
  return async function handleUpdate(update) {
    if (update.message_reaction) {
      await handleAdminReaction(update.message_reaction);
      return;
    }

    const message = update.message || update.edited_message;
    if (!message || !message.chat || message.chat.type !== 'private' || !message.from) {
      return;
    }

    const isEdited = Boolean(update.edited_message);

    if (adminSet.has(message.from.id)) {
      if (!isEdited) {
        await handleAdminMessage(message);
      }
      return;
    }

    await handleUserMessage(message, { isEdited });
  };
}
