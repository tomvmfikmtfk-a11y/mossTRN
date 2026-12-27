const express = require('express');
const fs = require('fs');
const path = require('path');
const { randomUUID, randomInt } = require('crypto');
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
// index.html en dışta da public klasöründe de olsa bulunur
app.get('/', (req, res) => {
  const found = ['', 'public', 'Public'].flatMap(d => {
    try {
      return fs.readdirSync(path.join(__dirname, d))
        .filter(f => /^index.*\.html?(\.txt)?$/i.test(f)).map(f => path.join(__dirname, d, f));
    } catch { return []; }
  });
  // birden fazlaysa misafir girişi olan yeni sürümü seç
  const file = found.find(f => fs.readFileSync(f, 'utf8').includes('id="guest"')) || found[0];
  if (!file) return res.status(500).send('index.html bulunamadı. Depodaki dosyalar: ' + fs.readdirSync(__dirname).join(', '));
  res.type('html').send(fs.readFileSync(file, 'utf8'));
});

const TODAY = "(now() AT TIME ZONE 'Europe/Istanbul')::date";
const wrap = fn => (req, res) => fn(req, res).catch(e => {
  console.error(e); res.status(500).json({ error: 'Sunucu hatası, tekrar deneyin.' });
});
const auth = (req, res, next) =>
  req.session.uid ? next() : res.status(401).json({ error: 'Önce giriş yapın.' });

// Ödüller: [1., 2., 3.]. Hafta pazartesi başlar.
const PRIZES = { day: [2, 5, 2], week: [15, 5, 2], month: [30, 5, 2] };
const LOCAL = "AT TIME ZONE 'Europe/Istanbul'";

