const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Telegraf, Markup } = require('telegraf');
const QRCode = require('qrcode');
require('dotenv').config();

const botToken = process.env.BOT_TOKEN;
const ownerId = process.env.OWNER_ID;
const developerId = process.env.DEVELOPER_ID;
const adminIds = [ownerId, developerId].filter(Boolean).map(String);
const storeName = process.env.STORE_NAME || 'Toko Digital';
const paymentInfo = process.env.PAYMENT_INFO || 'Hubungi admin untuk pembayaran.';
const qrisText = process.env.QRIS_TEXT || '00020101021126610014COM.GO-JEK.WWW01189360091434481656930210G4481656930303UMI51440014ID.CO.QRIS.WWW0215ID10265393264900303UMI5204899953033605802ID5925Crew_store, Digital & Kre6010PEKALONGAN61055117362070703A0163044693';
const ownerUsername = process.env.OWNER_USERNAME || '';
const menuIconUrl = process.env.MENU_ICON_URL || 'https://e.top4top.io/p_3840ywgm11.jpg';
const dataDir = path.join(__dirname, '..');
const ownerUrl = ownerUsername ? `https://t.me/${ownerUsername.replace(/^@/, '')}` : null;
const sourceProductsPath = path.join(__dirname, '..', 'products.json');
const productsPath = path.join(dataDir, 'products.json');
const ordersPath = path.join(dataDir, 'orders.json');
const settingsPath = path.join(dataDir, 'settings.json');
const usersPath = path.join(dataDir, 'users.json');
const kvUrl = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const kvToken = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const isVercel = Boolean(process.env.VERCEL || process.env.VERCEL_URL);
const useKvStorage = Boolean(kvUrl && kvToken) || isVercel;
const DEFAULT_LANG = 'id';
const SUPPORTED_LANGS = ['id', 'en'];

if (!botToken) {
  throw new Error('BOT_TOKEN belum diisi. Salin .env.example menjadi .env lalu isi token bot.');
}

const bot = new Telegraf(botToken);
const adminSessions = new Map();
const catalogSessions = new Map();
const lastBotMessages = new Map();

const formatRupiah = (value) => new Intl.NumberFormat('id-ID', {
  style: 'currency',
  currency: 'IDR',
  maximumFractionDigits: 0
}).format(value);

const crc16 = (value) => {
  let crc = 0xffff;

  for (let index = 0; index < value.length; index += 1) {
    crc ^= value.charCodeAt(index) << 8;

    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1;
      crc &= 0xffff;
    }
  }

  return crc.toString(16).toUpperCase().padStart(4, '0');
};

const createDynamicQris = (amount) => {
  const cleanQris = qrisText.trim().replace(/6304[0-9A-Fa-f]{4}$/, '').replace('010211', '010212');
  const amountText = String(amount);
  const amountTag = `54${amountText.length.toString().padStart(2, '0')}${amountText}`;
  const payload = `${cleanQris.replace(/5802ID/, `${amountTag}5802ID`)}6304`;

  return `${payload}${crc16(payload)}`;
};

const storageKey = (filePath) => `bot:${path.basename(filePath, '.json')}`;

const memoryStore = new Map();

const kvRequest = async (command) => {
  if (!kvUrl || !kvToken) {
    const [cmd, key, value] = command;
    if (cmd === 'GET') return { result: memoryStore.get(key) ?? null };
    if (cmd === 'SET') { memoryStore.set(key, value); return { result: 'OK' }; }
    return { result: null };
  }

  const response = await fetch(kvUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${kvToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(command)
  });

  if (!response.ok) {
    throw new Error(`KV storage error: ${response.status}`);
  }

  return response.json();
};

const readLocalJson = async (filePath, fallback) => {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return fallback;
  }
};

const readJson = async (filePath, fallback) => {
  try {
    if (useKvStorage) {
      const data = await kvRequest(['GET', storageKey(filePath)]);
      const value = data.result;

      if (value === null || value === undefined) {
        const local = await readLocalJson(filePath, null);
        if (local !== null) {
          await kvRequest(['SET', storageKey(filePath), JSON.stringify(local)]);
          return local;
        }
        return fallback;
      }

      return typeof value === 'string' ? JSON.parse(value) : value;
    }

    return readLocalJson(filePath, fallback);
  } catch {
    return fallback;
  }
};

