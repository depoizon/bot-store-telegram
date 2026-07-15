require('dotenv').config();

const BOT_TOKEN = process.env.BOT_TOKEN;
const WEBHOOK_URL = process.env.WEBHOOK_URL;
const SECRET_PATH = process.env.BOT_SECRET || 'telegram-webhook';

module.exports = async (request, response) => {
  if (!BOT_TOKEN) {
    response.status(500).json({ ok: false, message: 'BOT_TOKEN belum diisi.' });
    return;
  }

  if (!WEBHOOK_URL) {
    response.status(500).json({ ok: false, message: 'WEBHOOK_URL belum diisi.' });
    return;
  }

  try {
    const telegramUrl = `https://api.telegram.org/bot${BOT_TOKEN}/setWebhook`;
    const result = await fetch(telegramUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: WEBHOOK_URL,
        secret_token: SECRET_PATH,
        allowed_updates: ['message', 'callback_query'],
        drop_pending_updates: true
      })
    });

    const data = await result.json();
    response.status(200).json({
      ok: data.ok,
      message: data.ok ? 'Webhook berhasil diatur!' : data.description,
      webhook_url: WEBHOOK_URL
    });
  } catch (error) {
    response.status(500).json({ ok: false, message: error.message });
  }
};
