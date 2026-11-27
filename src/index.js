import http from 'node:http';
import { loadConfig } from './config.js';
import { JsonStore } from './store.js';
import { PostgresStore } from './pg-store.js';
import { TelegramClient } from './telegram.js';
import { createBotHandler } from './bot.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function startHealthServerIfNeeded() {
  const port = Number(process.env.PORT);
  if (!Number.isSafeInteger(port) || port <= 0) {
    return null;
  }
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('OK');
  });
  server.listen(port, '0.0.0.0', () => {
    console.log(`Health server listening on port ${port}`);
  });
  return server;
}

async function main() {
  const config = loadConfig();
  const store = config.databaseUrl
    ? new PostgresStore(config.databaseUrl, { seedFile: config.dataFile })
    : new JsonStore(config.dataFile);
  await store.load();
  console.log(
    `[${config.botName}] Storage: ${config.databaseUrl ? 'PostgreSQL (Neon)' : `Local JSON (${config.dataFile})`}`,
  );

  const healthServer = startHealthServerIfNeeded();
  const api = new TelegramClient(config.botToken);
  const handleUpdate = createBotHandler({ api, store, config });

  // Ensure polling works even if a webhook was previously attached.
  await api.deleteWebhook(false);
  const me = await api.getMe();
  console.log(`[${config.botName}] Bot started as @${me.username} (ID: ${me.id})`);
  console.log(`[${config.botName}] Forwarding user messages to Admin UIDs: ${config.adminIds.join(', ')}`);

  let running = true;
  const shutdown = (signal) => {
    if (!running) return;
    running = false;
    console.log(`\nReceived ${signal}. Shutting down gracefully...`);
    if (healthServer) {
      healthServer.close();
    }
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  let offset = store.getOffset();

  while (running) {
    try {
      const updates = await api.getUpdates(offset, config.pollTimeoutSec);
      for (const update of updates) {
        try {
          await handleUpdate(update);
        } catch (err) {
          console.error(`Error handling update ${update.update_id}:`, err);
        }
        offset = update.update_id + 1;
        store.setOffset(offset);
      }
    } catch (err) {
      if (!running) break;
      console.error('Polling error:', err.message);
      await sleep(3000);
    }
  }

  if (typeof store.close === 'function') {
    await store.close();
  }
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