const writeJson = async (filePath, data) => {
  if (useKvStorage) {
    await kvRequest(['SET', storageKey(filePath), JSON.stringify(data)]);
    return;
  }

  await fs.writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`);
};

const ensureJson = async (filePath, fallback) => {
  if (useKvStorage) {
    const data = await readJson(filePath, null);
    const isProductsFile = path.basename(filePath) === 'products.json';
    const hasNoProductStock = isProductsFile && Array.isArray(data) && data.reduce((total, product) => total + productStock(product).length, 0) === 0;
    const shouldSeed = data === null || (isProductsFile && Array.isArray(data) && data.length === 0) || hasNoProductStock;

    if (shouldSeed) {
      await writeJson(filePath, fallback);
    }

    return;
  }

  try {
    await fs.access(filePath);
  } catch {
    try {
      await writeJson(filePath, fallback);
    } catch {}
  }
};

const ensureData = async () => {
  const products = await readLocalJson(sourceProductsPath, []);

  await ensureJson(productsPath, products);
  await ensureJson(ordersPath, []);
  await ensureJson(settingsPath, { mode: 'public', bannedUsers: [] });
  await ensureJson(usersPath, {});

  const users = await readJson(usersPath, {});
  const orders = await readJson(ordersPath, []);
  let changed = false;

  for (const order of orders) {
    const id = String(order.userId || '');

    if (!id || users[id]) {
      continue;
    }

    users[id] = {
      id: order.userId,
      username: order.username || '',
      firstName: '',
      language: DEFAULT_LANG,
      createdAt: order.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    changed = true;
  }

  if (changed) {
    await writeUsers(users);
  }
};

const getProducts = async () => {
  await ensureData();
  return readJson(productsPath, []);
};

const getOrders = async () => {
  await ensureData();
  return readJson(ordersPath, []);
};

const getSettings = async () => {
  await ensureData();
  return readJson(settingsPath, { mode: 'public', bannedUsers: [] });
};

const writeSettings = async (settings) => {
  await writeJson(settingsPath, settings);
};

const getUsers = async () => {
  await ensureData();
  return readJson(usersPath, {});
};

const writeUsers = async (users) => {
  await writeJson(usersPath, users);
};

const registerUser = async (from) => {
  if (!from?.id) {
    return null;
  }

  const users = await getUsers();
  const id = String(from.id);
  const existing = users[id] || {};
  users[id] = {
    id: from.id,
    username: from.username || existing.username || '',
    firstName: from.first_name || existing.firstName || '',
    language: existing.language || DEFAULT_LANG,
    updatedAt: new Date().toISOString(),
    createdAt: existing.createdAt || new Date().toISOString()
  };
  await writeUsers(users);
  return users[id];
};

const getUserLanguage = async (userId) => {
  const users = await getUsers();
  return users[String(userId)]?.language || DEFAULT_LANG;
};

const setUserLanguage = async (userId, lang) => {
  if (!SUPPORTED_LANGS.includes(lang)) {
    return;
  }

  const users = await getUsers();
  const id = String(userId);
  users[id] = users[id] || {
    id: userId,
    username: '',
    firstName: '',
    language: DEFAULT_LANG,
    createdAt: new Date().toISOString()
  };
  users[id].language = lang;
  users[id].updatedAt = new Date().toISOString();
  await writeUsers(users);
};

const getAllUserIds = async () => {
  const users = await getUsers();
  const orders = await getOrders();
  const ids = new Set([
    ...Object.keys(users),
    ...orders.map((order) => String(order.userId)).filter(Boolean)
  ]);

  return [...ids];
};

const translations = {
  id: {
    banned: 'Akun kamu dibanned dan tidak bisa memakai bot ini.',
    bannedShort: 'Akun kamu dibanned.',
    selfMode: 'Bot sedang mode self. Hanya admin, owner, dan developer yang bisa memakai bot.',
    selfModeShort: 'Bot sedang mode self.',
    loading: 'Memuat...',
    welcome: `👋 Halo, selamat datang di ${storeName}!\n\nAku siap bantu kamu belanja produk digital dengan cepat dan nyaman.\n\n✨ Pilih menu di bawah ya:\n🛍️ Katalog untuk lihat produk\n📦 Pesanan Saya untuk cek status order\n📝 Cara Beli untuk panduan transaksi\n🌐 Bahasa untuk ganti bahasa\n💬 Bantuan kalau butuh owner`,
    catalog: '🛍️ Katalog',
    myOrders: '📦 Pesanan Saya',
    howToBuy: '📝 Cara Beli',
    help: '💬 Bantuan',
    language: '🌐 Bahasa',
    adminPanel: '🛠️ Admin Panel',
    home: '🏠 Home',
    back: '⬅️ Kembali',
    stockEmpty: '😔 Stok sedang kosong. Cek lagi nanti atau hubungi owner ya.',
    noOrders: '📦 Kamu belum punya pesanan. Yuk lihat katalog dulu.',
    orderStatus: '📌 Status',
    guide: '╭─ 〔 CARA BELI 〕 ─╮\n│ 1. Tekan menu 🛍️ Katalog\n│ 2. Pilih list produk\n│ 3. Pilih variasi/durasi produk\n│ 4. Tekan tombol 🛒 Beli\n│ 5. Scan QRIS yang dikirim bot\n│ 6. Nominal QRIS otomatis sesuai harga\n│ 7. Setelah bayar, tekan ✅ Saya sudah membayar\n│ 8. Tunggu admin accept pembayaran\n│ 9. Jika sudah di-ACC, stok/data akun dikirim otomatis\n╰───────────────────────╯\n\nJika ada kendala, tekan tombol Bantuan untuk chat owner.',
    helpText: '💬 Butuh bantuan? Tekan tombol owner di bawah.',
    contactOwner: '💬 Pesan Owner',
    askOwner: '💬 Tanya Owner',
    buy: '🛒 Beli',
    paid: '✅ Saya sudah membayar',
    cancel: '❌ Cancel',
    productListTitle: 'CREW PRODUCT LIST',
    page: 'Page',
    totalProducts: 'Total',
    products: 'produk',
    pickProduct: 'Pilih nomor produk lewat tombol di bawah.',
    totalVariants: 'Total variasi',
    pickVariant: 'Pilih variasi produk lewat tombol di bawah.',
    stock: 'Stok',
    orderCreated: 'Pesanan dibuat.',
    orderCreatedTitle: 'berhasil dibuat',
    product: 'Produk',
    total: 'Total',
    scanQris: 'Scan QRIS ini. Nominal sudah otomatis sesuai harga produk.',
    afterPay: 'Jika sudah transfer, tekan tombol di bawah.',
    orderNotFound: 'Pesanan tidak ditemukan.',
    orderProcessed: 'Pesanan sudah diproses.',
    orderCancelled: 'Pesanan dibatalkan.',
    orderCancelledTitle: 'dibatalkan',
    paymentSent: 'Pembayaran dikirim ke admin.',
    paymentChecking: '⏳ Pembayaran sedang dicek admin...',
    paymentReceived: '✅ Laporan pembayaran diterima. Mohon tunggu konfirmasi admin ya.',
    noPendingOrder: 'Tidak ada pesanan yang menunggu pembayaran.',
    proofReceived: '✅ Bukti pembayaran untuk pesanan #{id} sudah diterima. Mohon tunggu konfirmasi admin ya.',
    paymentConfirmed: '🎉 Pembayaran dikonfirmasi!',
    yourItem: 'Barang kamu:',
    thanks: `Terima kasih sudah belanja di ${storeName}.`,
    orderRejected: '😔 Pesanan #{id} ditolak. Kalau pembayaran sudah benar, silakan hubungi owner ya.',
    productEmpty: 'Produk kosong atau tidak ditemukan. Buka katalog lagi ya.',
    productEmptyShort: 'Produk kosong atau tidak ditemukan.',
    languageMenu: '🌐 Pilih bahasa bot / Choose bot language',
    languageSetId: '✅ Bahasa diganti ke Bahasa Indonesia.',
    languageSetEn: '✅ Language changed to English.',
    currentLanguage: 'Bahasa saat ini',
    indonesian: '🇮🇩 Indonesia',
    english: '🇬🇧 English',
    broadcastAll: '📢 Broadcast ke Semua User',
    broadcastPrompt: '📢 Kirim pesan broadcast ke SEMUA user bot.\n\nKetik isi pesan yang mau dikirim.',
    broadcastEmpty: 'Pesan broadcast tidak boleh kosong.',
    broadcastDone: '✅ Broadcast terkirim ke {sent} user.\n❌ Gagal: {failed}\n👥 Total target: {total}',
    broadcastInfo: '📢 Info dari',
    adminOnly: 'Khusus admin.',
    mainMenuLabel: 'Menu utama:'
  },
  en: {
    banned: 'Your account is banned and cannot use this bot.',
    bannedShort: 'Your account is banned.',
    selfMode: 'Bot is in self mode. Only admin, owner, and developer can use the bot.',
    selfModeShort: 'Bot is in self mode.',
    loading: 'Loading...',
    welcome: `👋 Hello, welcome to ${storeName}!\n\nI am ready to help you buy digital products quickly and easily.\n\n✨ Choose a menu below:\n🛍️ Catalog to browse products\n📦 My Orders to check order status\n📝 How to Buy for purchase guide\n🌐 Language to switch language\n💬 Help if you need the owner`,
    catalog: '🛍️ Catalog',
    myOrders: '📦 My Orders',
    howToBuy: '📝 How to Buy',
    help: '💬 Help',
    language: '🌐 Language',
    adminPanel: '🛠️ Admin Panel',
    home: '🏠 Home',
    back: '⬅️ Back',
    stockEmpty: '😔 Stock is currently empty. Check again later or contact the owner.',
    noOrders: '📦 You have no orders yet. Browse the catalog first.',
    orderStatus: '📌 Status',
    guide: '╭─ 〔 HOW TO BUY 〕 ─╮\n│ 1. Open 🛍️ Catalog menu\n│ 2. Choose a product list\n│ 3. Choose product variant/duration\n│ 4. Press 🛒 Buy\n│ 5. Scan the QRIS sent by the bot\n│ 6. QRIS amount matches the product price\n│ 7. After paying, press ✅ I have paid\n│ 8. Wait for admin payment approval\n│ 9. After approved, stock/account data is sent automatically\n╰───────────────────────╯\n\nIf you have issues, press Help to chat with the owner.',
    helpText: '💬 Need help? Press the owner button below.',
    contactOwner: '💬 Message Owner',
    askOwner: '💬 Ask Owner',
    buy: '🛒 Buy',
    paid: '✅ I have paid',
    cancel: '❌ Cancel',
    productListTitle: 'CREW PRODUCT LIST',
    page: 'Page',
    totalProducts: 'Total',
    products: 'products',
    pickProduct: 'Choose a product number using the buttons below.',
    totalVariants: 'Total variants',
    pickVariant: 'Choose a product variant using the buttons below.',
    stock: 'Stock',
    orderCreated: 'Order created.',
    orderCreatedTitle: 'created successfully',
    product: 'Product',
    total: 'Total',
    scanQris: 'Scan this QRIS. Amount already matches the product price.',
    afterPay: 'After transfer, press the button below.',
    orderNotFound: 'Order not found.',
    orderProcessed: 'Order already processed.',
    orderCancelled: 'Order cancelled.',
    orderCancelledTitle: 'cancelled',
    paymentSent: 'Payment sent to admin.',
    paymentChecking: '⏳ Payment is being checked by admin...',
    paymentReceived: '✅ Payment report received. Please wait for admin confirmation.',
    noPendingOrder: 'No order waiting for payment.',
    proofReceived: '✅ Payment proof for order #{id} received. Please wait for admin confirmation.',
    paymentConfirmed: '🎉 Payment confirmed!',
    yourItem: 'Your item:',
    thanks: `Thank you for shopping at ${storeName}.`,
    orderRejected: '😔 Order #{id} was rejected. If payment is correct, please contact the owner.',
    productEmpty: 'Product is empty or not found. Please open the catalog again.',
    productEmptyShort: 'Product is empty or not found.',
    languageMenu: '🌐 Pilih bahasa bot / Choose bot language',
    languageSetId: '✅ Bahasa diganti ke Bahasa Indonesia.',
    languageSetEn: '✅ Language changed to English.',
    currentLanguage: 'Current language',
    indonesian: '🇮🇩 Indonesia',
    english: '🇬🇧 English',
    broadcastAll: '📢 Broadcast All Users',
    broadcastPrompt: '📢 Send a broadcast message to ALL bot users.\n\nType the message to send.',
    broadcastEmpty: 'Broadcast message cannot be empty.',
    broadcastDone: '✅ Broadcast sent to {sent} users.\n❌ Failed: {failed}\n👥 Total targets: {total}',
    broadcastInfo: '📢 Info from',
    adminOnly: 'Admin only.',
    mainMenuLabel: 'Main menu:'
  }
};

const t = (lang, key, vars = {}) => {
  const table = translations[SUPPORTED_LANGS.includes(lang) ? lang : DEFAULT_LANG] || translations.id;
  let text = table[key] ?? translations.id[key] ?? key;

  for (const [name, value] of Object.entries(vars)) {
    text = text.replaceAll(`{${name}}`, String(value));
  }

  return text;
};

const langOf = async (ctx) => {
  if (!ctx.from?.id) {
    return DEFAULT_LANG;
  }

  return getUserLanguage(ctx.from.id);
};

const isAdmin = (ctx) => adminIds.includes(String(ctx.from.id));

bot.use(async (ctx, next) => {
  if (ctx.from) {
    try {
      await registerUser(ctx.from);
    } catch {}
  }

  if (!ctx.from || isAdmin(ctx)) {
    await next();
    return;
  }

  const settings = await getSettings();
  const userId = String(ctx.from.id);
  const lang = await getUserLanguage(ctx.from.id);

  if ((settings.bannedUsers || []).includes(userId)) {
    if (ctx.callbackQuery) {
      await ctx.answerCbQuery(t(lang, 'bannedShort'));
      return;
    }

    await ctx.reply(t(lang, 'banned'));
    return;
  }

  if (settings.mode === 'self') {
    if (ctx.callbackQuery) {
      await ctx.answerCbQuery(t(lang, 'selfModeShort'));
      return;
    }

    await ctx.reply(t(lang, 'selfMode'));
    return;
  }

  await next();
});

const sendAdmins = async (ctx, message, extra) => {
  for (const adminId of adminIds) {
    try {
      await ctx.telegram.sendMessage(adminId, message, extra);
    } catch {}
  }
};

const editOrReply = async (ctx, message, extra) => {
  if (ctx.callbackQuery?.message) {
    try {
      await ctx.deleteMessage();
    } catch {}
  }

  await replyClean(ctx, message, extra);
};

const deleteLastBotMessage = async (ctx) => {
  const messageId = lastBotMessages.get(ctx.chat?.id);

  if (!messageId) {
    return;
  }

  try {
    await ctx.telegram.deleteMessage(ctx.chat.id, messageId);
  } catch {}
};

const trackBotMessage = (ctx, message) => {
  if (ctx.chat?.id && message?.message_id) {
    lastBotMessages.set(ctx.chat.id, message.message_id);
  }
};

const replyClean = async (ctx, message, extra) => {
  await deleteLastBotMessage(ctx);
  const sent = await ctx.reply(message, extra);
  trackBotMessage(ctx, sent);
  return sent;
};

const replyMenu = async (ctx, message, extra) => {
  await deleteLastBotMessage(ctx);

  try {
    const sent = await ctx.replyWithPhoto(menuIconUrl, { caption: message, ...extra });
    trackBotMessage(ctx, sent);
    return;
  } catch {}

  const sent = await ctx.reply(message, extra);
  trackBotMessage(ctx, sent);
};

const createProductId = (name) => name
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-|-$/g, '') || Date.now().toString();

const createOrderId = () => `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

const clampPage = (page, totalItems, pageSize = 10) => Math.min(Math.max(Number(page) || 0, 0), Math.max(0, Math.ceil(totalItems / pageSize) - 1));

const parseProductInput = (text) => {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const data = {};

  for (const line of lines) {
    const [key, ...valueParts] = line.split(':');

    if (!key || !valueParts.length) {
      continue;
    }

    data[key.trim().toLowerCase()] = valueParts.join(':').trim();
  }

  return data;
};

const productIcon = (product) => product.icon || '🛍️';

const productStock = (product) => (Array.isArray(product.stock) ? product.stock : []);

const productCard = (product) => [`🆔 ${product.id}`, `${productIcon(product)} ${product.name}`, `💰 ${formatRupiah(product.price)}`, `📦 Stok: ${productStock(product).length}`, `📝 ${product.description}`].join('\n');

const productButtonLabel = (product) => `${productIcon(product)} ${product.name}`;

const compactProductLine = (product, index) => `◽ ${index + 1}. ${productButtonLabel(product)}\n   ${formatRupiah(product.price)} • Stok ${productStock(product).length}`;

const productBaseName = (product) => (product.groupName || product.name)
  .replace(/\b\d+\s*(hari|day|days|bulan|month|months|tahun|year|years)\b/gi, '')
  .replace(/\b(akun|privat|private|via|x premium|garansi|ideal)\b/gi, '')
  .replace(/\s+/g, ' ')
  .trim()
  .toUpperCase();

const productVariantName = (product) => product.name.replace(new RegExp(productBaseName(product).split(' ').join('.*'), 'i'), '').trim() || product.description.split('.')[0] || product.name;

const groupProducts = (products) => Object.values(products.reduce((groups, product) => {
  const name = productBaseName(product);
  groups[name] = groups[name] || { name, icon: productIcon(product), products: [] };
  groups[name].products.push(product);
  return groups;
}, {}));

const productListMessage = (groups, page = 0, lang = DEFAULT_LANG) => {
  const pageSize = 10;
  const totalPages = Math.max(1, Math.ceil(groups.length / pageSize));
  const items = groups.slice(page * pageSize, page * pageSize + pageSize);

  return [
    `╭─ 〔 ${t(lang, 'productListTitle')} 〕 ─╮`,
    `│ ${t(lang, 'page')} ${page + 1}/${totalPages}  •  ${t(lang, 'totalProducts')} ${groups.length} ${t(lang, 'products')}`,
    '├────────────────────────',
    ...items.map((group, index) => `│ ${page * pageSize + index + 1} │ ${group.name}`),
    '╰───────────────────────╯',
    t(lang, 'pickProduct')
  ].join('\n');
};

const adminProductListMessage = (products, page = 0) => {
  const pageSize = 10;
  const totalPages = Math.max(1, Math.ceil(products.length / pageSize));
  const items = products.slice(page * pageSize, page * pageSize + pageSize);

  return [
    '╭─ 〔 CREW ADMIN PRODUCT 〕 ─╮',
    `│ Page ${page + 1}/${totalPages}  •  Total ${products.length} produk`,
    '├────────────────────────',
    ...items.map((product, index) => `│ ${page * pageSize + index + 1} │ ${product.name.toUpperCase()} • Stok ${productStock(product).length}`),
    '╰───────────────────────╯',
    'Pilih nomor produk lewat tombol di bawah.'
  ].join('\n');
};

const catalogKeyboard = (groups, page = 0, lang = DEFAULT_LANG) => {
  const pageSize = 10;
  const start = page * pageSize;
  const buttons = groups.slice(start, start + pageSize).map((group, index) => Markup.button.callback(String(start + index + 1), `catalog:group:${start + index}`));
  const rows = [];

  for (let index = 0; index < buttons.length; index += 5) {
    rows.push(buttons.slice(index, index + 5));
  }

  const navigation = [];

  if (page > 0) {
    navigation.push(Markup.button.callback('⬅️', `catalog:page:${page - 1}`));
  }

  if (start + pageSize < groups.length) {
    navigation.push(Markup.button.callback('➡️', `catalog:page:${page + 1}`));
  }

  if (navigation.length) {
    rows.push(navigation);
  }

  rows.push([Markup.button.callback(t(lang, 'home'), 'menu:home')]);
  return Markup.inlineKeyboard(rows);
};

const variantKeyboard = (group, lang = DEFAULT_LANG) => Markup.inlineKeyboard([
  ...group.products.map((product) => [Markup.button.callback(`${productVariantName(product)} • ${formatRupiah(product.price)}`, `catalog:item:${product.id}`)]),
  [Markup.button.callback(t(lang, 'back'), 'catalog:list'), Markup.button.callback(t(lang, 'home'), 'menu:home')]
]);

const productDetailButtons = (product, lang = DEFAULT_LANG) => Markup.inlineKeyboard([
  [Markup.button.callback(`${t(lang, 'buy')} ${productIcon(product)}`, `buy:${product.id}`)],
  [Markup.button.callback(t(lang, 'back'), 'catalog:list'), ownerButton(t(lang, 'askOwner'))]
]);

const paymentButtons = (orderId, lang = DEFAULT_LANG) => Markup.inlineKeyboard([
  [Markup.button.callback(t(lang, 'paid'), `paid:${orderId}`)],
  [Markup.button.callback(t(lang, 'cancel'), `cancel_order:${orderId}`), ownerButton(t(lang, 'askOwner'))]
]);

const formatStockList = (product) => {
  if (!productStock(product).length) {
    return '❌ Stok habis';
  }

  return productStock(product).map((item, index) => `${index + 1}. ${item}`).join('\n');
};

const parseStockText = (text) => text
  .split(/[\n,]+/)
  .map((item) => item.trim().replace(/^\d+[.)]\s*/, ''))
  .filter(Boolean);

