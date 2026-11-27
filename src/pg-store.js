import fs from 'node:fs';
import pg from 'pg';

const { Pool } = pg;
const MAX_MAPPINGS = 20000;

/**
 * Durable PostgreSQL store backed by Neon (or any Postgres instance).
 * Keeps an in-memory cache for synchronous reads while serializing writes to Postgres.
 */
export class PostgresStore {
  /**
   * @param {string} connectionString PostgreSQL connection string.
   * @param {{ seedFile?: string | null, logger?: Console, pool?: object }} [options]
   */
  constructor(connectionString, options = {}) {
    this.connectionString = connectionString;
    this.seedFile = options.seedFile || null;
    this.logger = options.logger || console;
    this.pool =
      options.pool ||
      new Pool({
        connectionString,
        max: 5,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 15000,
      });

    this.state = {
      offset: 0,
      users: {},
      messages: {},
      stats: {
        totalForwarded: 0,
        totalReplies: 0,
      },
    };
    this._writeChain = Promise.resolve();
  }

  _enqueue(task) {
    this._writeChain = this._writeChain
      .then(() => task())
      .catch((err) => {
        this.logger.error('PostgreSQL persistence error:', err.message);
      });
  }

  async flush() {
    await this._writeChain;
  }

  async close() {
    await this.flush();
    await this.pool.end();
  }

  /**
   * Ensure tables exist and hydrate in-memory state from PostgreSQL.
   */
  async load() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS bot_state (
        key TEXT PRIMARY KEY,
        value BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bot_users (
        id BIGINT PRIMARY KEY,
        first_name TEXT NOT NULL DEFAULT '',
        last_name TEXT NOT NULL DEFAULT '',
        username TEXT NOT NULL DEFAULT '',
        language_code TEXT NOT NULL DEFAULT '',
        first_seen BIGINT NOT NULL,
        last_seen BIGINT NOT NULL,
        last_ack_at BIGINT NOT NULL DEFAULT 0,
        pending_loading_msg_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
        last_media_group_id TEXT,
        message_count INTEGER NOT NULL DEFAULT 0,
        banned BOOLEAN NOT NULL DEFAULT FALSE
      );
      CREATE TABLE IF NOT EXISTS bot_messages (
        mapping_key TEXT PRIMARY KEY,
        user_id BIGINT NOT NULL,
        user_message_id BIGINT,
        created_at BIGINT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bot_messages_created_at ON bot_messages (created_at DESC);
    `);

    const [stateRes, usersRes, msgsRes] = await Promise.all([
      this.pool.query('SELECT key, value FROM bot_state'),
      this.pool.query('SELECT * FROM bot_users'),
      this.pool.query(
        'SELECT mapping_key, user_id, user_message_id, created_at FROM bot_messages ORDER BY created_at DESC LIMIT $1',
        [MAX_MAPPINGS],
      ),
    ]);

    const isDbEmpty =
      stateRes.rows.length === 0 && usersRes.rows.length === 0 && msgsRes.rows.length === 0;

    if (isDbEmpty && this.seedFile && fs.existsSync(this.seedFile)) {
      await this._importSeedFile(this.seedFile);
      return;
    }

    for (const row of stateRes.rows) {
      const val = Number(row.value) || 0;
      if (row.key === 'offset') this.state.offset = val;
      if (row.key === 'total_forwarded') this.state.stats.totalForwarded = val;
      if (row.key === 'total_replies') this.state.stats.totalReplies = val;
    }

    for (const row of usersRes.rows) {
      const id = Number(row.id);
      this.state.users[String(id)] = {
        id,
        firstName: row.first_name || '',
        lastName: row.last_name || '',
        username: row.username || '',
        languageCode: row.language_code || '',
        firstSeen: Number(row.first_seen) || Date.now(),
        lastSeen: Number(row.last_seen) || Date.now(),
        lastAckAt: Number(row.last_ack_at) || 0,
        pendingLoadingMsgIds: Array.isArray(row.pending_loading_msg_ids)
          ? row.pending_loading_msg_ids.map(Number)
          : [],
        lastMediaGroupId: row.last_media_group_id || null,
        messageCount: Number(row.message_count) || 0,
        banned: Boolean(row.banned),
      };
    }

    // Store oldest -> newest in memory so trimming order matches JsonStore.
    for (const row of [...msgsRes.rows].reverse()) {
      this.state.messages[row.mapping_key] = {
        userId: Number(row.user_id),
        userMessageId: row.user_message_id != null ? Number(row.user_message_id) : null,
        timestamp: Number(row.created_at) || Date.now(),
      };
    }
  }

  async _importSeedFile(seedFile) {
    try {
      const raw = fs.readFileSync(seedFile, 'utf8').trim();
      if (!raw) return;
      const parsed = JSON.parse(raw);

      this.state.offset = Number(parsed.offset) || 0;
      this.state.stats.totalForwarded = Number(parsed.stats?.totalForwarded) || 0;
      this.state.stats.totalReplies = Number(parsed.stats?.totalReplies) || 0;

      await this._upsertState('offset', this.state.offset);
      await this._upsertState('total_forwarded', this.state.stats.totalForwarded);
      await this._upsertState('total_replies', this.state.stats.totalReplies);

      if (parsed.users && typeof parsed.users === 'object') {
        for (const [key, user] of Object.entries(parsed.users)) {
          this.state.users[key] = user;
          await this._upsertUserRow(user);
        }
      }

      if (parsed.messages && typeof parsed.messages === 'object') {
        for (const [key, mapping] of Object.entries(parsed.messages)) {
          this.state.messages[key] = mapping;
          await this.pool.query(
            `INSERT INTO bot_messages (mapping_key, user_id, user_message_id, created_at)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (mapping_key) DO UPDATE SET
               user_id = EXCLUDED.user_id,
               user_message_id = EXCLUDED.user_message_id,
               created_at = EXCLUDED.created_at`,
            [key, mapping.userId, mapping.userMessageId ?? null, mapping.timestamp || Date.now()],
          );
        }
      }

      this.logger.log(`Migrated existing local data from ${seedFile} into PostgreSQL.`);
    } catch (err) {
      this.logger.warn(`Could not import seed file ${seedFile}: ${err.message}`);
    }
  }

  _upsertState(key, value) {
    return this.pool.query(
      `INSERT INTO bot_state (key, value)
       VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [key, Number(value) || 0],
    );
  }

