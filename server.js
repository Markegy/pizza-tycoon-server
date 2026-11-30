// ============================================================
//  سيرفر أونلاين للعبة «تايكون البيتزا»
//  Node.js + Express + Socket.io
//  - حسابات لاعبين محفوظة على السيرفر (accounts.json): تسجيل / دخول /
//    حفظ تقدم كل لاعب ومطعمه — الدخول من أي جهاز بنفس الاسم وكلمة السر
//    يرجّع المطعم زي ما اتساب بالظبط (POST /api/register, /api/login, /api/save)
//  - لوحة صدارة عالمية لحظية حسب الفلوس
//  - شات عام بين اللاعبين المتصلين
//  - حدث مهرجان بيتزا كل 10 دقائق: دخل ×2 لمدة دقيقتين
//  - حفظ بيانات اللاعبين في players.json كل دقيقة وعند الإغلاق
//  التشغيل محلياً:  npm install  ثم  npm start
// ============================================================

const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { Server } = require('socket.io');

const PORT = Number(process.env.PORT || 3000);
const FESTIVAL_INTERVAL_MS = Number(process.env.FESTIVAL_INTERVAL_MINUTES || 10) * 60 * 1000;
const FESTIVAL_DURATION_MS = Number(process.env.FESTIVAL_DURATION_MINUTES || 2) * 60 * 1000;
const SAVE_PATH = path.join(__dirname, 'players.json');
const ACCOUNTS_PATH = path.join(__dirname, 'accounts.json');
const MAX_CHAT_LEN = 200;
const MAX_NAME_LEN = 20;
const MIN_NAME_LEN = 2;
const MAX_SAVE_BYTES = 400 * 1024; // أقصى حجم لحفظ لعبة واحد

const app = express();
app.use(express.json({ limit: '512kb' }));
// CORS لطلبات الحسابات القادمة من صفحة اللعبة (أصل مختلف)
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
});

// ---------- أدوات مساعدة ----------
function cleanText(text, maxLen) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/[<>]/g, '') // منع حقن HTML
    .trim()
    .slice(0, maxLen);
}

function safeNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

// ---------- تحميل / حفظ اللاعبين ----------
// players.json بيحفظ آخر حالة معروفة لكل اسم (عشان اللوحة تفضل موجودة حتى لو الكل خرج)
let savedPlayers = {};
try {
  if (fs.existsSync(SAVE_PATH)) {
    savedPlayers = JSON.parse(fs.readFileSync(SAVE_PATH, 'utf8') || '{}');
  }
} catch (e) {
  console.log('ملف الحفظ مش سليم، هنبدأ من جديد:', e.message);
  savedPlayers = {};
}

// ---------- حسابات اللاعبين ----------
// accounts.json: { nameKey: { name, pass, save, createdAt, updatedAt } }
// pass هي بصمة كلمة السر اللي اللعبة بتبعتها (مش كلمة السر نفسها)،
// و save هي بيانات تقدم اللاعب ومطعمه كاملة زي ما اللعبة بتحفظها.
let accounts = {};
try {
  if (fs.existsSync(ACCOUNTS_PATH)) {
    accounts = JSON.parse(fs.readFileSync(ACCOUNTS_PATH, 'utf8') || '{}');
  }
} catch (e) {
  console.log('ملف الحسابات مش سليم، هنبدأ من جديد:', e.message);
  accounts = {};
}

function saveAccountsToDisk() {
  try {
    fs.writeFileSync(ACCOUNTS_PATH, JSON.stringify(accounts), 'utf8');
  } catch (e) {
    console.log('فشل حفظ accounts.json:', e.message);
  }
}

function findAccount(name, pass) {
  const acc = accounts[String(name || '').toLowerCase()];
  if (!acc) return { error: 'no_account', status: 404 };
  if (typeof pass !== 'string' || acc.pass !== pass) return { error: 'bad_pass', status: 401 };
  return { acc };
}

function savePlayersToDisk() {
  try {
    // حدّث الحفظ بآخر حالة من اللاعبين المتصلين حالياً
    for (const p of players.values()) {
      savedPlayers[p.nameKey] = {
        name: p.name,
        money: p.money,
        income: p.income,
        lastSeen: new Date().toISOString(),
      };
    }
    fs.writeFileSync(SAVE_PATH, JSON.stringify(savedPlayers, null, 2), 'utf8');
  } catch (e) {
    console.log('فشل حفظ players.json:', e.message);
  }
}