const stockManageMessage = (product) => [`📦 Kelola Stok`, '', `${productIcon(product)} ${product.name}`, `Jumlah stok realtime: ${productStock(product).length}`, '', formatStockList(product), '', 'Untuk mengubah stok: tekan Update Data Stok, lalu kirim ulang teks stok bernomor yang sudah kamu edit.'].join('\n');

const addProductMenu = () => Markup.inlineKeyboard([
  [Markup.button.callback('🆕 Buat List Produk Baru', 'admin:add_product:new')],
  [Markup.button.callback('➕ Tambah Variasi/Durasi', 'admin:add_product:variant')],
  [Markup.button.callback('⬅️ Kembali', 'admin:panel')]
]);

const productGroupSelectKeyboard = (groups) => Markup.inlineKeyboard([
  ...groups.map((group, index) => [Markup.button.callback(`${index + 1}. ${group.name}`, `admin:add_variant_group:${index}`)]),
  [Markup.button.callback('⬅️ Kembali', 'admin:add_product')]
]);

const productGroupDeleteKeyboard = (groups) => Markup.inlineKeyboard([
  ...groups.map((group, index) => [Markup.button.callback(`${index + 1}. ${group.name}`, `admin:delete_group:${index}`)]),
  [Markup.button.callback('⬅️ Kembali', 'admin:panel')]
]);

const adminProductMenu = () => Markup.inlineKeyboard([
  [Markup.button.callback('➕ Tambah Produk', 'admin:add_product')],
  [Markup.button.callback('📋 Kelola Produk', 'admin:list_products')],
  [Markup.button.callback('🧹 Hapus List Produk', 'admin:delete_group_menu')],
  [Markup.button.callback('🔐 Mode Bot', 'admin:bot_mode')],
  [Markup.button.callback('🚫 Ban User', 'admin:ban_user'), Markup.button.callback('✅ Unban User', 'admin:unban_user')],
  [Markup.button.callback('📢 Broadcast ke Semua User', 'admin:broadcast')],
  [Markup.button.callback('🏠 Home', 'menu:home')]
]);

