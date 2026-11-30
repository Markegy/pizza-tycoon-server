// ============================================================
//  مثال ربط لعبة الويب «تايكون البيتزا» بالسيرفر
//  ده مثال جاهز للمبرمج اللي هيعدّل اللعبة — انسخ منه الأجزاء
//  اللي تحتاجها وحط رابط السيرفر بتاعك مكان SERVER_URL.
//  لازم تضيف في صفحة اللعبة: <script src="https://cdn.socket.io/4.7.5/socket.io.min.js"></script>
// ============================================================

const SERVER_URL = 'https://pizza-tycoon-server.onrender.com'; // <-- غيّر ده للينك بتاعك من Render

// 1) اتصل بالسيرفر
const socket = io(SERVER_URL);

// 2) أول ما تتصل، ابعت اسم اللاعب وفلوسه ودخله
socket.on('connect', () => {
  socket.emit('join', {
    name: playerName, // اسم اللاعب من اللعبة، مثلاً "مارك"
    money: state.money, // فلوسه الحالية
    income: state.incomePerSecond, // دخله في الثانية
  });
});

socket.on('join:error', (data) => {
  alert(data.message); // الاسم قصير أو متصل دلوقتي
});

// 3) كل 5 ثواني ابعت فلوسك ودخلك عشان اللوحة تتحدث
setInterval(() => {
  socket.emit('updateStats', {
    money: state.money,
    income: state.incomePerSecond,
  });
}, 5000);

// 4) استقبل حالة السيرفر (لوحة صدارة + متصلين + مهرجان) واعرضها
socket.on('state', (data) => {
  renderLeaderboard(data.leaderboard); // دالة تعرض اللوحة في اللعبة
  renderOnlinePlayers(data.players);
  updateFestivalBanner(data.festivalActive, data.festivalEndsAt);
  // لو المهرجان شغال: الدخل ×2 — اضرب دخلك في 2 وانت بتحسب
});

// 5) المهرجان: بداية ونهاية
socket.on('festival:start', (data) => {
  showToast('🎉 مهرجان البيتزا! الدخل ×2 لمدة دقيقتين!');
  festivalMultiplier = 2;
});
socket.on('festival:end', () => {
  showToast('مهرجان البيتزا خلص!');
  festivalMultiplier = 1;
});

// 6) الشات العام: ابعت واستقبل
function sendChat(text) {
  socket.emit('chat:message', { text }); // السيرفر بيمنع الفارغ والطويل والسبام
}
socket.on('chat:message', (msg) => {
  addChatLine(msg.name, msg.text, msg.system); // اعرض الرسالة في صندوق الشات
});
