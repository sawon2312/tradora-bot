/**
 * Error raised when the Telegram Bot API returns `ok: false`.
 */
export class TelegramApiError extends Error {
  /**
   * @param {string} method Bot API method name.
   * @param {number} errorCode Telegram error code.
   * @param {string} description Human-readable error description.
   * @param {number} [retryAfter] Optional flood-wait seconds.
   */
  constructor(method, errorCode, description, retryAfter = 0) {
    super(`Telegram ${method} failed (${errorCode}): ${description}`);
    this.name = 'TelegramApiError';
    this.method = method;
    this.errorCode = errorCode;
    this.description = description;
    this.retryAfter = retryAfter;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Minimal, zero-dependency Telegram Bot API client using Node's native fetch.
 */
export class TelegramClient {
  /**
   * @param {string} token Telegram Bot API token.
   */
  constructor(token) {
    this.baseUrl = `https://api.telegram.org/bot${token}`;
  }

  /**
   * Invoke a Telegram Bot API method.
   * @param {string} method Method name (e.g. `sendMessage`).
   * @param {object} [payload] JSON request body.
   * @param {{ timeoutMs?: number, retryOnFlood?: boolean }} [options] Request options.
   */
  async call(method, payload = {}, options = {}) {
    const timeoutMs = options.timeoutMs ?? 15000;
    const retryOnFlood = options.retryOnFlood ?? true;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(`${this.baseUrl}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const data = await response.json();
      if (!data.ok) {
        const retryAfter = Number(data.parameters?.retry_after) || 0;
        if (retryOnFlood && data.error_code === 429 && retryAfter > 0 && retryAfter <= 10) {
          await sleep(retryAfter * 1000);
          return this.call(method, payload, { ...options, retryOnFlood: false });
        }
        throw new TelegramApiError(
          method,
          data.error_code || response.status,
          data.description || 'Unknown Telegram API error',
          retryAfter,
        );
      }

      return data.result;
    } finally {
      clearTimeout(timer);
    }
  }

  getMe() {
    return this.call('getMe');
  }

  deleteWebhook(dropPendingUpdates = false) {
    return this.call('deleteWebhook', { drop_pending_updates: dropPendingUpdates });
  }

  getUpdates(offset, timeoutSec = 30) {
    return this.call(
      'getUpdates',
      {
        offset,
        timeout: timeoutSec,
        allowed_updates: ['message', 'edited_message', 'message_reaction'],
      },
      { timeoutMs: (timeoutSec + 15) * 1000 },
    );
  }

  sendMessage(chatId, text, extra = {}) {
    return this.call('sendMessage', {
      chat_id: chatId,
      text,
      ...extra,
    });
  }

  forwardMessage(chatId, fromChatId, messageId, extra = {}) {
    return this.call('forwardMessage', {
      chat_id: chatId,
      from_chat_id: fromChatId,
      message_id: messageId,
      ...extra,
    });
  }

  copyMessage(chatId, fromChatId, messageId, extra = {}) {
    return this.call('copyMessage', {
      chat_id: chatId,
      from_chat_id: fromChatId,
      message_id: messageId,
      ...extra,
    });
  }

  setMessageReaction(chatId, messageId, reactionInput) {
    const reaction = Array.isArray(reactionInput)
      ? reactionInput
      : reactionInput
        ? [{ type: 'emoji', emoji: reactionInput }]
        : [];
    return this.call('setMessageReaction', {
      chat_id: chatId,
      message_id: messageId,
      reaction,
    });
  }

  getCustomEmojiStickers(customEmojiIds) {
    return this.call('getCustomEmojiStickers', {
      custom_emoji_ids: customEmojiIds,
    });
  }

  deleteMessage(chatId, messageId) {
    return this.call('deleteMessage', {
      chat_id: chatId,
      message_id: messageId,
    });
  }
}
