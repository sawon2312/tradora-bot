# TRADORA 🔴Live Helpline — Telegram Support Bot

A zero-dependency Node.js Telegram support bot with a **Forward & Reply** system.

## How It Works

1. **Users message the bot**: Any text, photo, video, document, voice note, or sticker sent to the bot is **forwarded** to the Admin (`ADMIN_ID`).
2. **Privacy-safe tracking**: Even if a user hides their account on forwarded messages, the bot sends an info card with their Name, Username, and UID, and persists the message mapping in `data/store.json`.
3. **Admin replies seamlessly**: Simply **Reply** to any forwarded message (or its info card) inside the bot chat. The bot copies your reply directly to the user from the main bot (without a "Forwarded from" tag) and reacts with `👍` when delivered.

## Running the Bot

Make sure Node.js v20.12+ (tested on v22.14.0) is installed.

- **Windows double-click**: Run `start.bat`
- **Terminal**:
  ```bash
  node src/index.js
  ```

## Admin Commands

- `/help` — Show admin instructions and commands
- `/reply <uid> <message>` — Send a direct message to a user by UID
- `/info` (reply to a forwarded message, or `/info <uid>`) — View user profile & message count
- `/ban` / `/unban` (reply to a forwarded message, or `/ban <uid>`) — Block or unblock a user
- `/stats` — View total users, forwarded messages, and replies sent

## Running Tests

```bash
node --test tests/bot.test.js
```
