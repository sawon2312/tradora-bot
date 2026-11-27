import fs from 'node:fs';
import path from 'node:path';

/**
 * Load configuration from `.env` (if present) and environment variables.
 * @param {string} [envPath] Optional path to a `.env` file.
 * @returns {{ botToken: string, adminId: number, adminIds: number[], botName: string, loadingEmojiId: string, loadingEmojiFallback: string, pollTimeoutSec: number, dataFile: string }}
 */
export function loadConfig(envPath = path.resolve(process.cwd(), '.env')) {
  if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(envPath);
  }

  const botToken = (process.env.BOT_TOKEN || '').trim();
  const adminIdsRaw = (process.env.ADMIN_IDS || process.env.ADMIN_ID || '').trim();
  const parsedIds = adminIdsRaw
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((id) => Number.isSafeInteger(id) && id > 0);
  const adminIds = [...new Set(parsedIds)];

  if (!botToken) {
    throw new Error('Missing BOT_TOKEN in .env or environment variables.');
  }
  if (adminIds.length === 0) {
    throw new Error(`Invalid ADMIN_IDS/ADMIN_ID "${adminIdsRaw}". Expected one or more positive Telegram numeric user IDs.`);
  }

  const pollTimeoutSec = Number(process.env.POLL_TIMEOUT_SEC ?? 30);

  return {
    botToken,
    adminId: adminIds[0],
    adminIds,
    botName: (process.env.BOT_NAME || 'TRADORA 🔴Live Helpline').trim(),
    loadingEmojiId: (process.env.LOADING_EMOJI_ID ?? '6154603635981423575').trim(),
    loadingEmojiFallback: (process.env.LOADING_EMOJI_FALLBACK || '⏳').trim(),
    pollTimeoutSec: Number.isFinite(pollTimeoutSec) && pollTimeoutSec > 0 ? Math.min(pollTimeoutSec, 50) : 30,
    dataFile: path.resolve(process.cwd(), process.env.DATA_FILE || 'data/store.json'),
    databaseUrl: (process.env.DATABASE_URL || '').trim(),
  };
}