// ---------- حالة اللعبة ----------
const players = new Map(); // socket.id -> { id, name, nameKey, money, income, joinedAt }
let festivalActive = false;
let festivalEndsAt = 0;

function leaderboard() {
  return [...players.values()]
    .map((p) => ({ name: p.name, money: p.money, income: p.income }))
    .sort((a, b) => b.money - a.money)
    .slice(0, 20);
}

function onlineList() {
  return [...players.values()].map((p) => ({
    name: p.name,
    money: p.money,
    income: p.income,
  }));
}

function broadcastState() {
  const data = {
    online: players.size,
    leaderboard: leaderboard(),
    players: onlineList(),
    festivalActive,
    festivalEndsAt,
  };
  io.emit('state', data);
}

function systemChat(text) {
  io.emit('chat:message', {
    name: '📢 النظام',
    text,
    at: new Date().toISOString(),
    system: true,
  });
}

// ---------- مهرجان البيتزا ----------
// كل 10 دقائق (افتراضياً): دخل ×2 لكل المتصلين لمدة دقيقتين
function startFestival() {
  if (festivalActive) return;
  festivalActive = true;
  festivalEndsAt = Date.now() + FESTIVAL_DURATION_MS;
  console.log('🎉 مهرجان البيتزا بدأ!');
  io.emit('festival:start', { endsAt: festivalEndsAt, multiplier: 2 });
  systemChat('🎉 مهرجان البيتزا بدأ! الدخل ×2 لمدة دقيقتين لكل المتصلين!');

  setTimeout(() => {
    festivalActive = false;
    festivalEndsAt = 0;
    io.emit('festival:end', {});
    systemChat('مهرجان البيتزا خلص، الدخل رجع طبيعي. المهرجان الجاي بعد 10 دقائق!');
    broadcastState();
  }, FESTIVAL_DURATION_MS);
}
setInterval(startFestival, FESTIVAL_INTERVAL_MS);
// أول مهرجان بعد دقيقتين من تشغيل السيرفر عشان اللاعبين يلحقوا يدخلوا
setTimeout(startFestival, 2 * 60 * 1000);

// ---------- صفحات HTTP ----------
app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (req, res) => {
  res.json({ ok: true, online: players.size, festivalActive, accounts: Object.keys(accounts).length });
});

// ---------- API الحسابات ----------
// إنشاء حساب جديد على السيرفر
app.post('/api/register', (req, res) => {
  const name = cleanText(req.body && req.body.name, MAX_NAME_LEN);
  const pass = req.body && req.body.pass;
  if (name.length < MIN_NAME_LEN) {
    return res.status(400).json({ ok: false, error: 'bad_name', message: 'الاسم لازم يكون حرفين على الأقل.' });
  }
  if (typeof pass !== 'string' || pass.length < 4 || pass.length > 80) {
    return res.status(400).json({ ok: false, error: 'bad_pass', message: 'كلمة السر مش صالحة.' });
  }
  const key = name.toLowerCase();
  if (accounts[key]) {
    return res.status(409).json({ ok: false, error: 'name_taken', message: 'الاسم ده متاخد خلاص.' });
  }
  accounts[key] = { name, pass, save: null, createdAt: Date.now(), updatedAt: Date.now() };
  saveAccountsToDisk();
  console.log(`🆕 حساب جديد: ${name} (إجمالي الحسابات: ${Object.keys(accounts).length})`);
  res.json({ ok: true, name });
});

// تسجيل دخول: يرجّع حفظ اللعبة المحفوظ على السيرفر (لو موجود) عشان اللاعب يكمل من أي جهاز
app.post('/api/login', (req, res) => {
  const name = cleanText(req.body && req.body.name, MAX_NAME_LEN);
  const { acc, error, status } = findAccount(name, req.body && req.body.pass);
  if (!acc) return res.status(status).json({ ok: false, error });
  res.json({ ok: true, name: acc.name, save: acc.save || null });
});

// حفظ تقدم اللاعب ومطعمه على السيرفر
app.post('/api/save', (req, res) => {
  const name = cleanText(req.body && req.body.name, MAX_NAME_LEN);
  const { acc, error, status } = findAccount(name, req.body && req.body.pass);
  if (!acc) return res.status(status).json({ ok: false, error });
  const save = req.body && req.body.save;
  if (!save || typeof save !== 'object' || Array.isArray(save)) {
    return res.status(400).json({ ok: false, error: 'bad_save', message: 'بيانات الحفظ مش صالحة.' });
  }
  let size = 0;
  try { size = JSON.stringify(save).length; } catch (e) { size = Infinity; }
  if (size > MAX_SAVE_BYTES) {
    return res.status(413).json({ ok: false, error: 'save_too_big', message: 'حجم الحفظ أكبر من المسموح.' });
  }
  acc.save = save;
  acc.updatedAt = Date.now();
  saveAccountsToDisk();
  res.json({ ok: true, savedAt: acc.updatedAt });
});