const productManageButtons = (productId) => Markup.inlineKeyboard([
  [Markup.button.callback('✏️ Ubah Data Produk', `admin:edit_product:${productId}`)],
  [Markup.button.callback('📦 Kelola Stok', `admin:stock_menu:${productId}`)],
  [Markup.button.callback('🗑️ Hapus Produk', `admin:delete_product:${productId}`)],
  [Markup.button.callback('⬅️ Kembali ke List Produk', 'admin:list_products')]
]);

const productEditButtons = (productId) => Markup.inlineKeyboard([
  [Markup.button.callback('🏷️ Ubah Nama', `admin:edit_field:name:${productId}`), Markup.button.callback('💰 Ubah Harga', `admin:edit_field:price:${productId}`)],
  [Markup.button.callback('📝 Ubah Deskripsi', `admin:edit_field:description:${productId}`)],
  [Markup.button.callback('⬅️ Kembali', `admin:show_product:${productId}`)]
]);

const productStockButtons = (productId) => Markup.inlineKeyboard([
  [Markup.button.callback('➕ Tambah Stok', `admin:add_stock:${productId}`)],
  [Markup.button.callback('✏️ Update Data Stok', `admin:set_stock:${productId}`)],
  [Markup.button.callback('🧹 Kosongkan Stok', `admin:clear_stock:${productId}`)],
  [Markup.button.callback('⬅️ Kembali', `admin:show_product:${productId}`)]
]);

const adminProductsKeyboard = (products, page = 0) => {
  const pageSize = 10;
  const start = page * pageSize;
  const buttons = products.slice(start, start + pageSize).map((product, index) => Markup.button.callback(String(start + index + 1), `admin:show_product:${product.id}`));
  const rows = [];

  for (let index = 0; index < buttons.length; index += 5) {
    rows.push(buttons.slice(index, index + 5));
  }

  const navigation = [];

  if (page > 0) {
    navigation.push(Markup.button.callback('⬅️ Preview', `admin:products_page:${page - 1}`));
  }

  if (start + pageSize < products.length) {
    navigation.push(Markup.button.callback('➡️ Next', `admin:products_page:${page + 1}`));
  }

  if (navigation.length) {
    rows.push(navigation);
  }

  rows.push([Markup.button.callback('🏠 Home', 'menu:home'), Markup.button.callback('🛠️ Admin Panel', 'admin:panel')]);
  return Markup.inlineKeyboard(rows);
};

const mainMenu = (ctx, lang = DEFAULT_LANG) => {
  const rows = [
    [Markup.button.callback(t(lang, 'catalog'), 'menu:catalog'), Markup.button.callback(t(lang, 'myOrders'), 'menu:orders')],
    [Markup.button.callback(t(lang, 'howToBuy'), 'menu:guide'), Markup.button.callback(t(lang, 'language'), 'menu:language')],
    [ownerUrl ? Markup.button.url(t(lang, 'help'), ownerUrl) : Markup.button.callback(t(lang, 'help'), 'menu:help')]
  ];

  if (isAdmin(ctx)) {
    rows.push([Markup.button.callback(t(lang, 'adminPanel'), 'admin:panel')]);
  }

  return Markup.inlineKeyboard(rows);
};

const ownerButton = (label = '💬 Pesan Owner') => ownerUrl
  ? Markup.button.url(label, ownerUrl)
  : Markup.button.callback(label, 'contact_owner');

const ownerButtons = (lang = DEFAULT_LANG) => Markup.inlineKeyboard([
  ownerButton(t(lang, 'contactOwner'))
]);

const languageMenu = (lang = DEFAULT_LANG) => Markup.inlineKeyboard([
  [Markup.button.callback(t(lang, 'indonesian'), 'lang:id'), Markup.button.callback(t(lang, 'english'), 'lang:en')],
  [Markup.button.callback(t(lang, 'back'), 'menu:home')]
]);

const welcomeMessage = (lang = DEFAULT_LANG) => t(lang, 'welcome');

bot.start(async (ctx) => {
  await registerUser(ctx.from);
  const lang = await langOf(ctx);
  await replyMenu(ctx, welcomeMessage(lang), mainMenu(ctx, lang));
});

bot.action('menu:home', async (ctx) => {
  catalogSessions.delete(ctx.from.id);
  adminSessions.delete(ctx.from.id);
  const lang = await langOf(ctx);
  await ctx.answerCbQuery(t(lang, 'loading'));
  await replyMenu(ctx, welcomeMessage(lang), mainMenu(ctx, lang));
});

bot.action('menu:language', async (ctx) => {
  const lang = await langOf(ctx);
  await ctx.answerCbQuery(t(lang, 'loading'));
  await editOrReply(ctx, `${t(lang, 'languageMenu')}\n\n${t(lang, 'currentLanguage')}: ${lang === 'en' ? t(lang, 'english') : t(lang, 'indonesian')}`, languageMenu(lang));
});

bot.action(/^lang:(id|en)$/, async (ctx) => {
  const nextLang = ctx.match[1];
  await setUserLanguage(ctx.from.id, nextLang);
  await ctx.answerCbQuery(nextLang === 'en' ? t('en', 'languageSetEn') : t('id', 'languageSetId'));
  await replyMenu(ctx, welcomeMessage(nextLang), mainMenu(ctx, nextLang));
});

const sendCatalog = async (ctx, page = 0) => {
  const lang = await langOf(ctx);
  const products = await getProducts();
  const availableProducts = products.filter((product) => productStock(product).length > 0);

  if (!availableProducts.length) {
    await editOrReply(ctx, t(lang, 'stockEmpty'), ownerButtons(lang));
    return;
  }

  const groups = groupProducts(availableProducts);
  const safePage = clampPage(page, groups.length);
  catalogSessions.set(ctx.from.id, { page: safePage });
  await replyMenu(ctx, productListMessage(groups, safePage, lang), catalogKeyboard(groups, safePage, lang));
};

bot.action('menu:catalog', async (ctx) => {
  const lang = await langOf(ctx);
  await ctx.answerCbQuery(t(lang, 'loading'));
  await sendCatalog(ctx);
});

bot.action(/^catalog:page:(\d+)$/, async (ctx) => {
  const lang = await langOf(ctx);
  await ctx.answerCbQuery(t(lang, 'loading'));
  await sendCatalog(ctx, Number(ctx.match[1]));
});

bot.hears(['Katalog', '🛍️ Katalog', 'Catalog', '🛍️ Catalog'], async (ctx) => {
  await sendCatalog(ctx);
});

bot.action('menu:guide', async (ctx) => {
  const lang = await langOf(ctx);
  await ctx.answerCbQuery(t(lang, 'loading'));
  await editOrReply(ctx, t(lang, 'guide'), Markup.inlineKeyboard([[Markup.button.callback(t(lang, 'back'), 'menu:home')]]));
});

bot.action('menu:help', async (ctx) => {
  const lang = await langOf(ctx);
  await ctx.answerCbQuery(t(lang, 'loading'));
  await editOrReply(ctx, t(lang, 'helpText'), Markup.inlineKeyboard([[ownerButton(t(lang, 'contactOwner'))], [Markup.button.callback(t(lang, 'back'), 'menu:home')]]));
});

bot.action('menu:orders', async (ctx) => {
  const lang = await langOf(ctx);
  const orders = await getOrders();
  const userOrders = orders.filter((order) => order.userId === ctx.from.id).slice(-5).reverse();
  await ctx.answerCbQuery(t(lang, 'loading'));

  if (!userOrders.length) {
    await editOrReply(ctx, t(lang, 'noOrders'), Markup.inlineKeyboard([[Markup.button.callback(t(lang, 'catalog'), 'menu:catalog')], [Markup.button.callback(t(lang, 'back'), 'menu:home')]]));
    return;
  }

  await editOrReply(ctx, userOrders.map((order) => `#${order.id}\n🛍️ ${order.productName}\n${t(lang, 'orderStatus')}: ${order.status}`).join('\n\n'), Markup.inlineKeyboard([[Markup.button.callback(t(lang, 'back'), 'menu:home')]]));
});

bot.hears(['Cara Beli', '📝 Cara Beli', 'How to Buy', '📝 How to Buy'], async (ctx) => {
  const lang = await langOf(ctx);
  await replyClean(ctx, t(lang, 'guide'), mainMenu(ctx, lang));
});

bot.hears(['Bantuan', '💬 Bantuan', 'Help', '💬 Help'], async (ctx) => {
  const lang = await langOf(ctx);
  await ctx.reply(t(lang, 'helpText'), ownerButtons(lang));
});

bot.action(/^catalog:group:(\d+)$/, async (ctx) => {
  const lang = await langOf(ctx);
  const products = await getProducts();
  const groups = groupProducts(products.filter((product) => productStock(product).length > 0));
  const group = groups[Number(ctx.match[1])];

  if (!group) {
    await ctx.answerCbQuery(t(lang, 'productEmptyShort'));
    return;
  }

  await ctx.answerCbQuery(t(lang, 'loading'));
  await editOrReply(ctx, [`╭─ 〔 ${group.name} 〕 ─╮`, `│ ${t(lang, 'totalVariants')}: ${group.products.length}`, '╰───────────────────────╯', t(lang, 'pickVariant')].join('\n'), variantKeyboard(group, lang));
});