  _upsertUserRow(user) {
    return this.pool.query(
      `INSERT INTO bot_users (
        id, first_name, last_name, username, language_code,
        first_seen, last_seen, last_ack_at, pending_loading_msg_ids,
        last_media_group_id, message_count, banned
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12)
      ON CONFLICT (id) DO UPDATE SET
        first_name = EXCLUDED.first_name,
        last_name = EXCLUDED.last_name,
        username = EXCLUDED.username,
        language_code = EXCLUDED.language_code,
        last_seen = EXCLUDED.last_seen,
        last_ack_at = EXCLUDED.last_ack_at,
        pending_loading_msg_ids = EXCLUDED.pending_loading_msg_ids,
        last_media_group_id = EXCLUDED.last_media_group_id,
        message_count = EXCLUDED.message_count,
        banned = EXCLUDED.banned`,
      [
        user.id,
        user.firstName || '',
        user.lastName || '',
        user.username || '',
        user.languageCode || '',
        user.firstSeen || Date.now(),
        user.lastSeen || Date.now(),
        user.lastAckAt || 0,
        JSON.stringify(user.pendingLoadingMsgIds || []),
        user.lastMediaGroupId || null,
        user.messageCount || 0,
        Boolean(user.banned),
      ],
    );
  }

  getOffset() {
    return this.state.offset;
  }

  setOffset(offset) {
    this.state.offset = offset;
    this._enqueue(() => this._upsertState('offset', offset));
  }

  upsertUser(from, now = Date.now()) {
    const key = String(from.id);
    const existing = this.state.users[key];
    const isNew = !existing;

    const user = {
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

    this.state.users[key] = user;
    this._enqueue(() => this._upsertUserRow(user));
    return { user, isNew };
  }

  getUser(userId) {
    return this.state.users[String(userId)] || null;
  }

  setUserBanned(userId, banned) {
    const key = String(userId);
    const existing = this.state.users[key];
    const user = existing
      ? { ...existing, banned: Boolean(banned) }
      : {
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

    this.state.users[key] = user;
    this._enqueue(() => this._upsertUserRow(user));
    return user;
  }

  markUserAck(userId, now = Date.now()) {
    const user = this.state.users[String(userId)];
    if (user) {
      user.lastAckAt = now;
      this._enqueue(() =>
        this.pool.query('UPDATE bot_users SET last_ack_at = $2 WHERE id = $1', [user.id, now]),
      );
    }
  }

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
    const idsJson = JSON.stringify(user.pendingLoadingMsgIds);
    const groupVal = user.lastMediaGroupId;
    this._enqueue(() =>
      this.pool.query(
        'UPDATE bot_users SET pending_loading_msg_ids = $2::jsonb, last_media_group_id = $3 WHERE id = $1',
        [user.id, idsJson, groupVal],
      ),
    );
  }

  consumePendingLoadingMsgs(userId) {
    const user = this.state.users[String(userId)];
    if (!user || !Array.isArray(user.pendingLoadingMsgIds) || user.pendingLoadingMsgIds.length === 0) {
      return [];
    }
    const ids = [...user.pendingLoadingMsgIds];
    user.pendingLoadingMsgIds = [];
    user.lastMediaGroupId = null;
    this._enqueue(() =>
      this.pool.query(
        "UPDATE bot_users SET pending_loading_msg_ids = '[]'::jsonb, last_media_group_id = NULL WHERE id = $1",
        [user.id],
      ),
    );
    return ids;
  }

  saveMapping(adminChatId, adminMessageId, target) {
    const key = `${adminChatId}:${adminMessageId}`;
    const entry = {
      userId: Number(target.userId),
      userMessageId: target.userMessageId ? Number(target.userMessageId) : null,
      timestamp: Date.now(),
    };
    this.state.messages[key] = entry;

    const keys = Object.keys(this.state.messages);
    if (keys.length > MAX_MAPPINGS) {
      const overflow = keys.length - MAX_MAPPINGS;
      for (let i = 0; i < overflow; i += 1) {
        delete this.state.messages[keys[i]];
      }
    }

    this._enqueue(() =>
      this.pool.query(
        `INSERT INTO bot_messages (mapping_key, user_id, user_message_id, created_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (mapping_key) DO UPDATE SET
           user_id = EXCLUDED.user_id,
           user_message_id = EXCLUDED.user_message_id,
           created_at = EXCLUDED.created_at`,
        [key, entry.userId, entry.userMessageId, entry.timestamp],
      ),
    );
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
    const val = this.state.stats.totalForwarded;
    this._enqueue(() => this._upsertState('total_forwarded', val));
  }

  incrementReplies() {
    this.state.stats.totalReplies += 1;
    const val = this.state.stats.totalReplies;
    this._enqueue(() => this._upsertState('total_replies', val));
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