app.get('/api/leaderboard', (req, res) => {
  res.json({ online: players.size, festivalActive, leaderboard: leaderboard() });
});

app.get('/api/players', (req, res) => {
  res.json({ online: players.size, players: onlineList() });
});

// ---------- Socket.io ----------
io.on('connection', (socket) => {
  console.log('لاعب دخل:', socket.id);
  let joined = false;
  let lastChatAt = 0;

  // ابعت الحالة الحالية للاعب الجديد فوراً
  socket.emit('state', {
    online: players.size,
    leaderboard: leaderboard(),
    players: onlineList(),
    festivalActive,
    festivalEndsAt,
  });

  // 1) دخول اللاعب باسمه
  socket.on('join', (data) => {
    const name = cleanText(data && data.name, MAX_NAME_LEN);
    if (name.length < MIN_NAME_LEN) {
      socket.emit('join:error', { message: 'الاسم لازم يكون حرفين على الأقل.' });
      return;
    }
    const nameKey = name.toLowerCase();
    const money = safeNumber(data && data.money, 0);
    const income = safeNumber(data && data.income, 0);

    // لو نفس الاسم متصل قبل كده، ارفض الدخول التاني
    for (const p of players.values()) {
      if (p.nameKey === nameKey) {
        socket.emit('join:error', { message: 'الاسم ده متصل دلوقتي، اختار اسم تاني.' });
        return;
      }
    }

    players.set(socket.id, {
      id: socket.id,
      name,
      nameKey,
      money,
      income,
      joinedAt: Date.now(),
    });
    joined = true;
    socket.emit('join:ok', { name, money, income, festivalActive, festivalEndsAt });
    systemChat(`👋 ${name} دخل اللعبة!`);
    broadcastState();
    savePlayersToDisk();
    console.log(`✅ ${name} دخل (${players.size} متصل)`);
  });

  // 2) تحديث فلوس ودخل اللاعب (اللعبة تبعت كل 5 ثواني مثلاً)
  socket.on('updateStats', (data) => {
    const p = players.get(socket.id);
    if (!p) return;
    if (data) {
      if (typeof data.money === 'number') p.money = safeNumber(data.money, p.money);
      if (typeof data.income === 'number') p.income = safeNumber(data.income, p.income);
    }
    broadcastState();
  });

  // 3) شات عام
  socket.on('chat:message', (data) => {
    const p = players.get(socket.id);
    if (!p) return;
    const text = cleanText(data && data.text, MAX_CHAT_LEN);
    if (!text) return; // منع رسائل فارغة
    // منع السبام: رسالة واحدة في الثانية
    const now = Date.now();
    if (now - lastChatAt < 1000) return;
    lastChatAt = now;

    io.emit('chat:message', {
      name: p.name,
      text,
      at: new Date().toISOString(),
      system: false,
    });
  });

  // 4) خروج اللاعب
  socket.on('disconnect', () => {
    const p = players.get(socket.id);
    if (p) {
      console.log(`👋 ${p.name} خرج`);
      players.delete(socket.id);
      savePlayersToDisk();
      systemChat(`👋 ${p.name} خرج من اللعبة.`);
      broadcastState();
    }
  });
});

// ---------- حفظ دوري + إغلاق نظيف ----------
setInterval(savePlayersToDisk, 60 * 1000);

function shutdown(signal) {
  console.log(`\nإغلاق السيرفر (${signal})... حفظ اللاعبين`);
  savePlayersToDisk();
  saveAccountsToDisk();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// ---------- تشغيل ----------
server.listen(PORT, () => {
  console.log(`🍕 سيرفر تايكون البيتزا شغال على البورت ${PORT}`);
  console.log(`   افتح: http://localhost:${PORT}`);
  console.log(`   اللوحة: http://localhost:${PORT}/api/leaderboard`);
  console.log(`   المهرجان كل ${FESTIVAL_INTERVAL_MS / 60000} دقائق، مدته ${FESTIVAL_DURATION_MS / 60000} دقيقتين`);
});