bot.action(/^catalog:item:(.+)$/, async (ctx) => {
  const lang = await langOf(ctx);
  const products = await getProducts();
  const product = products.find((item) => item.id === ctx.match[1] && productStock(item).length > 0);

  if (!product) {
    await ctx.answerCbQuery(t(lang, 'productEmptyShort'));
    return;
  }

  catalogSessions.set(ctx.from.id, { ...(catalogSessions.get(ctx.from.id) || { page: 0 }), selectedProductId: product.id });
  await ctx.answerCbQuery(t(lang, 'loading'));
  await editOrReply(
    ctx,
    [`${productIcon(product)} ${product.name}`, '', `💰 ${formatRupiah(product.price)}`, `📦 ${t(lang, 'stock')}: ${productStock(product).length}`, '', `📝 ${product.description}`].join('\n'),
    productDetailButtons(product, lang)
  );
});

bot.action('catalog:list', async (ctx) => {
  const lang = await langOf(ctx);
  const products = await getProducts();
  const availableProducts = products.filter((product) => productStock(product).length > 0);
  const session = catalogSessions.get(ctx.from.id) || { page: 0 };

  if (!availableProducts.length) {
    await ctx.answerCbQuery(t(lang, 'stockEmpty'));
    await ctx.reply(t(lang, 'stockEmpty'), ownerButtons(lang));
    return;
  }

  const groups = groupProducts(availableProducts);
  session.page = clampPage(session.page, groups.length);
  session.selectedProductId = null;
  catalogSessions.set(ctx.from.id, session);
  await ctx.answerCbQuery(t(lang, 'loading'));
  await editOrReply(ctx, productListMessage(groups, session.page, lang), catalogKeyboard(groups, session.page, lang));
});

bot.hears(['➡️ Selanjutnya', '⬅️ Sebelumnya', '⬅️ Kembali ke Katalog'], async (ctx) => {
  const products = await getProducts();
  const availableProducts = products.filter((product) => productStock(product).length > 0);
  const session = catalogSessions.get(ctx.from.id) || { page: 0 };

  if (ctx.message.text === '➡️ Selanjutnya') {
    session.page += 1;
  }

  if (ctx.message.text === '⬅️ Sebelumnya') {
    session.page = Math.max(0, session.page - 1);
  }

  if (ctx.message.text === '⬅️ Kembali ke Katalog') {
    session.selectedProductId = null;
  }

  const groups = groupProducts(availableProducts);
  session.page = clampPage(session.page, groups.length);
  catalogSessions.set(ctx.from.id, session);
  await replyMenu(ctx, productListMessage(groups, session.page), catalogKeyboard(groups, session.page));
});

bot.hears(['➡️ Produk Selanjutnya', '⬅️ Produk Sebelumnya'], async (ctx) => {
  if (!isAdmin(ctx)) {
    return;
  }

  const session = adminSessions.get(ctx.from.id);

  if (session?.action !== 'manage_products') {
    return;
  }

  const products = await getProducts();

  if (ctx.message.text === '➡️ Produk Selanjutnya') {
    session.page += 1;
  }

  if (ctx.message.text === '⬅️ Produk Sebelumnya') {
    session.page = Math.max(0, session.page - 1);
  }

  session.page = clampPage(session.page, products.length);
  adminSessions.set(ctx.from.id, session);
  await replyMenu(
    ctx,
    adminProductListMessage(products, session.page),
    adminProductsKeyboard(products, session.page)
  );
});

bot.hears(/^\d+$/, async (ctx, next) => {
  const products = await getProducts();
  const adminSession = adminSessions.get(ctx.from.id);

  if (isAdmin(ctx) && adminSession && adminSession.action !== 'manage_products') {
    await next();
    return;
  }

  if (isAdmin(ctx) && adminSession?.action === 'manage_products') {
    const product = products[Number(ctx.message.text) - 1];

    if (!product) {
      await ctx.reply('Produk tidak ditemukan. Pilih nomor yang ada di list.');
      return;
    }

    await replyClean(ctx, productCard(product), productManageButtons(product.id));
    return;
  }

  const availableProducts = products.filter((product) => productStock(product).length > 0);
  const product = availableProducts[Number(ctx.message.text) - 1];

  if (!product) {
    await ctx.reply('Produk tidak ditemukan. Pilih nomor yang ada di list.');
    return;
  }

  const lang = await langOf(ctx);
  catalogSessions.set(ctx.from.id, { ...(catalogSessions.get(ctx.from.id) || { page: 0 }), selectedProductId: product.id });
  await ctx.reply(
    [`${productIcon(product)} ${product.name}`, '', `💰 ${formatRupiah(product.price)}`, `📦 ${t(lang, 'stock')}: ${productStock(product).length}`, '', `📝 ${product.description}`].join('\n'),
    productDetailButtons(product, lang)
  );
});

bot.hears(['🏠 Menu Utama', '🏠 Home', 'Main Menu'], async (ctx) => {
  catalogSessions.delete(ctx.from.id);
  adminSessions.delete(ctx.from.id);
  const lang = await langOf(ctx);
  await ctx.reply(t(lang, 'mainMenuLabel'), mainMenu(ctx, lang));
});

bot.hears(['Pesanan Saya', '📦 Pesanan Saya', 'My Orders', '📦 My Orders'], async (ctx) => {
  const lang = await langOf(ctx);
  const orders = await getOrders();
  const userOrders = orders.filter((order) => order.userId === ctx.from.id).slice(-5).reverse();

  if (!userOrders.length) {
    await ctx.reply(t(lang, 'noOrders'), mainMenu(ctx, lang));
    return;
  }

  await ctx.reply(userOrders.map((order) => `#${order.id}\n🛍️ ${order.productName}\n${t(lang, 'orderStatus')}: ${order.status}`).join('\n\n'), mainMenu(ctx, lang));
});

bot.hears(['🛒 Beli Produk Ini', '🛒 Buy This Product'], async (ctx) => {
  const lang = await langOf(ctx);
  const session = catalogSessions.get(ctx.from.id);
  const productId = session?.selectedProductId;
  const products = await getProducts();
  const product = products.find((item) => item.id === productId);

  if (!product || productStock(product).length === 0) {
    await ctx.reply(t(lang, 'productEmpty'), mainMenu(ctx, lang));
    return;
  }

  const orders = await getOrders();
  const order = {
    id: createOrderId(),
    userId: ctx.from.id,
    username: ctx.from.username || ctx.from.first_name,
    productId: product.id,
    productName: product.name,
    price: product.price,
    status: 'Menunggu pembayaran',
    createdAt: new Date().toISOString()
  };

  orders.push(order);
  await writeJson(ordersPath, orders);
  await registerUser(ctx.from);
  const qrisBuffer = await QRCode.toBuffer(createDynamicQris(product.price), { margin: 1, width: 360 });
  await ctx.replyWithPhoto(
    { source: qrisBuffer },
    {
      caption: [`✅ #${order.id} ${t(lang, 'orderCreatedTitle')}`, '', `🛍️ ${t(lang, 'product')}: ${product.name}`, `💰 ${t(lang, 'total')}: ${formatRupiah(product.price)}`, '', t(lang, 'scanQris'), '', t(lang, 'afterPay')].join('\n'),
      ...paymentButtons(order.id, lang)
    }
  );
});

bot.action(/^buy:(.+)$/, async (ctx) => {
  const lang = await langOf(ctx);
  const productId = ctx.match[1];
  const products = await getProducts();
  const product = products.find((item) => item.id === productId);

  if (!product || productStock(product).length === 0) {
    await ctx.answerCbQuery(t(lang, 'productEmptyShort'));
    return;
  }

  const orders = await getOrders();
  const order = {
    id: createOrderId(),
    userId: ctx.from.id,
    username: ctx.from.username || ctx.from.first_name,
    productId: product.id,
    productName: product.name,
    price: product.price,
    status: 'Menunggu pembayaran',
    createdAt: new Date().toISOString()
  };

  orders.push(order);
  await writeJson(ordersPath, orders);
  await registerUser(ctx.from);
  const qrisBuffer = await QRCode.toBuffer(createDynamicQris(product.price), { margin: 1, width: 360 });
  await ctx.answerCbQuery(t(lang, 'orderCreated'));
  await ctx.replyWithPhoto(
    { source: qrisBuffer },
    {
      caption: [`✅ #${order.id} ${t(lang, 'orderCreatedTitle')}`, '', `🛍️ ${t(lang, 'product')}: ${product.name}`, `💰 ${t(lang, 'total')}: ${formatRupiah(product.price)}`, '', t(lang, 'scanQris'), '', t(lang, 'afterPay')].join('\n'),
      ...paymentButtons(order.id, lang)
    }
  );
});

bot.action(/^cancel_order:(.+)$/, async (ctx) => {
  const lang = await langOf(ctx);
  const orderId = ctx.match[1];
  const orders = await getOrders();
  const order = orders.find((item) => item.id === orderId && item.userId === ctx.from.id);

  if (!order) {
    await ctx.answerCbQuery(t(lang, 'orderNotFound'));
    return;
  }

  if (order.status !== 'Menunggu pembayaran') {
    await ctx.answerCbQuery(t(lang, 'orderProcessed'));
    return;
  }

  order.status = 'Dibatalkan';
  order.cancelledAt = new Date().toISOString();
  await writeJson(ordersPath, orders);
  await ctx.answerCbQuery(t(lang, 'orderCancelled'));
  await ctx.editMessageCaption([`❌ #${order.id} ${t(lang, 'orderCancelledTitle')}`, '', `${t(lang, 'product')}: ${order.productName}`, `${t(lang, 'total')}: ${formatRupiah(order.price)}`].join('\n'), Markup.inlineKeyboard([[Markup.button.callback(t(lang, 'home'), 'menu:home')]]));
});

