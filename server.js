const express = require('express');
const { randomInt } = require('crypto');
// Sandıklar: [ad, puan]. 100.000 açılışta 1 Mistik, 4.999 Mitik, 10.000 Efsanevi, 25.000 Destansı, 60.000 Normal
const RARITY = { normal: ['Normal', 3], destansi: ['Destansı', 6], efsanevi: ['Efsanevi', 10], mitik: ['Mitik', 12], mistik: ['Mistik', 100] };
const roll = () => { const n = randomInt(100000); return n < 1 ? 'mistik' : n < 5000 ? 'mitik' : n < 15000 ? 'efsanevi' : n < 40000 ? 'destansi' : 'normal'; };
const path = require('path');
const cookieSession = require('cookie-session');
const { OAuth2Client } = require('google-auth-library');
const { Pool } = require('pg');

const { DATABASE_URL, SESSION_SECRET, GOOGLE_CLIENT_ID, QUESTION_PASSWORD, PORT = 3000 } = process.env;
for (const k of ['DATABASE_URL', 'SESSION_SECRET', 'GOOGLE_CLIENT_ID', 'QUESTION_PASSWORD'])
  if (!process.env[k]) throw new Error('Eksik ortam değişkeni: ' + k);

const db = new Pool({ connectionString: DATABASE_URL });
// Veritabanı boştaki bağlantıyı kapatırsa sunucu çökmesin
db.on('error', e => console.error('Veritabanı bağlantısı koptu:', e.message));
const google = new OAuth2Client(GOOGLE_CLIENT_ID);
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '300kb' }));
app.use(cookieSession({ name: 's', secret: SESSION_SECRET, httpOnly: true, sameSite: 'lax',
  secure: !!process.env.RENDER, maxAge: 30 * 24 * 3600 * 1000 }));
