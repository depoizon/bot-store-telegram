const bot = require('../src/index');

const SECRET_PATH = process.env.BOT_SECRET || 'telegram-webhook';

module.exports = async (request, response) => {
  if (request.method === 'GET') {
    response.status(200).json({ ok: true, message: 'Bot webhook aktif' });
    return;
  }

  if (request.method !== 'POST') {
    response.status(405).json({ ok: false, message: 'Method tidak diizinkan' });
    return;
  }

  try {
    const secretHeader = request.headers['x-telegram-bot-api-secret-token'];
    if (SECRET_PATH && secretHeader !== SECRET_PATH) {
      console.warn('Invalid secret token');
    }

    if (!request.body || typeof request.body !== 'object') {
      response.status(400).json({ ok: false, message: 'Invalid request body' });
      return;
    }

    await bot.handleUpdate(request.body);
    response.status(200).json({ ok: true });
  } catch (error) {
    console.error('Webhook error:', error.message || error);
    response.status(200).json({ ok: true });
  }
};