bot.action(/^paid:(.+)$/, async (ctx) => {
  const lang = await langOf(ctx);
  const orderId = ctx.match[1];
  const orders = await getOrders();
  const order = orders.find((item) => item.id === orderId && item.userId === ctx.from.id);

  if (!order) {
    await ctx.answerCbQuery(t(lang, 'orderNotFound'));
    return;
  }

  if (order.status !== 'Menunggu pembayaran') {
    await ctx.answerCbQuery(t(lang, 'orderProcessed'));
    return;
  }

  order.status = 'Menunggu konfirmasi admin';
  order.paidAt = new Date().toISOString();
  await writeJson(ordersPath, orders);
  await ctx.answerCbQuery(t(lang, 'paymentSent'));
  await ctx.editMessageCaption([t(lang, 'paymentChecking'), '', `#${order.id}`, `${t(lang, 'product')}: ${order.productName}`, `${t(lang, 'total')}: ${formatRupiah(order.price)}`].join('\n'));
  await ctx.reply(t(lang, 'paymentReceived'), mainMenu(ctx, lang));

  const paidDate = new Intl.DateTimeFormat('id-ID', {
    dateStyle: 'full',
    timeStyle: 'short',
    timeZone: 'Asia/Jakarta'
  }).format(new Date(order.paidAt));

  for (const adminId of adminIds) {
    try {
      await ctx.telegram.sendMessage(
        adminId,
        [`💳 User sudah membayar`, '', `Order: #${order.id}`, `ID: ${order.userId}`, `Username: @${order.username || '-'}`, `Produk: ${order.productName}`, `Total: ${formatRupiah(order.price)}`, `Waktu: ${paidDate}`].join('\n'),
        Markup.inlineKeyboard([
          Markup.button.callback('✅ Accept', `confirm:${order.id}`),
          Markup.button.callback('❌ Reject', `reject:${order.id}`)
        ])
      );
    } catch {}
  }
});

bot.on('photo', async (ctx) => {
  const lang = await langOf(ctx);
  const orders = await getOrders();
  const order = [...orders].reverse().find((item) => item.userId === ctx.from.id && item.status === 'Menunggu pembayaran');

  if (!order) {
    await ctx.reply(t(lang, 'noPendingOrder'), mainMenu(ctx, lang));
    return;
  }

  order.status = 'Menunggu konfirmasi admin';
  order.paidAt = new Date().toISOString();
  await writeJson(ordersPath, orders);
  await ctx.reply(t(lang, 'proofReceived', { id: order.id }), mainMenu(ctx, lang));

  for (const adminId of adminIds) {
    try {
      await ctx.telegram.forwardMessage(adminId, ctx.chat.id, ctx.message.message_id);
      await ctx.telegram.sendMessage(
        adminId,
        `Konfirmasi pesanan #${order.id}?`,
        Markup.inlineKeyboard([
          Markup.button.callback('Konfirmasi & Kirim', `confirm:${order.id}`),
          Markup.button.callback('Tolak', `reject:${order.id}`)
        ])
      );
    } catch {}
  }
});

bot.action(/^confirm:(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery(t(DEFAULT_LANG, 'adminOnly'));
    return;
  }

  const orderId = ctx.match[1];
  const orders = await getOrders();
  const products = await getProducts();
  const order = orders.find((item) => item.id === orderId);
  const product = products.find((item) => item.id === order?.productId);

  if (!order || !product) {
    await ctx.answerCbQuery('Pesanan atau produk tidak ditemukan.');
    return;
  }

  if (order.status !== 'Menunggu konfirmasi admin') {
    await ctx.answerCbQuery(`Pesanan sudah ${order.status}.`);
    return;
  }

  if (!productStock(product).length) {
    await ctx.answerCbQuery('Stok produk kosong.');
    return;
  }

  product.stock = productStock(product);
  const item = product.stock.shift();
  order.status = 'Selesai';
  order.deliveredAt = new Date().toISOString();
  await writeJson(productsPath, products);
  await writeJson(ordersPath, orders);

  try {
    const userLang = await getUserLanguage(order.userId);
    await ctx.telegram.sendMessage(order.userId, [t(userLang, 'paymentConfirmed'), '', `#${order.id}`, `${t(userLang, 'product')}: ${order.productName}`, '', t(userLang, 'yourItem'), item, '', t(userLang, 'thanks')].join('\n'));
  } catch {}

  await ctx.answerCbQuery('Pesanan dikirim.');
  await ctx.editMessageText(`Pesanan #${order.id} sudah dikonfirmasi dan dikirim.`);
});

bot.action(/^reject:(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery(t(DEFAULT_LANG, 'adminOnly'));
    return;
  }

  const orderId = ctx.match[1];
  const orders = await getOrders();
  const order = orders.find((item) => item.id === orderId);

  if (!order) {
    await ctx.answerCbQuery('Pesanan tidak ditemukan.');
    return;
  }

  if (order.status !== 'Menunggu konfirmasi admin') {
    await ctx.answerCbQuery(`Pesanan sudah ${order.status}.`);
    return;
  }

  order.status = 'Ditolak';
  await writeJson(ordersPath, orders);

  try {
    const userLang = await getUserLanguage(order.userId);
    await ctx.telegram.sendMessage(order.userId, t(userLang, 'orderRejected', { id: order.id }), ownerButtons(userLang));
  } catch {}

  await ctx.answerCbQuery('Pesanan ditolak.');
  await ctx.editMessageText(`Pesanan #${order.id} ditolak.`);
});

bot.action('contact_owner', async (ctx) => {
  await ctx.answerCbQuery();

  if (ownerUrl) {
    await ctx.reply('Klik tombol Pesan Owner di bawah ya.', ownerButtons());
    return;
  }

  if (adminIds.length) {
    await ctx.reply(`💬 Owner belum memasang username. Pesan kamu bisa dikirim ke bot ini, nanti admin akan bantu.`);
    await sendAdmins(ctx, `User butuh bantuan\nNama: ${ctx.from.first_name}\nUsername: @${ctx.from.username || '-'}\nID: ${ctx.from.id}`);
    return;
  }

  await ctx.reply('Owner belum tersedia. Coba lagi nanti ya.');
});

bot.action('admin:panel', async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  await ctx.answerCbQuery('Memuat...');
  await replyMenu(ctx, ['🛠️ Admin Panel', '', 'Pilih fitur yang ingin kamu kelola lewat tombol di bawah.'].join('\n'), adminProductMenu());
});

bot.hears('🛠️ Admin Panel', async (ctx) => {
  if (!isAdmin(ctx)) {
    return;
  }

  await replyMenu(ctx, ['🛠️ Admin Panel', '', 'Pilih fitur yang ingin kamu kelola lewat tombol di bawah.'].join('\n'), adminProductMenu());
});

bot.action('admin:add_product', async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  await ctx.answerCbQuery('Memuat...');
  await editOrReply(ctx, ['➕ Tambah Produk', '', 'Pilih jenis penambahan produk.'].join('\n'), addProductMenu());
});

bot.action('admin:add_product:new', async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  adminSessions.set(ctx.from.id, { action: 'add_product_step', type: 'new', step: 'groupName', data: {} });
  await ctx.answerCbQuery('Memuat...');
  await editOrReply(ctx, ['🆕 Buat List Produk Baru', '', 'Step 1/6', 'Kirim nama list produk.', '', 'Contoh:', 'CAPCUT'].join('\n'), Markup.inlineKeyboard([[Markup.button.callback('⬅️ Kembali', 'admin:add_product')]]));
});

bot.action('admin:add_product:variant', async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  const groups = groupProducts(await getProducts());
  await ctx.answerCbQuery('Memuat...');
  await editOrReply(ctx, ['➕ Tambah Variasi/Durasi', '', 'Pilih list produk yang ingin ditambahkan variasinya.'].join('\n'), productGroupSelectKeyboard(groups));
});

bot.action(/^admin:add_variant_group:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  const groups = groupProducts(await getProducts());
  const group = groups[Number(ctx.match[1])];

  if (!group) {
    await ctx.answerCbQuery('List produk tidak ditemukan.');
    return;
  }

  adminSessions.set(ctx.from.id, { action: 'add_product_step', type: 'variant', step: 'name', data: { groupName: group.name, icon: group.products[0]?.icon || '🛍️' } });
  await ctx.answerCbQuery('Memuat...');
  await editOrReply(ctx, ['➕ Tambah Variasi/Durasi', '', `List produk: ${group.name}`, '', 'Step 1/4', 'Kirim nama variasi/durasi.', '', 'Contoh:', 'Grok AI Super 7 Day'].join('\n'), Markup.inlineKeyboard([[Markup.button.callback('⬅️ Kembali', 'admin:add_product:variant')]]));
});

bot.action('admin:bot_mode', async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  const settings = await getSettings();
  await ctx.answerCbQuery();
  await editOrReply(ctx, `Mode bot sekarang: ${settings.mode.toUpperCase()}`, Markup.inlineKeyboard([
    [Markup.button.callback('🌐 Public', 'admin:set_mode:public'), Markup.button.callback('🔒 Self', 'admin:set_mode:self')],
    [Markup.button.callback('⬅️ Kembali', 'admin:panel')]
  ]));
});