app.get('/style.css', (req, res) => res.sendFile(path.join(__dirname, 'style.css')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

app.use((req, res, next) => { // eski misafir oturumları artık geçersiz
  if (req.session.uid?.startsWith('guest:')) delete req.session.uid;
  next();
});
const NO_GUEST = "NOT LIKE 'guest:%'";
const TODAY = "(now() AT TIME ZONE 'Europe/Istanbul')::date";
const wrap = fn => (req, res) => fn(req, res).catch(e => {
  console.error(e); res.status(500).json({ error: 'Sunucu hatası, tekrar deneyin.' });
});
// Giriş yapılmış mı ve hesap banlı mı
const auth = async (req, res, next) => {
  try {
    const u = req.session.uid && (await db.query('SELECT banned FROM users WHERE id=$1', [req.session.uid])).rows[0];
    if (!u) return res.status(401).json({ error: 'Önce giriş yapın.' });
    if (u.banned) return res.status(403).json({ error: 'Bu hesap engellendi.' });
    next();
  } catch (e) { console.error(e); res.status(500).json({ error: 'Sunucu hatası, tekrar deneyin.' }); }
};

// Ödüller: [1., 2., 3.]. Hafta pazartesi başlar.
const PRIZES = { week: [15, 5, 2], month: [30, 5, 2] };
const LOCAL = "AT TIME ZONE 'Europe/Istanbul'";

// Biten dönemlerin ödüllerini bir kez dağıtır. Eşitlikte sayıya önce ulaşan öndedir.
const LABELS = { day: 'Günlük sıralama ödülü', week: 'Haftalık sıralama ödülü', month: 'Aylık sıralama ödülü' };
async function settle() {
  for (const [kind, prizes] of Object.entries(PRIZES)) {
    await db.query(`
      WITH scores AS (
        SELECT date_trunc($1, at ${LOCAL})::date AS start, user_id, count(*) n, max(at) last
        FROM answers WHERE ok AND user_id ${NO_GUEST} AND user_id NOT IN (SELECT id FROM users WHERE banned) AND at ${LOCAL} < date_trunc($1, now() ${LOCAL}) GROUP BY 1, 2),
      fresh AS (INSERT INTO rewards(kind, start) SELECT $1, start FROM scores GROUP BY start
        ON CONFLICT DO NOTHING RETURNING start),
      won AS (SELECT user_id, sum(($2::int[])[r]) p FROM (
        SELECT user_id, row_number() OVER (PARTITION BY start ORDER BY n DESC, last) r
        FROM scores JOIN fresh USING (start)) x WHERE r <= 3 GROUP BY user_id),
      log AS (INSERT INTO events(user_id, text, points) SELECT user_id, $3::text, p::int FROM won)
      UPDATE users SET points = points + won.p FROM won WHERE users.id = won.user_id`, [kind, prizes, LABELS[kind]]);
  }
}
const periodBoard = kind => db.query(`
  SELECT u.name, count(*)::int AS points FROM answers a JOIN users u ON u.id = a.user_id
  WHERE a.ok AND NOT u.banned AND u.id ${NO_GUEST} AND a.at ${LOCAL} >= date_trunc($1, now() ${LOCAL})
  GROUP BY u.id ORDER BY count(*) DESC, max(a.at) LIMIT 50`, [kind]);

app.get('/api/config', (req, res) => res.json({ clientId: GOOGLE_CLIENT_ID }));

// Google ile giriş: ilk girişte hesap otomatik açılır (kayıt)
app.post('/api/login', wrap(async (req, res) => {
  let p;
  try {
    p = (await google.verifyIdToken({ idToken: req.body.credential, audience: GOOGLE_CLIENT_ID })).getPayload();
  } catch { return res.status(401).json({ error: 'Google girişi doğrulanamadı.' }); }
  await db.query(`INSERT INTO users(id,name) VALUES($1,$2)
    ON CONFLICT(id) DO UPDATE SET name=$2`, [p.sub, p.name || 'Oyuncu']);
  req.session.uid = p.sub;
  res.json({ ok: true });
}));
app.post('/api/logout', (req, res) => { req.session = null; res.json({ ok: true }); });

app.get('/api/state', wrap(async (req, res) => {
  const uid = req.session.uid || '';
  await settle();
  const [day, week, month] = await Promise.all(['day', 'week', 'month'].map(periodBoard));
  const [me, questions, board] = await Promise.all([
    db.query(`SELECT name, points, banned, pid, (SELECT count(*)::int FROM events e WHERE e.user_id = users.id AND NOT seen) + (SELECT count(*)::int FROM chests h WHERE h.user_id = users.id AND NOT opened) AS unseen, CASE WHEN last_day >= ${TODAY} - 1 THEN streak ELSE 0 END AS streak
      FROM users WHERE id=$1`, [uid]),
    uid ? db.query(`SELECT q.id, q.text, q.options, q.type, u.name AS author FROM questions q JOIN users u ON u.id = q.author
      WHERE NOT u.banned AND NOT q.deleted AND q.author <> $1 AND NOT EXISTS
      (SELECT 1 FROM answers a WHERE a.question_id=q.id AND a.user_id=$1)
      ORDER BY q.id DESC LIMIT 20`, [uid]) : { rows: [] },
    db.query(`SELECT name, points, CASE WHEN last_day >= ${TODAY} - 1 THEN streak ELSE 0 END AS streak
      FROM users WHERE points > 0 AND NOT banned AND id ${NO_GUEST} ORDER BY points DESC, name LIMIT 50`)
  ]);
  res.json({ me: me.rows[0] || null, questions: questions.rows, board: board.rows,
    periods: { day: day.rows, week: week.rows, month: month.rows } });
}));

// Şifre sunucuda kontrol edilir; 15 dakikada en fazla 5 yanlış deneme
const fails = new Map();
let all = { n: 0, until: 0 };
// Kod kontrolü (soru oluşturma ve silme için ortak); yanlış denemeler sınırlıdır
function codeOk(req, res, code, expected = QUESTION_PASSWORD) {
  const uid = req.session.uid, now = Date.now();
  let f = fails.get(uid);
  if (!f || now > f.until) f = { n: 0, until: now + 15 * 60000 };
  if (now > all.until) all = { n: 0, until: now + 15 * 60000 };
  if (f.n >= 5 || all.n >= 30) {
    res.status(429).json({ error: 'Çok fazla yanlış deneme. 15 dakika bekleyin.' });
    return false;
  }
  if (code !== expected) {
    f.n++; all.n++; fails.set(uid, f);
    res.status(403).json({ error: 'Kod yanlış.' });
    return false;
  }
  return true;
}

app.post('/api/manage', auth, wrap(async (req, res) => {
  if (!codeOk(req, res, req.body.code)) return;
  const r = await db.query(`SELECT q.id, q.text, u.name AS author FROM questions q
    JOIN users u ON u.id = q.author WHERE NOT q.deleted ORDER BY q.id DESC`);
  res.json({ questions: r.rows });
}));
// Silinen soru gizlenir; kazanılmış puanlar ve dönem sıralaması bozulmaz
app.post('/api/delete', auth, wrap(async (req, res) => {
  if (!codeOk(req, res, req.body.code)) return;
  await db.query('UPDATE questions SET deleted = true WHERE id = $1', [Number(req.body.id) || 0]);
  res.json({ ok: true });
}));

app.post('/api/questions', auth, wrap(async (req, res) => {
  const { password, questions } = req.body;
  if (!codeOk(req, res, password)) return;
  const ok = s => typeof s === 'string' && s.trim() && s.length <= 500;
  const valid = q => {
    if (!q || !ok(q.text)) return false;
    if (q.type === 'text') return oneWord(q.answer);
    if (!Array.isArray(q.options) || !q.options.every(ok)) return false;
    if (q.type === 'poll') return q.options.length >= 2 && q.options.length <= 4;
    return q.type === 'choice' && q.options.length === 4 && [0, 1, 2, 3].includes(q.correct);
  };
  if (!Array.isArray(questions) || !questions.length || questions.length > 50 || !questions.every(valid))
    return res.status(400).json({ error: 'Eksik ya da hatalı soru var. Yazılı sorunun cevabı tek kelime olmalı.' });
  // Tek sorguda eklenir: ya hepsi yüklenir ya hiçbiri
  await db.query(`INSERT INTO questions(author,type,text,options,correct,answer_text)
    SELECT $1, x.type, x.text, x.options, x.correct, x.answer_text
    FROM jsonb_to_recordset($2::jsonb) AS x(type text, text text, options jsonb, correct int, answer_text text)`,
    [req.session.uid, JSON.stringify(questions.map(q => ({ type: q.type, text: q.text.trim(),
      options: q.type === 'text' ? [] : q.options.map(o => o.trim()), correct: q.type === 'choice' ? q.correct : 0,
      answer_text: q.type === 'text' ? q.answer.trim() : null })))]);
  res.json({ ok: true, count: questions.length });
}));

// Yazılı cevap: tek kelime. Türkçe küçük harfe çevrilir, doğru kelime + ek kabul edilir (kitap → kitabı)
const oneWord = s => typeof s === 'string' && /^\S{1,40}$/.test(s.trim());
const norm = s => s.trim().toLocaleLowerCase('tr').replace(/['’.!?,]/g, '').replace(/[âîû]/g, m => ({ â: 'a', î: 'i', û: 'u' })[m]);
const SUFFIX = /^(l[ae]r)?([iıuü]?(m|n|miz|mız|muz|müz|niz|nız|nuz|nüz)|s?[iıuü])?(n[iıuü]n|[iıuü]n)?(y?[ae]|y?[iıuü]|n[ae]|n[iıuü])?(n?d[ae]n?|t[ae]n?)?(ki)?(y?l[ae])?(y?d[iıuü]r?|t[iıuü]r?|y?m[iıuü]ş)?$/;
function matches(given, answer) {
  const g = norm(given), a = norm(answer), soft = { p: 'b', ç: 'c', t: 'd', k: 'ğ' }[a.slice(-1)];
  return [a, soft && a.slice(0, -1) + soft, a.endsWith('nk') && a.slice(0, -1) + 'g'].some(stem => {
    if (!stem || !g.startsWith(stem)) return false;
    const ek = g.slice(stem.length);
    return SUFFIX.test(ek) && (stem === a || /^[aeıioöuü]/.test(ek));
  });
}

// Aylık anket görevi: ayda bir kez, 5 anket = 5 puan
const MONTH = "date_trunc('month', now() AT TIME ZONE 'Europe/Istanbul')";
const pollCount = async (q, uid) => (await q.query(`SELECT count(*)::int AS n FROM answers a JOIN questions s ON s.id = a.question_id
  WHERE a.user_id=$1 AND s.type='poll' AND date_trunc('month', a.at AT TIME ZONE 'Europe/Istanbul') = ${MONTH}`, [uid])).rows[0].n;
async function pollMission(c, uid) {
  const n = await pollCount(c, uid);
  const done = n >= 5 && !!(await c.query(`INSERT INTO missions(user_id, month) VALUES($1, ${MONTH}::date) ON CONFLICT DO NOTHING`, [uid])).rowCount;
  if (done) {
    await c.query('UPDATE users SET points=points+5 WHERE id=$1', [uid]);
    await c.query("INSERT INTO events(user_id, text, points) VALUES($1, 'Aylık anket görevi', 5)", [uid]);
  }
  return { progress: Math.min(n, 5), done };
}


// Rekor silme ve banlama: kodlar Render'daki RECORD_CODE ve BAN_CODE değişkenlerinden okunur
app.post('/api/admin', auth, wrap(async (req, res) => {
  const { action, code, userId, ban } = req.body;
  const expected = action === 'ban' ? process.env.BAN_CODE : process.env.RECORD_CODE;
  if (!expected) return res.status(400).json({ error: 'Bu kod Render’da henüz eklenmemiş.' });
  if (!codeOk(req, res, code, expected)) return;
  if (action === 'chat') { await db.query('DELETE FROM messages'); return res.json({ users: [] }); }
  if (userId && action === 'ban') await db.query('UPDATE users SET banned=$2 WHERE id=$1', [userId, !!ban]);
  else if (userId) {
    await db.query('UPDATE users SET points=0, streak=0, last_day=NULL WHERE id=$1', [userId]);
    await db.query('UPDATE answers SET ok=false WHERE user_id=$1', [userId]);
  }
  const r = await db.query(`SELECT id, name, points, banned,
    (SELECT string_agg(reason, ' | ') FROM reports WHERE about_id = users.id) AS reports FROM users
    WHERE id ${NO_GUEST} ${action === 'ban' ? '' : 'AND (points > 0 OR streak > 0)'} ORDER BY points DESC, name LIMIT 500`);
  res.json({ users: r.rows });
}));

// Sohbet: 3 günde bir sıfırlanır
const period = col => `(((${col}) AT TIME ZONE 'Europe/Istanbul')::date - date '2026-01-01') / 3`;
app.get('/api/chat', auth, wrap(async (req, res) => {
  await db.query(`DELETE FROM messages WHERE ${period('at')} < ${period('now()')}`);
  const [m, r] = await Promise.all([
    db.query(`SELECT m.id, m.text, u.name, u.pid, m.user_id = $1 AS mine FROM messages m
      JOIN users u ON u.id = m.user_id WHERE NOT u.banned AND u.id ${NO_GUEST} ORDER BY m.id DESC LIMIT 100`, [req.session.uid]),
    db.query(`SELECT to_char(date '2026-01-01' + (${period('now()')} + 1) * 3, 'DD.MM.YYYY') AS d`)
  ]);
  res.json({ messages: m.rows.reverse(), resets: r.rows[0].d });
}));
const lastMsg = new Map();
app.post('/api/chat', auth, wrap(async (req, res) => {
  const uid = req.session.uid, text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
  if (!text || text.length > 300) return res.status(400).json({ error: 'Mesaj 1-300 karakter olmalı.' });
  if (Date.now() - (lastMsg.get(uid) || 0) < 2000) return res.status(429).json({ error: 'Biraz yavaş!' });
  lastMsg.set(uid, Date.now());
  await db.query('INSERT INTO messages(user_id, text) VALUES($1, $2)', [uid, text]);
  res.json({ ok: true });
}));

// Ödüller: yeni gelenler sekmeyi parlatır, sekme açılınca görülmüş sayılır
app.get('/api/unseen', auth, wrap(async (req, res) => {
  const r = await db.query('SELECT (SELECT count(*) FROM events WHERE user_id=$1 AND NOT seen)::int + (SELECT count(*) FROM chests WHERE user_id=$1 AND NOT opened)::int AS unseen', [req.session.uid]);
  res.json(r.rows[0]);
}));
app.get('/api/rewards', auth, wrap(async (req, res) => {
  const r = await db.query(`SELECT text, points, seen, to_char(at AT TIME ZONE 'Europe/Istanbul', 'DD.MM HH24:MI') AS day
    FROM events WHERE user_id=$1 ORDER BY id DESC LIMIT 50`, [req.session.uid]);
  await db.query('UPDATE events SET seen=true WHERE user_id=$1 AND NOT seen', [req.session.uid]);
  const h = await db.query('SELECT id, rarity, source FROM chests WHERE user_id=$1 AND NOT opened ORDER BY id', [req.session.uid]);
  res.json({ events: r.rows, chests: h.rows, polls: await pollCount(db, req.session.uid) });
}));

// Kişi listesi ve bildirme (Google kimliği yerine sıra numarası kullanılır)
app.get('/api/users', auth, wrap(async (req, res) => {
  const r = await db.query(`SELECT pid, name FROM users WHERE id <> $1 AND NOT banned AND id ${NO_GUEST} ORDER BY name`, [req.session.uid]);
  res.json({ users: r.rows });
}));
const lastReport = new Map();
app.post('/api/report', auth, wrap(async (req, res) => {
  const uid = req.session.uid, reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
  if (!reason || reason.length > 300) return res.status(400).json({ error: 'Nedeni 1-300 karakterle yaz.' });
  if (Date.now() - (lastReport.get(uid) || 0) < 30000) return res.status(429).json({ error: 'Biraz bekleyip tekrar dene.' });
  const r = await db.query(`INSERT INTO reports(from_id, about_id, reason)
    SELECT $1::text, id, $3::text FROM users WHERE pid=$2 AND id <> $1::text`, [uid, Number(req.body.pid) || 0, reason]);
  if (!r.rowCount) return res.status(404).json({ error: 'Kişi bulunamadı.' });
  lastReport.set(uid, Date.now());
  res.json({ ok: true });
}));

// Sohbetten puan gönderme: gönderenden düşer, yalnızca seçilen kişiye eklenir
app.post('/api/send', auth, wrap(async (req, res) => {
  const uid = req.session.uid, amount = Number(req.body.amount), pid = Number(req.body.pid) || 0;
  if (!Number.isInteger(amount) || amount < 1 || amount > 1000000) return res.status(400).json({ error: 'Geçerli bir miktar yaz.' });
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const fail = async error => { await c.query('ROLLBACK'); res.status(400).json({ error }); };
    const from = (await c.query('UPDATE users SET points=points-$1 WHERE id=$2 AND points>=$1 RETURNING name', [amount, uid])).rows[0];
    if (!from) return await fail('Yeterli puanın yok.');
    const to = (await c.query(`UPDATE users SET points=points+$1 WHERE pid=$2 AND id<>$3 AND NOT banned AND id ${NO_GUEST} RETURNING id`, [amount, pid, uid])).rows[0];
    if (!to) return await fail('Kişi bulunamadı.');
    await c.query('INSERT INTO events(user_id, text, points) VALUES($1, $2, $3)', [to.id, `${from.name} sana puan gönderdi`, amount]);
    await c.query('COMMIT');
    res.json({ ok: true });
  } catch (e) { await c.query('ROLLBACK'); throw e; }
  finally { c.release(); }
}));

// Kodla puan alma (her seferde en fazla 100). Kod Render'daki POINT_CODE değişkeninde
app.post('/api/redeem', auth, wrap(async (req, res) => {
  const { code, amount } = req.body;
  if (!process.env.POINT_CODE) return res.status(400).json({ error: 'Puan kodu Render’da henüz eklenmemiş.' });
  if (!codeOk(req, res, code, process.env.POINT_CODE)) return;
  if (!Number.isInteger(amount) || amount < 1 || amount > 100) return res.status(400).json({ error: '1 ile 100 arası bir miktar yaz.' });
  await db.query('UPDATE users SET points=points+$1 WHERE id=$2', [amount, req.session.uid]);
  await db.query("INSERT INTO events(user_id, text, points) VALUES($1, 'Kodla alınan puan', $2)", [req.session.uid, amount]);
  res.json({ ok: true });
}));

app.post('/api/open', auth, wrap(async (req, res) => {
  const uid = req.session.uid, c = await db.connect();
  try {
    await c.query('BEGIN');
    const h = (await c.query(`UPDATE chests SET opened=true, rarity=COALESCE(rarity, $3)
      WHERE id=$1 AND user_id=$2 AND NOT opened RETURNING rarity`, [Number(req.body.id) || 0, uid, roll()])).rows[0];
    if (!h) { await c.query('ROLLBACK'); return res.status(409).json({ error: 'Bu sandık açılamaz.' }); }
    const [name, points] = RARITY[h.rarity];
    await c.query('UPDATE users SET points=points+$1 WHERE id=$2', [points, uid]);
    await c.query('INSERT INTO events(user_id, text, points, seen) VALUES($1, $2, $3, true)', [uid, `${name} sandık`, points]);
    await c.query('COMMIT');
    res.json({ rarity: h.rarity, points });
  } catch (e) { await c.query('ROLLBACK'); throw e; }
  finally { c.release(); }
}));

// Ödül gönder: bir kişiye ya da herkese sandık (puan koduyla)
app.post('/api/gift', auth, wrap(async (req, res) => {
  const { code, to, rarity } = req.body;
  if (!process.env.POINT_CODE) return res.status(400).json({ error: 'Puan kodu Render’da henüz eklenmemiş.' });
  if (!codeOk(req, res, code, process.env.POINT_CODE)) return;
  const fixed = ['normal', 'destansi', 'efsanevi', 'mitik'].includes(rarity) ? rarity : null;
  const r = await db.query(`INSERT INTO chests(user_id, rarity, source)
    SELECT id, $1::text, CASE WHEN $4::boolean THEN 'Kodla alındı' ELSE 'Hediye: ' || (SELECT name FROM users WHERE id=$2) END
    FROM users WHERE NOT banned AND id ${NO_GUEST}
    AND CASE WHEN $4::boolean THEN id = $2 ELSE ($3::int = 0 OR pid = $3::int) END`,
    [fixed, req.session.uid, to === 'all' ? 0 : Number(to) || -1, to === 'me']);
  if (!r.rowCount) return res.status(404).json({ error: 'Kişi bulunamadı.' });
  res.json({ count: r.rowCount });
}));

app.post('/api/answer', auth, wrap(async (req, res) => {
  const uid = req.session.uid, id = Number(req.body.id) || 0, { choice, text } = req.body;
  const c = await db.connect();
  const fail = async (status, error) => { await c.query('ROLLBACK'); res.status(status).json({ error }); };
  try {
    await c.query('BEGIN');
    const u = (await c.query(`SELECT streak, last_day = ${TODAY} AS today,
      last_day = ${TODAY} - 1 AS yesterday FROM users WHERE id=$1 FOR UPDATE`, [uid])).rows[0];
    const q = (await c.query('SELECT type, options, correct, answer_text FROM questions WHERE id=$1 AND author<>$2 AND NOT deleted', [id, uid])).rows[0];
    if (!u || !q) return await fail(409, 'Bu soruyu cevaplayamazsınız.');
    const written = q.type === 'text';
    if (written ? !oneWord(text) : !(Number.isInteger(choice) && choice >= 0 && choice < q.options.length))
      return await fail(400, written ? 'Sadece tek kelime yaz.' : 'Geçersiz cevap.');
    const right = q.type === 'poll' ? null : written ? matches(text, q.answer_text) : q.correct === choice;
    const first = (await c.query('INSERT INTO answers(user_id,question_id,ok,choice) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
      [uid, id, right, written ? null : choice])).rowCount;
    if (!first) return await fail(409, 'Bu soruyu zaten cevapladınız.');
    if (q.type === 'poll') {
      const mission = await pollMission(c, uid);
      const counts = (await c.query('SELECT choice, count(*)::int AS n FROM answers WHERE question_id=$1 GROUP BY choice', [id])).rows;
      await c.query('COMMIT');
      return res.json({ poll: q.options.map((_, i) => counts.find(r => r.choice === i)?.n || 0), ...mission });
    }
    let bonus = 0, chest = false;
    if (right) {
      let streak = u.streak;
      if (!u.today) {
        streak = u.yesterday ? streak + 1 : 1;
        if (streak % 7 === 0) bonus = 10;
        chest = true;
        await c.query("INSERT INTO chests(user_id, source) VALUES($1, 'Günlük seri')", [uid]);
      }
      await c.query(`UPDATE users SET points=points+$1, streak=$2, last_day=${TODAY} WHERE id=$3`,
        [1 + bonus, streak, uid]);
    }
    if (bonus) await c.query("INSERT INTO events(user_id, text, points) VALUES($1, '7 günlük seri bonusu', 10)", [uid]);
    await c.query('COMMIT');
    res.json({ right, bonus, chest, correct: written ? q.answer_text : q.correct });
  } catch (e) { await c.query('ROLLBACK'); throw e; }
  finally { c.release(); }
}));

db.query(`
  CREATE TABLE IF NOT EXISTS users(id text PRIMARY KEY, name text NOT NULL,
    points int NOT NULL DEFAULT 0, streak int NOT NULL DEFAULT 0, last_day date);
  CREATE TABLE IF NOT EXISTS questions(id serial PRIMARY KEY, author text REFERENCES users(id),
    text text NOT NULL, options jsonb NOT NULL, correct int NOT NULL);
  CREATE TABLE IF NOT EXISTS answers(user_id text REFERENCES users(id),
    question_id int REFERENCES questions(id), PRIMARY KEY(user_id, question_id));
  ALTER TABLE questions ADD COLUMN IF NOT EXISTS deleted boolean NOT NULL DEFAULT false;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS banned boolean NOT NULL DEFAULT false;
  CREATE TABLE IF NOT EXISTS messages(id serial PRIMARY KEY, user_id text REFERENCES users(id),
    text text NOT NULL, at timestamptz NOT NULL DEFAULT now());
  ALTER TABLE users ADD COLUMN IF NOT EXISTS pid serial;
  CREATE TABLE IF NOT EXISTS events(id serial PRIMARY KEY, user_id text REFERENCES users(id), text text NOT NULL,
    points int NOT NULL, at timestamptz NOT NULL DEFAULT now(), seen boolean NOT NULL DEFAULT false);
  CREATE TABLE IF NOT EXISTS chests(id serial PRIMARY KEY, user_id text REFERENCES users(id), rarity text,
    source text NOT NULL, opened boolean NOT NULL DEFAULT false);
  ALTER TABLE questions ADD COLUMN IF NOT EXISTS type text NOT NULL DEFAULT 'choice';
  ALTER TABLE questions ADD COLUMN IF NOT EXISTS answer_text text;
  ALTER TABLE answers ADD COLUMN IF NOT EXISTS choice int;
  CREATE TABLE IF NOT EXISTS missions(user_id text REFERENCES users(id), month date, PRIMARY KEY(user_id, month));
  CREATE TABLE IF NOT EXISTS reports(id serial PRIMARY KEY, from_id text REFERENCES users(id),
    about_id text REFERENCES users(id), reason text NOT NULL, at timestamptz NOT NULL DEFAULT now());
  ALTER TABLE answers ADD COLUMN IF NOT EXISTS ok boolean;
  ALTER TABLE answers ADD COLUMN IF NOT EXISTS at timestamptz NOT NULL DEFAULT now();
  CREATE TABLE IF NOT EXISTS rewards(kind text, start date, PRIMARY KEY(kind, start));
`).then(() => app.listen(PORT, () => console.log('Hazır: ' + PORT)))
  .catch(e => { console.error(e); process.exit(1); });