// Biten dönemlerin ödüllerini bir kez dağıtır. Eşitlikte sayıya önce ulaşan öndedir.
async function settle() {
  for (const [kind, prizes] of Object.entries(PRIZES)) {
    await db.query(`
      WITH scores AS (
        SELECT date_trunc($1, at ${LOCAL})::date AS start, user_id, count(*) n, max(at) last
        FROM answers WHERE ok AND at ${LOCAL} < date_trunc($1, now() ${LOCAL}) GROUP BY 1, 2),
      fresh AS (INSERT INTO rewards(kind, start) SELECT $1, start FROM scores GROUP BY start
        ON CONFLICT DO NOTHING RETURNING start),
      won AS (SELECT user_id, sum(($2::int[])[r]) p FROM (
        SELECT user_id, row_number() OVER (PARTITION BY start ORDER BY n DESC, last) r
        FROM scores JOIN fresh USING (start)) x WHERE r <= 3 GROUP BY user_id)
      UPDATE users SET points = points + won.p FROM won WHERE users.id = won.user_id`, [kind, prizes]);
  }
}
const periodBoard = kind => db.query(`
  SELECT u.name, count(*)::int AS points FROM answers a JOIN users u ON u.id = a.user_id
  WHERE a.ok AND a.at ${LOCAL} >= date_trunc($1, now() ${LOCAL})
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
// Misafir girişi: Google hesabı olmadan geçici bir oyuncu açar
app.post('/api/guest', wrap(async (req, res) => {
  const id = 'guest:' + randomUUID();
  await db.query('INSERT INTO users(id,name) VALUES($1,$2)', [id, 'Misafir ' + randomInt(1000, 10000)]);
  req.session.uid = id;
  res.json({ ok: true });
}));
app.post('/api/logout', (req, res) => { req.session = null; res.json({ ok: true }); });

app.get('/api/state', wrap(async (req, res) => {
  const uid = req.session.uid || '';
  await settle();
  const [day, week, month] = await Promise.all(['day', 'week', 'month'].map(periodBoard));
  const [me, questions, board] = await Promise.all([
    db.query(`SELECT name, points, CASE WHEN last_day >= ${TODAY} - 1 THEN streak ELSE 0 END AS streak
      FROM users WHERE id=$1`, [uid]),
    uid ? db.query(`SELECT q.id, q.text, q.options, u.name AS author FROM questions q JOIN users u ON u.id = q.author
      WHERE q.author <> $1 AND NOT EXISTS
      (SELECT 1 FROM answers a WHERE a.question_id=q.id AND a.user_id=$1)
      ORDER BY q.id DESC LIMIT 20`, [uid]) : { rows: [] },
    db.query(`SELECT name, points, CASE WHEN last_day >= ${TODAY} - 1 THEN streak ELSE 0 END AS streak
      FROM users ORDER BY points DESC, name LIMIT 50`)
  ]);
  res.json({ me: me.rows[0] || null, questions: questions.rows, board: board.rows,
    periods: { day: day.rows, week: week.rows, month: month.rows } });
}));

// Şifre sunucuda kontrol edilir; 15 dakikada en fazla 5 yanlış deneme
const fails = new Map();
let all = { n: 0, until: 0 };
app.post('/api/questions', auth, wrap(async (req, res) => {
  const uid = req.session.uid, now = Date.now();
  let f = fails.get(uid);
  if (!f || now > f.until) f = { n: 0, until: now + 15 * 60000 };
  if (now > all.until) all = { n: 0, until: now + 15 * 60000 };
  if (f.n >= 5 || all.n >= 30) return res.status(429).json({ error: 'Çok fazla yanlış deneme. 15 dakika bekleyin.' });
  const { password, questions } = req.body;
  if (password !== QUESTION_PASSWORD) {
    f.n++; all.n++; fails.set(uid, f);
    return res.status(403).json({ error: 'Soru Kodu yanlış, soru oluşturulmadı.' });
  }
  const ok = s => typeof s === 'string' && s.trim() && s.length <= 500;
  const valid = q => q && ok(q.text) && Array.isArray(q.options) && q.options.length === 4
    && q.options.every(ok) && [0, 1, 2, 3].includes(q.correct);
  if (!Array.isArray(questions) || !questions.length || questions.length > 50 || !questions.every(valid))
    return res.status(400).json({ error: '1-50 soru gönderin; her soruda 4 şık ve doğru cevap dolu olmalı.' });
  // Tek sorguda eklenir: ya hepsi yüklenir ya hiçbiri
  await db.query(`INSERT INTO questions(author,text,options,correct)
    SELECT $1, x.text, x.options, x.correct
    FROM jsonb_to_recordset($2::jsonb) AS x(text text, options jsonb, correct int)`,
    [uid, JSON.stringify(questions.map(q =>
      ({ text: q.text.trim(), options: q.options.map(o => o.trim()), correct: q.correct })))]);
  res.json({ ok: true, count: questions.length });
}));

app.post('/api/answer', auth, wrap(async (req, res) => {
  const uid = req.session.uid, id = Number(req.body.id), choice = req.body.choice;
  if (!Number.isInteger(id) || ![0, 1, 2, 3].includes(choice))
    return res.status(400).json({ error: 'Geçersiz cevap.' });
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const u = (await c.query(`SELECT streak, last_day = ${TODAY} AS today,
      last_day = ${TODAY} - 1 AS yesterday FROM users WHERE id=$1 FOR UPDATE`, [uid])).rows[0];
    const q = (await c.query('SELECT correct FROM questions WHERE id=$1 AND author<>$2', [id, uid])).rows[0];
    const first = u && q && (await c.query(
      'INSERT INTO answers(user_id,question_id,ok) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
      [uid, id, q.correct === choice])).rowCount;
    if (!first) {
      await c.query('ROLLBACK');
      return res.status(409).json({ error: 'Bu soruyu cevaplayamazsınız.' });
    }
    const right = q.correct === choice;
    let bonus = 0;
    if (right) {
      let streak = u.streak;
      if (!u.today) {
        streak = u.yesterday ? streak + 1 : 1;
        if (streak % 7 === 0) bonus = 10;
      }
      await c.query(`UPDATE users SET points=points+$1, streak=$2, last_day=${TODAY} WHERE id=$3`,
        [1 + bonus, streak, uid]);
    }
    await c.query('COMMIT');
    res.json({ right, bonus, correct: q.correct });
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
  ALTER TABLE answers ADD COLUMN IF NOT EXISTS ok boolean;
  ALTER TABLE answers ADD COLUMN IF NOT EXISTS at timestamptz NOT NULL DEFAULT now();
  CREATE TABLE IF NOT EXISTS rewards(kind text, start date, PRIMARY KEY(kind, start));
`).then(() => app.listen(PORT, () => console.log('Hazır: ' + PORT)))
  .catch(e => { console.error(e); process.exit(1); });