bot.action(/^admin:set_mode:(public|self)$/, async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  const settings = await getSettings();
  settings.mode = ctx.match[1];
  await writeSettings(settings);
  await ctx.answerCbQuery('Mode bot diubah.');
  await ctx.editMessageText(`✅ Mode bot sekarang: ${settings.mode.toUpperCase()}`, adminProductMenu());
});

bot.action('admin:ban_user', async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  adminSessions.set(ctx.from.id, { action: 'ban_user' });
  await ctx.answerCbQuery('Memuat...');
  await editOrReply(ctx, ['🚫 Kirim ID Telegram user yang mau diban.', '', 'Contoh: 123456789'].join('\n'), Markup.inlineKeyboard([[Markup.button.callback('⬅️ Kembali', 'admin:panel')]]));
});

bot.action('admin:unban_user', async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  adminSessions.set(ctx.from.id, { action: 'unban_user' });
  await ctx.answerCbQuery('Memuat...');
  await editOrReply(ctx, ['✅ Kirim ID Telegram user yang mau di-unban.', '', 'Contoh: 123456789'].join('\n'), Markup.inlineKeyboard([[Markup.button.callback('⬅️ Kembali', 'admin:panel')]]));
});

bot.action('admin:broadcast', async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery(t(DEFAULT_LANG, 'adminOnly'));
    return;
  }

  await ctx.answerCbQuery('Memuat...');
  adminSessions.set(ctx.from.id, { action: 'broadcast' });
  await editOrReply(ctx, t(DEFAULT_LANG, 'broadcastPrompt'), Markup.inlineKeyboard([[Markup.button.callback('⬅️ Kembali', 'admin:panel')]]));
});

bot.action('admin:delete_group_menu', async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  const groups = groupProducts(await getProducts());
  await ctx.answerCbQuery('Memuat...');
  await editOrReply(ctx, ['🧹 Hapus List Produk', '', 'Pilih list produk yang ingin dihapus.', 'Semua variasi di dalam list akan ikut terhapus.'].join('\n'), productGroupDeleteKeyboard(groups));
});

bot.action(/^admin:delete_group:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  const groups = groupProducts(await getProducts());
  const group = groups[Number(ctx.match[1])];

  if (!group) {
    await ctx.answerCbQuery('List produk tidak ditemukan.');
    return;
  }

  await ctx.answerCbQuery('Memuat...');
  await editOrReply(ctx, [`⚠️ Hapus list produk ${group.name}?`, '', `Total variasi: ${group.products.length}`, 'Semua variasi dan stok di list ini akan dihapus.'].join('\n'), Markup.inlineKeyboard([
    [Markup.button.callback('✅ Ya, Hapus List', `admin:confirm_delete_group:${ctx.match[1]}`)],
    [Markup.button.callback('⬅️ Batal', 'admin:delete_group_menu')]
  ]));
});

bot.action(/^admin:confirm_delete_group:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  const products = await getProducts();
  const groups = groupProducts(products);
  const group = groups[Number(ctx.match[1])];

  if (!group) {
    await ctx.answerCbQuery('List produk tidak ditemukan.');
    return;
  }

  const groupIds = new Set(group.products.map((product) => product.id));
  const filteredProducts = products.filter((product) => !groupIds.has(product.id));
  await writeJson(productsPath, filteredProducts);
  await ctx.answerCbQuery('List produk dihapus.');
  await editOrReply(ctx, `✅ List produk ${group.name} berhasil dihapus.`, adminProductMenu());
});

bot.action(/^admin:products_page:(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  const products = await getProducts();
  const page = clampPage(ctx.match[1], products.length);
  adminSessions.set(ctx.from.id, { action: 'manage_products', page });
  await ctx.answerCbQuery('Memuat...');
  await replyMenu(
    ctx,
    adminProductListMessage(products, page),
    adminProductsKeyboard(products, page)
  );
});

bot.action('admin:list_products', async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  const products = await getProducts();
  await ctx.answerCbQuery();

  if (!products.length) {
    await replyClean(ctx, 'Belum ada produk.', adminProductMenu());
    return;
  }

  adminSessions.set(ctx.from.id, { action: 'manage_products', page: 0 });
  await replyMenu(
    ctx,
    adminProductListMessage(products),
    adminProductsKeyboard(products)
  );
});

bot.action(/^admin:show_product:(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  const products = await getProducts();
  const product = products.find((item) => item.id === ctx.match[1]);

  if (!product) {
    await ctx.answerCbQuery('Produk tidak ditemukan.');
    return;
  }

  await ctx.answerCbQuery('Memuat...');
  await editOrReply(ctx, productCard(product), productManageButtons(product.id));
});

bot.action(/^admin:edit_product:(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  const productId = ctx.match[1];
  const products = await getProducts();
  const product = products.find((item) => item.id === productId);

  if (!product) {
    await ctx.answerCbQuery('Produk tidak ditemukan.');
    return;
  }

  await ctx.answerCbQuery('Memuat...');
  await editOrReply(ctx, ['✏️ Ubah Data Produk', '', `${productIcon(product)} ${product.name}`, `💰 ${formatRupiah(product.price)}`, '', 'Pilih data yang ingin diubah.'].join('\n'), productEditButtons(productId));
});

bot.action(/^admin:edit_field:(name|price|description):(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  const field = ctx.match[1];
  const productId = ctx.match[2];
  const labels = { name: 'nama produk', price: 'harga produk', description: 'deskripsi produk' };
  adminSessions.set(ctx.from.id, { action: 'edit_field', productId, field });
  await ctx.answerCbQuery('Memuat...');
  await editOrReply(ctx, `Kirim ${labels[field]} baru.`, Markup.inlineKeyboard([[Markup.button.callback('⬅️ Kembali', `admin:edit_product:${productId}`)]]));
});

bot.action(/^admin:stock_menu:(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  const products = await getProducts();
  const product = products.find((item) => item.id === ctx.match[1]);

  if (!product) {
    await ctx.answerCbQuery('Produk tidak ditemukan.');
    return;
  }

  await ctx.answerCbQuery('Memuat...');
  await editOrReply(ctx, stockManageMessage(product), productStockButtons(product.id));
});

bot.action(/^admin:remove_stock:(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  const products = await getProducts();
  const product = products.find((item) => item.id === ctx.match[1]);

  if (!product) {
    await ctx.answerCbQuery('Produk tidak ditemukan.');
    return;
  }

  if (!productStock(product).length) {
    await ctx.answerCbQuery('Stok sudah kosong.');
    return;
  }

  product.stock = productStock(product);
  product.stock.pop();
  await writeJson(productsPath, products);
  await ctx.answerCbQuery('1 stok dikurangi.');
  await ctx.editMessageText(stockManageMessage(product), productStockButtons(product.id));
});

bot.action(/^admin:view_stock:(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  const products = await getProducts();
  const product = products.find((item) => item.id === ctx.match[1]);

  if (!product) {
    await ctx.answerCbQuery('Produk tidak ditemukan.');
    return;
  }

  await ctx.answerCbQuery('Memuat...');
  await editOrReply(ctx, [`📦 Stok ${product.name}`, '', formatStockList(product)].join('\n'), productStockButtons(product.id));
});

bot.action(/^admin:set_stock:(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  adminSessions.set(ctx.from.id, { action: 'set_stock', productId: ctx.match[1] });
  await ctx.answerCbQuery('Memuat...');
  await editOrReply(ctx, ['✏️ Update Data Stok', '', 'Copy list stok dari pesan sebelumnya, edit/hapus/tambah datanya, lalu kirim ulang ke bot.', '', 'Format:', '1. kamaludin@gmail.com|pajigur32', '2. kamfhin@gmail.com|jigur321', '', 'Boleh juga tanpa nomor:', 'kamaludin@gmail.com|pajigur32', '', 'Data lama akan diganti realtime dengan teks baru yang kamu kirim.'].join('\n'), Markup.inlineKeyboard([[Markup.button.callback('⬅️ Kembali', `admin:stock_menu:${ctx.match[1]}`)]]));
});

bot.action(/^admin:add_stock:(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  adminSessions.set(ctx.from.id, { action: 'add_stock', productId: ctx.match[1] });
  await ctx.answerCbQuery('Memuat...');
  await editOrReply(ctx, ['➕ Tambah Stok Baru', '', 'Kirim data akun/kode yang akan diberikan ke pembeli.', '', 'Format paling rapi: 1 stok per baris.', '', 'Contoh:', 'email1@gmail.com|password1', 'email2@gmail.com|password2', 'kode-voucher-123', '', 'Boleh juga dipisah koma jika banyak.'].join('\n'));
});

bot.action(/^admin:clear_stock:(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  const productId = ctx.match[1];
  const products = await getProducts();
  const product = products.find((item) => item.id === productId);

  if (!product) {
    await ctx.answerCbQuery('Produk tidak ditemukan.');
    return;
  }

  product.stock = [];
  await writeJson(productsPath, products);
  await ctx.answerCbQuery('Stok dihabiskan.');
  await ctx.editMessageText(`${productCard(product)}\n\n✅ Stok sudah dikosongkan.`);
});

bot.action(/^admin:delete_product:(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  const productId = ctx.match[1];
  await ctx.answerCbQuery('Memuat...');
  await editOrReply(ctx, 'Yakin hapus produk ini?', Markup.inlineKeyboard([
    [Markup.button.callback('✅ Ya, Hapus', `admin:confirm_delete:${productId}`), Markup.button.callback('❌ Batal', 'admin:cancel')]
  ]));
});

