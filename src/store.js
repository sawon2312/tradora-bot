import fs from 'node:fs';
import path from 'node:path';

const MAX_MAPPINGS = 20000;

/**
 * Persistent JSON store for message-ID mappings, user profiles, bans, and polling offset.
 */
export class JsonStore {
  /**
   * @param {string} filePath Absolute path to the JSON storage file.
   */
  constructor(filePath) {
    this.filePath = filePath;
    this.state = {
      offset: 0,
      users: {},
      messages: {},
      stats: {
        totalForwarded: 0,
        totalReplies: 0,
      },
    };
  }

  /**
   * Load persisted state from disk if present.
   */
  load() {
    if (!fs.existsSync(this.filePath)) {
      return;
    }
    const raw = fs.readFileSync(this.filePath, 'utf8').trim();
    if (!raw) {
      return;
    }
    const parsed = JSON.parse(raw);
    this.state = {
      offset: Number(parsed.offset) || 0,
      users: parsed.users && typeof parsed.users === 'object' ? parsed.users : {},
      messages: parsed.messages && typeof parsed.messages === 'object' ? parsed.messages : {},
      stats: {
        totalForwarded: Number(parsed.stats?.totalForwarded) || 0,
        totalReplies: Number(parsed.stats?.totalReplies) || 0,
      },
    };
  }

  /**
   * Atomically persist state to disk.
   */
  save() {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  getOffset() {
    return this.state.offset;
  }

  setOffset(offset) {
    this.state.offset = offset;
    this.save();
  }

  /**
   * Create or update a user record and return `{ user, isNew }`.
   * @param {object} from Telegram User object.
   * @param {number} [now] Current epoch ms.
   */
  upsertUser(from, now = Date.now()) {
    const key = String(from.id);
    const existing = this.state.users[key];
    const isNew = !existing;

    this.state.users[key] = {
      id: from.id,
      firstName: from.first_name || '',
      lastName: from.last_name || '',
      username: from.username || '',
      languageCode: from.language_code || '',
      firstSeen: existing?.firstSeen || now,
      lastSeen: now,
      lastAckAt: existing?.lastAckAt || 0,
      pendingLoadingMsgIds: Array.isArray(existing?.pendingLoadingMsgIds) ? existing.pendingLoadingMsgIds : [],
      lastMediaGroupId: existing?.lastMediaGroupId || null,
      messageCount: (existing?.messageCount || 0) + 1,
      banned: Boolean(existing?.banned),
    };

    this.save();
    return { user: this.state.users[key], isNew };
  }

  getUser(userId) {
    return this.state.users[String(userId)] || null;
  }

  setUserBanned(userId, banned) {
    const key = String(userId);
    const existing = this.state.users[key];
    if (!existing) {
      this.state.users[key] = {
        id: Number(userId),
        firstName: '',
        lastName: '',
        username: '',
        languageCode: '',
        firstSeen: Date.now(),
        lastSeen: Date.now(),
        lastAckAt: 0,
        pendingLoadingMsgIds: [],
        lastMediaGroupId: null,
        messageCount: 0,
        banned: Boolean(banned),
      };
    } else {
      existing.banned = Boolean(banned);
    }
    this.save();
    return this.state.users[key];
  }

  markUserAck(userId, now = Date.now()) {
    const user = this.state.users[String(userId)];
    if (user) {
      user.lastAckAt = now;
      this.save();
    }
  }

  /**
   * Track a pending loading-emoji message ID sent to a user.
   * @param {number} userId User ID.
   * @param {number} messageId Bot's loading-emoji message ID in user chat.
   * @param {string | null} [mediaGroupId] Optional album ID to avoid duplicate spinners per album.
   */
  addPendingLoadingMsg(userId, messageId, mediaGroupId = null) {
    const user = this.state.users[String(userId)];
    if (!user) return;
    if (!Array.isArray(user.pendingLoadingMsgIds)) {
      user.pendingLoadingMsgIds = [];
    }
    user.pendingLoadingMsgIds.push(Number(messageId));
    if (mediaGroupId) {
      user.lastMediaGroupId = String(mediaGroupId);
    }
    this.save();
  }

  /**
   * Return and clear all pending loading-emoji message IDs for a user.
   * @param {number} userId User ID.
   * @returns {number[]}
   */
  consumePendingLoadingMsgs(userId) {
    const user = this.state.users[String(userId)];
    if (!user || !Array.isArray(user.pendingLoadingMsgIds) || user.pendingLoadingMsgIds.length === 0) {
      return [];
    }
    const ids = [...user.pendingLoadingMsgIds];
    user.pendingLoadingMsgIds = [];
    user.lastMediaGroupId = null;
    this.save();
    return ids;
  }

  /**
   * Map a bot-sent message ID in an admin chat back to the originating user and message ID.
   * Keyed by `<adminChatId>:<adminMessageId>` so multiple admin chats never collide.
   * @param {number} adminChatId Admin chat ID.
   * @param {number} adminMessageId Message ID inside that admin chat.
   * @param {{ userId: number, userMessageId?: number }} target Target user metadata.
   */
  saveMapping(adminChatId, adminMessageId, target) {
    const key = `${adminChatId}:${adminMessageId}`;
    this.state.messages[key] = {
      userId: Number(target.userId),
      userMessageId: target.userMessageId ? Number(target.userMessageId) : null,
      timestamp: Date.now(),
    };

    // Trim oldest entries if map grows beyond MAX_MAPPINGS.
    const keys = Object.keys(this.state.messages);
    if (keys.length > MAX_MAPPINGS) {
      const overflow = keys.length - MAX_MAPPINGS;
      for (let i = 0; i < overflow; i += 1) {
        delete this.state.messages[keys[i]];
      }
    }

    this.save();
  }

  getMapping(adminChatId, adminMessageId) {
    return (
      this.state.messages[`${adminChatId}:${adminMessageId}`] ||
      this.state.messages[String(adminMessageId)] ||
      null
    );
  }

  incrementForwarded() {
    this.state.stats.totalForwarded += 1;
    this.save();
  }

  incrementReplies() {
    this.state.stats.totalReplies += 1;
    this.save();
  }

  getStats() {
    const allUsers = Object.values(this.state.users);
    const bannedUsers = allUsers.filter((u) => u.banned).length;
    return {
      totalUsers: allUsers.length,
      bannedUsers,
      totalForwarded: this.state.stats.totalForwarded,
      totalReplies: this.state.stats.totalReplies,
      mappedMessages: Object.keys(this.state.messages).length,
    };
  }
}