bot.action(/^admin:confirm_delete:(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  const productId = ctx.match[1];
  const products = await getProducts();
  const filteredProducts = products.filter((item) => item.id !== productId);

  if (filteredProducts.length === products.length) {
    await ctx.answerCbQuery('Produk tidak ditemukan.');
    return;
  }

  await writeJson(productsPath, filteredProducts);
  await ctx.answerCbQuery('Produk dihapus.');
  await ctx.editMessageText('✅ Produk berhasil dihapus.');
});

bot.action('admin:cancel', async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.answerCbQuery('Khusus admin.');
    return;
  }

  adminSessions.delete(ctx.from.id);
  await ctx.answerCbQuery('Dibatalkan.');
  await ctx.editMessageText('❌ Aksi dibatalkan.');
});

bot.on('text', async (ctx) => {
  if (!isAdmin(ctx)) {
    return;
  }

  const session = adminSessions.get(ctx.from.id);

  if (!session) {
    return;
  }

  const products = await getProducts();

  if (session.action === 'ban_user' || session.action === 'unban_user') {
    const userId = ctx.message.text.trim();

    if (!/^\d+$/.test(userId)) {
      await replyClean(ctx, 'ID user harus berupa angka.');
      return;
    }

    const settings = await getSettings();
    settings.bannedUsers = settings.bannedUsers || [];

    if (session.action === 'ban_user') {
      if (!settings.bannedUsers.includes(userId)) {
        settings.bannedUsers.push(userId);
      }

      await writeSettings(settings);
      adminSessions.delete(ctx.from.id);
      await replyClean(ctx, `✅ User ${userId} berhasil diban.`, adminProductMenu());
      return;
    }

    settings.bannedUsers = settings.bannedUsers.filter((item) => item !== userId);
    await writeSettings(settings);
    adminSessions.delete(ctx.from.id);
    await replyClean(ctx, `✅ User ${userId} berhasil di-unban.`, adminProductMenu());
    return;
  }

  if (session.action === 'broadcast') {
    const message = ctx.message.text.trim();

    if (!message) {
      await replyClean(ctx, t(DEFAULT_LANG, 'broadcastEmpty'));
      return;
    }

    const userIds = await getAllUserIds();
    let sent = 0;
    let failed = 0;
    const payload = `${t(DEFAULT_LANG, 'broadcastInfo')} ${storeName}\n\n${message}`;

    for (const userId of userIds) {
      try {
        await ctx.telegram.sendMessage(userId, payload);
        sent += 1;
      } catch {
        failed += 1;
      }

      if ((sent + failed) % 25 === 0) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }

    adminSessions.delete(ctx.from.id);
    await replyClean(ctx, t(DEFAULT_LANG, 'broadcastDone', { sent, failed, total: userIds.length }), adminProductMenu());
    return;
  }

  if (session.action === 'add_product_step') {
    const value = ctx.message.text.trim();

    if (!value) {
      await replyClean(ctx, 'Input tidak boleh kosong.');
      return;
    }

    if (session.step === 'groupName') {
      session.data.groupName = value.toUpperCase();
      session.step = 'name';
      adminSessions.set(ctx.from.id, session);
      await replyClean(ctx, ['Step 2/6', 'Kirim nama variasi/durasi pertama.', '', 'Contoh:', 'CapCut Pro 7 Hari'].join('\n'));
      return;
    }

    if (session.step === 'name') {
      session.data.name = value;
      session.step = 'price';
      adminSessions.set(ctx.from.id, session);
      await replyClean(ctx, [session.type === 'new' ? 'Step 3/6' : 'Step 2/4', 'Kirim harga produk angka saja.', '', 'Contoh:', '15000'].join('\n'));
      return;
    }

    if (session.step === 'price') {
      const price = Number(value.replace(/[^0-9]/g, ''));

      if (!price) {
        await replyClean(ctx, 'Harga harus berupa angka. Contoh: 15000');
        return;
      }

      session.data.price = price;
      session.step = 'description';
      adminSessions.set(ctx.from.id, session);
      await replyClean(ctx, [session.type === 'new' ? 'Step 4/6' : 'Step 3/4', 'Kirim deskripsi produk.', '', 'Contoh:', 'Akun privat, garansi 1 hari.'].join('\n'));
      return;
    }

    if (session.step === 'description') {
      session.data.description = value;

      if (session.type === 'variant') {
        session.step = 'stock';
        adminSessions.set(ctx.from.id, session);
        await replyClean(ctx, ['Step 4/4', 'Kirim stok produk.', 'Setiap baris = 1 stok.', '', 'Contoh:', 'email1@gmail.com|pass1', 'email2@gmail.com|pass2', '', 'Kalau stok belum ada, kirim: -'].join('\n'));
        return;
      }

      session.step = 'icon';
      adminSessions.set(ctx.from.id, session);
      await replyClean(ctx, ['Step 5/6', 'Kirim icon produk.', '', 'Contoh:', '🎬', '', 'Kalau tidak mau pakai icon, kirim: -'].join('\n'));
      return;
    }

    if (session.step === 'icon') {
      session.data.icon = value === '-' ? '🛍️' : value;
      session.step = 'stock';
      adminSessions.set(ctx.from.id, session);
      await replyClean(ctx, ['Step 6/6', 'Kirim stok produk.', 'Setiap baris = 1 stok.', '', 'Contoh:', 'email1@gmail.com|pass1', 'email2@gmail.com|pass2', '', 'Kalau stok belum ada, kirim: -'].join('\n'));
      return;
    }

    if (session.step === 'stock') {
      const stock = value === '-' ? [] : parseStockText(value);
      let id = createProductId(session.data.name);
      let index = 2;

      while (products.some((product) => product.id === id)) {
        id = `${createProductId(session.data.name)}-${index}`;
        index += 1;
      }

      const product = { id, name: session.data.name, groupName: session.data.groupName, icon: session.data.icon || '🛍️', price: session.data.price, description: session.data.description, stock };
      products.push(product);
      await writeJson(productsPath, products);
      adminSessions.delete(ctx.from.id);
      await replyClean(ctx, `✅ Produk berhasil ditambahkan.\n\n${productCard(product)}`, productManageButtons(product.id));
      return;
    }
  }

  if (session.action === 'edit_field') {
    const product = products.find((item) => item.id === session.productId);

    if (!product) {
      adminSessions.delete(ctx.from.id);
      await replyClean(ctx, 'Produk tidak ditemukan.');
      return;
    }

    const value = ctx.message.text.trim();

    if (!value) {
      await replyClean(ctx, 'Input tidak boleh kosong.');
      return;
    }

    if (session.field === 'price') {
      const price = Number(value.replace(/[^0-9]/g, ''));

      if (!price) {
        await replyClean(ctx, 'Harga harus berupa angka.');
        return;
      }

      product.price = price;
    }

    if (session.field === 'name') {
      product.name = value;
    }

    if (session.field === 'description') {
      product.description = value;
    }

    await writeJson(productsPath, products);
    adminSessions.delete(ctx.from.id);
    await replyClean(ctx, `✅ Produk berhasil diubah.\n\n${productCard(product)}`, productManageButtons(product.id));
    return;
  }

  if (session.action === 'edit_product') {
    const product = products.find((item) => item.id === session.productId);

    if (!product) {
      adminSessions.delete(ctx.from.id);
      await replyClean(ctx, 'Produk tidak ditemukan.');
      return;
    }

    const data = parseProductInput(ctx.message.text);
    const price = data.harga ? Number(data.harga) : product.price;
    product.name = data.nama || product.name;
    product.price = price || product.price;
    product.description = data.deskripsi || product.description;
    await writeJson(productsPath, products);
    adminSessions.delete(ctx.from.id);
    await replyClean(ctx, `✅ Produk berhasil diubah.\n\n${productCard(product)}`, productManageButtons(product.id));
    return;
  }

  if (session.action === 'set_stock') {
    const product = products.find((item) => item.id === session.productId);

    if (!product) {
      adminSessions.delete(ctx.from.id);
      await replyClean(ctx, 'Produk tidak ditemukan.');
      return;
    }

    product.stock = ctx.message.text.trim() === '-' ? [] : parseStockText(ctx.message.text);
    await writeJson(productsPath, products);
    adminSessions.delete(ctx.from.id);
    await replyClean(ctx, [`✅ Data stok berhasil diupdate.`, '', stockManageMessage(product)].join('\n'), productStockButtons(product.id));
    return;
  }

  if (session.action === 'add_stock') {
    const product = products.find((item) => item.id === session.productId);

    if (!product) {
      adminSessions.delete(ctx.from.id);
      await replyClean(ctx, 'Produk tidak ditemukan.');
      return;
    }

    const stock = parseStockText(ctx.message.text);

    if (!stock.length) {
      await replyClean(ctx, 'Stok kosong. Kirim stok minimal 1 item.');
      return;
    }

    product.stock = productStock(product);
    product.stock.push(...stock);
    await writeJson(productsPath, products);
    adminSessions.delete(ctx.from.id);
    await replyClean(ctx, [`✅ ${stock.length} stok berhasil ditambahkan.`, '', productCard(product), '', '📦 List stok:', formatStockList(product)].join('\n'), productStockButtons(product.id));
  }
});

if (require.main === module) {
  bot.launch();
  process.once('SIGINT', () => bot.stop('SIGINT'));
  process.once('SIGTERM', () => bot.stop('SIGTERM'));
}

module.exports = bot;
