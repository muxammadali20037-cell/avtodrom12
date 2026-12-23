import { accessCheck } from './access-routes.js';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import { pool } from '../backend/src/db.js';
import { runOnce } from '../backend/src/schema-once.js';
import { ensureQuotaSchema, quotaForInsert } from './quota-routes.js';
import { logChange } from './audit-routes.js';
import { postOf } from '../backend/src/post.js';
import { ddl } from '../backend/src/schema-once.js';

/* =========================================================================
   QR CHEK — avtoshkola o'quvchisi uchun (CHEK SHU YERDA CHIQADI)

   IKKI LOYIHA:
     • avtodrom12 (shu repo) — CHEK CHIQARADI. Operator belgilagan bitta
       avtoshkolaning o'quvchisiga QR kodli chek beriladi. Dars TEKIN.
     • Avtodrom (boshqa repo) — INSTRUKTOR PANELI CHEKNI SKANERLAYDI.
       Skanerlanganda dars Avtodrom dagi instruktor jadvaliga va
       hisobotiga tushadi, shu bilan birga bu yerda ham yoziladi.

   OQIM:
     1) Operator chek chiqaradi → receipts (status='issued', AVS-12345).
        SHU ZAHOTI DAVOMAT HAM YOZILADI (receipts.attendance_id) — xuddi
        «Davomat yozish» kabi: o'quvchining darslar soni oshadi, nechinchi
        kelishi (visit_index) va limit hisobi yoziladi.
     2) O'quvchi chekni instruktorga beradi
     3) Avtodrom instruktor paneli QR ni skanerlaydi va shu yerdagi
        /api/receipts/redeem ga murojaat qiladi (maxfiy kalit bilan):
        chek 'scanned' bo'ladi va bu yerda ham sessiya ochiladi
     4) Dars yakunlanganda Avtodrom /api/receipts/complete ga xabar beradi

   ENDPOINTLAR
     Operator (JWT):
       GET/PUT /api/receipts/config       — chek beriladigan avtoshkola
       POST    /api/receipts              — chek chiqarish
       GET     /api/receipts?date=&status=— cheklar ro'yxati
       POST    /api/receipts/:id/cancel   — bekor qilish
     Avtodrom serveri (X-Receipt-Key maxfiy kaliti, JWT kerak emas):
       GET     /api/receipts/verify?code= — chekni tekshirish (ishlatmaydi)
       POST    /api/receipts/redeem       — chekni ishlatish + sessiya
       POST    /api/receipts/complete     — darsni yakunlash
       POST    /api/receipts/release      — dars ochilmadi, chekni qaytarish
   ========================================================================= */

const JWT_SECRET = process.env.JWT_SECRET || 'dev-only-change-me';
const REGIONS = ['01','10','20','25','30','40','50','60','70','75','80','85','90','95'];
const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
const text = v => String(v ?? '').trim();

function send(res, status, data) {
  if (res.headersSent) return true;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(data));
  return true;
}

function userId(req) {
  try {
    const h = req.headers?.authorization || '';
    if (!h.startsWith('Bearer ')) return null;
    return String(jwt.verify(h.slice(7), JWT_SECRET).sub);
  } catch { return null; }
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') { try { return JSON.parse(req.body); } catch { return {}; } }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  let parsed = {};
  try { parsed = raw ? JSON.parse(raw) : {}; } catch { parsed = {}; }
  req.body = parsed; req._body = true;
  return parsed;
}

/* ---------------- SXEMA (ishga tushganda o'zi yaratiladi) ----------------
   Repo'dagi mavjud uslub: v3-routes.js ham shunday qiladi. Shu sabab
   qo'lda SQL ishga tushirish shart emas — birinchi so'rovda tayyorlanadi. */
let schemaPromise = null;
function ensureSchema() {
  if (schemaPromise) return schemaPromise;
  /* Xato bo'lsa keshlamaymiz: sovuq startda baza uyqudan uyg'onayotgan
     bo'lsa hamma DDL yiqiladi va shu instansiya umrbod 500 berardi. */
  const first = [];
  schemaPromise = runOnce('receipt-schema-v1', async () => {
    const q = async sql => { try { await pool.query(sql); } catch (e) { first.push(e); console.error('RECEIPT SCHEMA:', e.message); } };
    await q(`
      CREATE TABLE IF NOT EXISTS receipts(
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id TEXT NOT NULL,
        code VARCHAR(16) NOT NULL,
        customer_type VARCHAR(20) NOT NULL DEFAULT 'school',
        school_id UUID NULL,
        group_id UUID NULL,
        student_id UUID NULL,
        customer_name VARCHAR(160) NULL,
        customer_phone VARCHAR(50) NULL,
        instructor_id UUID NULL,
        vehicle_plate VARCHAR(30) NULL,
        planned_minutes INTEGER NOT NULL DEFAULT 60,
        amount NUMERIC(12,2) NOT NULL DEFAULT 0,
        payment_method VARCHAR(20) NOT NULL DEFAULT 'cash',
        cash_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
        terminal_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
        status VARCHAR(20) NOT NULL DEFAULT 'issued',
        issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        scanned_at TIMESTAMPTZ NULL,
        cancelled_at TIMESTAMPTZ NULL,
        session_id UUID NULL,
        note TEXT NULL
      )
    `);
    await q(`
      CREATE TABLE IF NOT EXISTS receipt_config(
        user_id TEXT PRIMARY KEY,
        school_id UUID NULL,
        default_minutes INTEGER NOT NULL DEFAULT 60,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await q(`CREATE UNIQUE INDEX IF NOT EXISTS idx_receipts_user_code ON receipts(user_id, code)`);
    /* Bitta o'quvchida bir vaqtda bitta ochiq chek */
    await q(`CREATE UNIQUE INDEX IF NOT EXISTS idx_receipts_open_student
             ON receipts(user_id, student_id) WHERE status='issued' AND student_id IS NOT NULL`);
    await q(`CREATE INDEX IF NOT EXISTS idx_receipts_user_issued ON receipts(user_id, issued_at DESC)`);
    await q(`CREATE INDEX IF NOT EXISTS idx_receipts_open ON receipts(user_id, status, issued_at DESC)`);
    await q(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS receipt_id UUID NULL`);
    await q(`CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_receipt_unique ON sessions(receipt_id) WHERE receipt_id IS NOT NULL`);
    /* Chekni Avtodrom instruktor paneli skanerlaydi — kim skanerlagani
       shu ustunlarda saqlanadi (u instruktor boshqa bazada). */
    await q(`ALTER TABLE receipts ADD COLUMN IF NOT EXISTS scanned_by_name TEXT`);
    await q(`ALTER TABLE receipts ADD COLUMN IF NOT EXISTS scanned_by_ref TEXT`);
    await q(`ALTER TABLE receipts ADD COLUMN IF NOT EXISTS external_booking_id TEXT`);
    /* OCHIQ chek kodi butun bazada yagona — Avtodrom tomoni chekni
       faqat kod bo'yicha topadi, operatorni bilmaydi. */
    await q(`CREATE UNIQUE INDEX IF NOT EXISTS idx_receipts_open_code
             ON receipts(code) WHERE status='issued'`);
    /* Chek chiqarilganda yozilgan davomat qatori (sessions.id) */
    await q(`ALTER TABLE receipts ADD COLUMN IF NOT EXISTS attendance_id UUID NULL`);
    /* Avtodrom'da instruktor «Ketdi» bosgan payt — katta ekrandagi
       teskari sanoq shu bilan to'xtaydi */
    await q(`ALTER TABLE receipts ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ NULL`);
    if (first.length) { schemaPromise = null; throw first[0]; }
    /* Davomatda avtomobil yo'q — vehicle_id bo'sh bo'la olishi kerak.
       compat-routes.js ham shuni qiladi; bu yerda xato bo'lsa chekni
       to'xtatmaymiz (huquq yetmasa ham boshqa yo'llar ishlayversin). */
    try { await pool.query(`ALTER TABLE sessions ALTER COLUMN vehicle_id DROP NOT NULL`); }
    catch (e) { console.error('RECEIPT SCHEMA (vehicle_id):', e.message); }
  }).then(() => runOnce('receipt-paid-v1', async () => {
    /* PULLIK AVTOSHKOLA O'QUVCHISI (23.12.2026): avtoshkola o'quvchisi, lekin
       har kelishida (1 soat, kuniga 1 marta) 100 000 to'laydi; chekni urgan
       instruktorga 30 000 hisoblanadi (faqat hisobotda). */
    await ddl(`ALTER TABLE students ADD COLUMN IF NOT EXISTS paid_lesson BOOLEAN NOT NULL DEFAULT FALSE`);
    await pool.query(`ALTER TABLE receipts ADD COLUMN IF NOT EXISTS paid BOOLEAN NOT NULL DEFAULT FALSE`);
    await pool.query(`ALTER TABLE receipts ADD COLUMN IF NOT EXISTS click_amount NUMERIC(12,2) NOT NULL DEFAULT 0`);
    await pool.query(`ALTER TABLE receipts ADD COLUMN IF NOT EXISTS instructor_share NUMERIC(12,2) NOT NULL DEFAULT 0`);
    await pool.query(`ALTER TABLE receipts ADD COLUMN IF NOT EXISTS post SMALLINT`);
    await pool.query(`ALTER TABLE receipt_config ADD COLUMN IF NOT EXISTS paid_price INTEGER NOT NULL DEFAULT 100000`);
    await pool.query(`ALTER TABLE receipt_config ADD COLUMN IF NOT EXISTS paid_share INTEGER NOT NULL DEFAULT 30000`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_receipts_paid ON receipts(user_id, issued_at DESC) WHERE paid`);
  })).catch(e => { schemaPromise = null; throw e; });
  return schemaPromise;
}

/* ---------------- Yordamchilar ---------------- */
const PAID_PRICE = 100000, PAID_SHARE = 30000;
const PAY_METHODS = { cash: 'Naqd', terminal: 'Terminal', click: 'Klik' };
const tkDay = () => new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 10);

function normalizePlate(v) { return String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }

/** Raqamni vehicles uchun qismlarga ajratadi.
    MUHIM: `plate` matni asosiy ilovadagi plateData() bilan AYNAN bir xil
    yoziladi ("01 111 QQQ" / "01 A 555 AA"). Aks holda o'sha avtomobil
    uchun ikkinchi yozuv paydo bo'lib, band-avtomobil tekshiruvi ishlamay
    qolardi va "Jarayonda" ro'yxatida bitta mashina ikki marta turardi. */
function splitPlate(raw) {
  const s = String(raw || '').toUpperCase().trim();
  let region = '', body = normalizePlate(s);
  const m = s.match(/^(\d{2})\s*([A-Z0-9]{6})$/);
  if (m) { region = m[1]; body = m[2]; }
  else if (body.length === 8 && /^\d{2}/.test(body)) { region = body.slice(0, 2); body = body.slice(2); }
  if (!REGIONS.includes(region)) region = '01';
  if (/^[A-Z]\d{3}[A-Z]{2}$/.test(body)) {
    const firstLetter = body[0], number = body.slice(1, 4), lastLetters = body.slice(4, 6);
    return { region, body, firstLetter, number, lastLetters, plate: `${region} ${firstLetter} ${number} ${lastLetters}` };
  }
  if (/^\d{3}[A-Z]{3}$/.test(body)) {
    const number = body.slice(0, 3), lastLetters = body.slice(3, 6);
    return { region, body, firstLetter: null, number, lastLetters, plate: `${region} ${number} ${lastLetters}` };
  }
  return null;
}

/* ---------------- SXEMANI O'QIB OLISH ----------------
   avtodrom12 ning turli versiyalarida jadvallar turlicha: instruktor
   avtomobili `instructors.vehicle_plate`, `instructors.plate`,
   `instructors.vehicle_id -> vehicles.plate` yoki
   `instructors.settings->>'vehicle_plate'` da bo'lishi mumkin.

   Ustun nomini qattiq yozib qo'ysak, boshqacha sxemadagi bazada
   «column vehicle_plate does not exist» chiqadi — va Postgres'da bu xato
   BUTUN tranzaksiyani yiqitadi, ya'ni chek ham ishlatilmay qoladi.

   Shuning uchun ustunlarni bir marta o'qib olamiz (tranzaksiyadan
   TASHQARIDA — shu sabab u hech qachon chekni buza olmaydi) va SQL ni
   shunga qarab yig'amiz. */
const colCache = new Map();
function tableColumns(name) {
  if (colCache.has(name)) return colCache.get(name);
  const pr = pool.query(
    `SELECT column_name, data_type FROM information_schema.columns
      WHERE table_schema='public' AND table_name=$1`, [name])
    .then(r => new Map(r.rows.map(x => [x.column_name, x.data_type])))
    .catch(e => { colCache.delete(name); throw e; });
  colCache.set(name, pr);
  return pr;
}

/** instructors jadvalida avtomobil raqami qaysi ustunda — SQL ifodasi. */
async function instructorsShape() {
  const ins = await tableColumns('instructors');
  if (!ins.size) return null;                       // jadval umuman yo'q
  const veh = await tableColumns('vehicles');
  const parts = [];
  if (ins.has('vehicle_plate')) parts.push(`NULLIF(i.vehicle_plate::text,'')`);
  if (ins.has('plate'))         parts.push(`NULLIF(i.plate::text,'')`);
  const jsonb = /json/.test(String(ins.get('settings') || ''));
  if (jsonb) parts.push(`NULLIF(i.settings->>'vehicle_plate','')`);
  const join = (ins.has('vehicle_id') && veh.has('plate'))
    ? ` LEFT JOIN vehicles v ON v.id = i.vehicle_id` : '';
  if (join) parts.push(`NULLIF(v.plate::text,'')`);
  return {
    plate: parts.length ? `COALESCE(${parts.join(',')})` : null,
    join,
    owner: ins.has('owner_key') ? 'owner_key' : (ins.has('user_id') ? 'user_id' : null),
    name:  ins.has('full_name') ? 'full_name' : (ins.has('name') ? 'name' : null),
  };
}

/* Chek kodi prefiksi. "AVD-" ISHLATILMAYDI: Avtodrom loyihasida mijozga
   beriladigan pickup_code aynan AVD-1234 ko'rinishida va ikkalasi
   aralashib ketardi — instruktor birovning chekini ishlatib yuborishi
   mumkin edi. "AVS" = avtoshkola. */
const CODE_PREFIX = 'AVS-';
const CODE_RE = /^AVS-\d{5}$/;

/** Chek raqami. OCHIQ cheklar orasida GLOBAL takrorlanmaydi — chunki
    Avtodrom tomoni chekni faqat kod bo'yicha qidiradi, operatorni
    bilmaydi. Ishlatilgan kod keyinchalik qayta berilishi mumkin. */
async function nextCode(user) {
  for (let i = 0; i < 80; i++) {
    const code = CODE_PREFIX + String(10000 + Math.floor(Math.random() * 90000));
    const r = await pool.query(
      `SELECT 1 FROM receipts WHERE code=$1 AND status='issued' LIMIT 1`, [code]);
    if (!r.rows[0]) return code;
  }
  throw new Error('Bo‘sh chek raqami topilmadi. Eski cheklarni yoping yoki administratorga ayting.');
}

/** Kodni bir ko'rinishga keltiradi: "12345" → "AVS-12345" */
function normCode(v) {
  const s = String(v || '').toUpperCase().replace(/\s+/g, '');
  if (/^\d{5}$/.test(s)) return CODE_PREFIX + s;
  return s;
}

/* =========================================================================
   KASSA — chek chiqarish
   ========================================================================= */
/* ---------------- Chek beriladigan avtoshkola (sozlama) ----------------
   Bazada bir nechta avtoshkola bor. Chek FAQAT bittasiga beriladi va uni
   operator o'zi belgilaydi. Shu sabab tanlov sozlamada saqlanadi. */
async function getConfig(user) {
  const r = await pool.query(`SELECT * FROM receipt_config WHERE user_id=$1`, [user]);
  const c = r.rows[0] || { school_id: null, default_minutes: 60 };
  return Object.assign({}, c, {
    paid_price: c.paid_price === undefined || c.paid_price === null ? PAID_PRICE : Number(c.paid_price),
    paid_share: c.paid_share === undefined || c.paid_share === null ? PAID_SHARE : Number(c.paid_share)
  });
}

async function readConfig(req, res, user) {
  const cfg = await getConfig(user);
  let school = null;
  if (cfg.school_id) {
    const s = await pool.query(`SELECT id, name FROM driving_schools WHERE id=$1 AND owner_key=$2`, [cfg.school_id, user]);
    school = s.rows[0] || null;
  }
  return send(res, 200, { school_id: cfg.school_id, school, default_minutes: Number(cfg.default_minutes || 60),
    paid_price: cfg.paid_price, paid_share: cfg.paid_share });
}

async function writeConfig(req, res, user) {
  const b = await readBody(req);
  /* Faqat pullik narx/ulush o'zgartirilyapti — avtoshkola tanloviga tegilmaydi */
  if (b.school_id === undefined && b.schoolId === undefined && (b.paid_price !== undefined || b.paid_share !== undefined)) {
    const cur = await getConfig(user);
    const price = b.paid_price !== undefined ? Math.round(num(b.paid_price)) : cur.paid_price;
    const share = b.paid_share !== undefined ? Math.round(num(b.paid_share)) : cur.paid_share;
    if (!(price > 0 && price <= 10000000)) return send(res, 400, { error: 'Narx noto‘g‘ri' });
    if (!(share >= 0 && share <= price)) return send(res, 400, { error: 'Instruktor ulushi narxdan oshmasin' });
    await pool.query(`
      INSERT INTO receipt_config(user_id, school_id, default_minutes, paid_price, paid_share, updated_at)
      VALUES($1,NULL,60,$2,$3,NOW())
      ON CONFLICT (user_id) DO UPDATE SET paid_price=EXCLUDED.paid_price, paid_share=EXCLUDED.paid_share, updated_at=NOW()`,
      [user, price, share]);
    return await readConfig(req, res, user);
  }
  const schoolId = text(b.school_id || b.schoolId) || null;
  const minutes = Math.min(600, Math.max(15, Math.round(num(b.default_minutes || b.defaultMinutes) || 60)));
  if (schoolId) {
    const s = await pool.query(`SELECT id FROM driving_schools WHERE id=$1 AND owner_key=$2`, [schoolId, user]);
    if (!s.rows[0]) return send(res, 404, { error: 'Avtoshkola topilmadi' });
  }
  await pool.query(`
    INSERT INTO receipt_config(user_id, school_id, default_minutes, updated_at)
    VALUES($1,$2,$3,NOW())
    ON CONFLICT (user_id) DO UPDATE SET school_id=EXCLUDED.school_id,
      default_minutes=EXCLUDED.default_minutes, updated_at=NOW()`,
    [user, schoolId, minutes]);
  return await readConfig(req, res, user);
}

/* ---------------- DAVOMAT (chek bilan birga) ----------------
   «Yangi avtomobil → Davomat yozish» (compat-routes.js, /api/attendance)
   bilan AYNAN bir xil qator yoziladi: status='completed',
   customer_type='school', darslar lessons_counted da, nechinchi kelishi
   visit_index da. Shuning uchun kunlik hisobot, Nazorat, shartnoma limiti
   va o'quvchi tarixi uni oddiy davomat kabi ko'radi.

   Darslar soni: 30 daqiqa va 1 soat = 1 dars, 1,5 va 2 soat = 2 dars
   (ilovadagi «1 soat = 1 dars» qoidasi, trigger ham shunday sanaydi).
   `c` — tranzaksiya klienti: chek yozilmasa davomat ham yozilmaydi. */
async function writeAttendance(c, user, st, minutes, pay) {
  const lessons = Math.max(1, Math.round(minutes / 60));
  const seconds = Math.max(60, Math.round(minutes * 60));

  const cols = await tableColumns('sessions');

  let cfg = { hourly_rate: 30000, minimum_payment: 0, calculation_mode: 'hour' };
  try {
    await c.query('SAVEPOINT sp_acfg');
    const r = await c.query(
      `SELECT hourly_rate, minimum_payment, calculation_mode FROM user_settings WHERE user_id::text=$1`, [String(user)]);
    await c.query('RELEASE SAVEPOINT sp_acfg');
    if (r.rows[0]) cfg = r.rows[0];
  } catch (e) {
    try { await c.query('ROLLBACK TO SAVEPOINT sp_acfg'); } catch {}
  }

  /* Shartnoma limiti: nechinchi kelishi va limitdan oshdimi */
  let quota = null;
  try {
    await ensureQuotaSchema();
    await c.query('SAVEPOINT sp_aquota');
    quota = await quotaForInsert(c, user, st.id, lessons);
    await c.query('RELEASE SAVEPOINT sp_aquota');
  } catch (e) {
    try { await c.query('ROLLBACK TO SAVEPOINT sp_aquota'); } catch {}
    quota = null;
    console.error('[receipt] limit hisobi:', e && e.message);
  }

  /* Darslar sonini qulflab olamiz — bir vaqtda ikki yozuv bo'lsa ham to'g'ri */
  let before = null;
  try {
    await c.query('SAVEPOINT sp_abefore');
    const b = await c.query(`SELECT COALESCE(attendance_count,0)::int n FROM students WHERE id=$1 FOR UPDATE`, [st.id]);
    await c.query('RELEASE SAVEPOINT sp_abefore');
    if (b.rows[0]) before = b.rows[0].n;
  } catch (e) {
    try { await c.query('ROLLBACK TO SAVEPOINT sp_abefore'); } catch {}
  }

  const now = Date.now();
  const cand = [
    ['user_id', user],
    ['vehicle_id', null],
    ['started_at', new Date(now).toISOString()],
    ['finished_at', new Date(now + seconds * 1000).toISOString()],
    ['duration_seconds', seconds],
    ['hourly_rate', cfg.hourly_rate],
    ['minimum_payment', cfg.minimum_payment],
    ['calculation_mode', cfg.calculation_mode],
    ['manual_price', true],
    /* Pullik o'quvchi: to'lov shu davomat qatoriga yoziladi — kunlik hisobot,
       postlar va Excel uni boshqa pul kabi ko'radi (money-sql.js) */
    ['amount', pay ? pay.amount : 0],
    ['cash_amount', pay ? pay.cash : 0],
    ['terminal_amount', pay ? pay.terminal : 0],
    ['click_amount', pay ? pay.click : 0],
    ['payment_method', pay ? pay.method : 'cash'],
    ['pay_post', pay ? pay.post : null],
    ['post', pay ? pay.post : null],
    ['status', 'completed'],
    ['school_id', st.school_id],
    ['group_id', st.group_id],
    ['student_id', st.id],
    ['driver_name', st.full_name],
    ['customer_type', 'school'],
    ['planned_minutes', minutes],
    ['target_duration', seconds],
    ['lessons_counted', lessons],
    ['visit_index', quota ? quota.visitIndex : null],
    /* Pullik dars bepul limitdan oshgan deb sanalmaydi — puli to'langan */
    ['over_lessons', pay ? 0 : (quota ? quota.overLessons : null)],
  ].filter(([k, v]) => cols.has(k) && !(['pay_post', 'post'].includes(k) && v === null));

  const r = await c.query(
    `INSERT INTO sessions(${cand.map(([k]) => k).join(', ')})
     VALUES(${cand.map((_, n) => '$' + (n + 1)).join(',')}) RETURNING id`,
    cand.map(([, v]) => v));
  const id = r.rows[0].id;

  /* KAFOLAT: darslar soni aniq oshsin. Odatda buni trigger qiladi;
     trigger bo'lmasa yetmagan qismini o'zimiz qo'shamiz (ikki marta
     sanalmaydi — natija tekshiriladi). */
  let total = null;
  if (before !== null) {
    try {
      await c.query('SAVEPOINT sp_aafter');
      const a = await c.query(`SELECT COALESCE(attendance_count,0)::int n FROM students WHERE id=$1`, [st.id]);
      let n2 = a.rows[0] ? a.rows[0].n : null;
      if (n2 !== null && n2 !== before + lessons) {
        const u = await c.query(`UPDATE students SET attendance_count=$1 WHERE id=$2 RETURNING attendance_count`,
          [before + lessons, st.id]);
        n2 = u.rows[0] ? Number(u.rows[0].attendance_count) : n2;
      }
      await c.query('RELEASE SAVEPOINT sp_aafter');
      total = n2;
    } catch (e) {
      try { await c.query('ROLLBACK TO SAVEPOINT sp_aafter'); } catch {}
    }
  }
  if (pay && quota) quota = Object.assign({}, quota, { overLessons: 0, warn: false });
  return { id, lessons, total, quota };
}

/* ---------------- Chek chiqarish ----------------
   Chek TEKIN: avtoshkola o'quvchisi pul to'lamaydi, shu sabab summa ham,
   to'lov turi ham so'ralmaydi va kunlik hisobotga pul yozilmaydi.
   Instruktor ham tanlanmaydi — chekni KIM skanerlasa o'sha instruktor
   biriktiriladi (o'quvchi chekni o'zi istagan instruktorga beradi). */
async function issueReceipt(req, res, user) {
  const b = await readBody(req);

  const cfg = await getConfig(user);
  if (!cfg.school_id) {
    return send(res, 400, { error: 'Avval chek beriladigan avtoshkolani belgilang' });
  }

  const studentId = text(b.student_id || b.studentId) || null;
  if (!studentId) return send(res, 400, { error: 'O‘quvchini tanlang' });

  let minutes = Math.min(600, Math.max(15, Math.round(
    num(b.planned_minutes || b.plannedMinutes) || Number(cfg.default_minutes || 60))));

  const sr = await pool.query(
    `SELECT st.id, st.full_name, st.school_id, st.group_id, COALESCE(st.paid_lesson, FALSE) AS paid_lesson
       FROM students st WHERE st.id=$1 AND st.owner_key=$2 AND st.active IS NOT FALSE`,
    [studentId, user]);
  const st = sr.rows[0];
  if (!st) return send(res, 404, { error: 'O‘quvchi topilmadi' });
  if (String(st.school_id || '') !== String(cfg.school_id)) {
    return send(res, 400, { error: 'Bu o‘quvchi chek beriladigan avtoshkolaga tegishli emas' });
  }
  /* Avtodromga kirish muddati tugagan bo'lsa — chek chiqmaydi */
  const access = await accessCheck(user, st.id);
  if (!access.ok) return send(res, 403, { error: access.error, access });

  /* PULLIK o'quvchi: faqat 1 soat, kuniga 1 marta, to'lov turi majburiy */
  let pay = null;
  if (st.paid_lesson) {
    minutes = 60;
    const method = text(b.payment_method || b.paymentMethod).toLowerCase();
    if (!PAY_METHODS[method]) return send(res, 400, { error: 'To‘lov turini tanlang: naqd, terminal yoki Klik', paid: true });
    const today = await pool.query(
      `SELECT code FROM receipts WHERE user_id=$1 AND student_id=$2 AND paid AND status<>'cancelled'
          AND issued_at >= ($3::date AT TIME ZONE 'Asia/Tashkent') LIMIT 1`, [user, studentId, tkDay()]);
    if (today.rows[0]) return send(res, 409, { error: `Bugun bu o‘quvchiga pullik chek chiqarilgan (${today.rows[0].code}). Kuniga 1 soat.`, paid: true });
    const amount = Number(cfg.paid_price) || PAID_PRICE;
    pay = {
      amount, method,
      cash: method === 'cash' ? amount : 0,
      terminal: method === 'terminal' ? amount : 0,
      click: method === 'click' ? amount : 0,
      share: Math.min(amount, Math.max(0, Number(cfg.paid_share))),
      post: postOf(req) || 1
    };
  }

  /* Ochiq chek ikkilanmasin: bitta o'quvchida bir vaqtda bitta chek */
  const dup = await pool.query(
    `SELECT code FROM receipts WHERE user_id=$1 AND student_id=$2 AND status='issued' LIMIT 1`,
    [user, studentId]);
  if (dup.rows[0]) {
    return send(res, 409, { error: `Bu o‘quvchida ishlatilmagan chek bor: ${dup.rows[0].code}` });
  }

  const code = await nextCode(user);

  /* Chek va davomat BITTA tranzaksiyada: biri yozilmasa ikkinchisi ham
     yozilmaydi — «chek bor, davomat yo'q» yoki aksincha bo'lmaydi. */
  let receipt, att;
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    att = await writeAttendance(c, user, st, minutes, pay);
    const r = await c.query(`
      INSERT INTO receipts(user_id, code, customer_type, school_id, group_id, student_id,
                           customer_name, planned_minutes, amount, payment_method,
                           cash_amount, terminal_amount, note, attendance_id,
                           paid, click_amount, instructor_share, post)
      VALUES($1,$2,'school',$3,$4,$5,$6,$7,$10,$11,$12,$13,$8,$9,$14,$15,$16,$17)
      RETURNING *`,
      [user, code, st.school_id, st.group_id, st.id, st.full_name, minutes, text(b.note) || null, att.id,
       pay ? pay.amount : 0, pay ? pay.method : 'none', pay ? pay.cash : 0, pay ? pay.terminal : 0,
       !!pay, pay ? pay.click : 0, pay ? pay.share : 0, pay ? pay.post : null]);
    await c.query('COMMIT');
    receipt = r.rows[0];
  } catch (e) {
    try { await c.query('ROLLBACK'); } catch {}
    if (e && e.code === '23505') {
      return send(res, 409, { error: 'Bu o‘quvchida ishlatilmagan chek bor. Ro‘yxatni yangilang.' });
    }
    throw e;
  } finally { c.release(); }

  const sc = await pool.query(`SELECT name FROM driving_schools WHERE id=$1`, [st.school_id]);
  const gr = st.group_id ? await pool.query(`SELECT name FROM school_groups WHERE id=$1`, [st.group_id]) : null;
  const q = att.quota;
  return send(res, 201, {
    receipt: {
      ...receipt,
      student_name: st.full_name,
      school_name: sc.rows[0]?.name || null,
      group_name: gr?.rows[0]?.name || null,
      /* Davomat: nechinchi kelishi va jami darslar */
      lessons: att.lessons,
      visit_index: q ? q.visitIndex : null,
      total_lessons: att.total,
      free_limit: q ? q.limit : null,
      left_after: q ? q.leftAfter : null,
      over_lessons: q ? q.overLessons : 0,
      amount: pay ? pay.amount : 0,
      method_text: pay ? PAY_METHODS[pay.method] : null,
    },
    attendance: { id: att.id, lessons: att.lessons, total: att.total, quota: q }
  });
}

/* Kassa ro'yxati / navbat */
async function listReceipts(req, res, user, search) {
  const date = text(search.get('date'));
  const status = text(search.get('status'));
  const params = [user];
  let where = `r.user_id=$1`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    params.push(date);
    where += ` AND r.issued_at >= ($${params.length}::date AT TIME ZONE 'Asia/Tashkent')
               AND r.issued_at <  (($${params.length}::date + INTERVAL '1 day') AT TIME ZONE 'Asia/Tashkent')`;
  }
  if (status) { params.push(status); where += ` AND r.status=$${params.length}`; }

  /* Davomat qatori to_jsonb orqali o'qiladi: visit_index kabi ustunlar
     eski bazada bo'lmasa ham so'rov yiqilmaydi. */
  const r = await pool.query(`
    SELECT r.*, r.scanned_by_name AS instructor_name, st.full_name AS student_name,
           ds.name AS school_name, g.name AS group_name,
           NULLIF(to_jsonb(a)->>'visit_index','')::int     AS visit_index,
           NULLIF(to_jsonb(a)->>'lessons_counted','')::int AS lessons,
           NULLIF(to_jsonb(a)->>'over_lessons','')::int    AS over_lessons,
           a.status AS attendance_status
      FROM receipts r
      LEFT JOIN students st       ON st.id = r.student_id
      LEFT JOIN driving_schools ds ON ds.id = r.school_id
      LEFT JOIN school_groups g   ON g.id  = r.group_id
      LEFT JOIN sessions a        ON a.id  = r.attendance_id
     WHERE ${where}
     ORDER BY r.issued_at DESC
     LIMIT 300`, params);

  const rows = r.rows.map(x => ({ ...x, amount: Number(x.amount || 0), instructor_share: Number(x.instructor_share || 0),
    method_text: x.paid ? (PAY_METHODS[x.payment_method] || '') : null }));
  /* Avtoshkola cheklari tekin — SONI muhim; pulliklari alohida summa bilan */
  const paidRows = rows.filter(x => x.paid && x.status !== 'cancelled');
  return send(res, 200, {
    receipts: rows,
    summary: {
      total: rows.length,
      open: rows.filter(x => x.status === 'issued').length,
      scanned: rows.filter(x => x.status === 'scanned').length,
      cancelled: rows.filter(x => x.status === 'cancelled').length,
      paid: paidRows.length,
      paid_sum: paidRows.reduce((a, x) => a + x.amount, 0),
    }
  });
}

/* ---------------- PULLIK O'QUVCHILARNI BELGILASH ----------------
   POST /api/receipts/paid-students {ids:[...], paid:true|false} */
async function setPaidStudents(req, res, user) {
  const b = await readBody(req);
  const ids = (Array.isArray(b.ids) ? b.ids : []).map(text).filter(x => /^[0-9a-f-]{36}$/i.test(x)).slice(0, 500);
  if (!ids.length) return send(res, 400, { error: 'O‘quvchilar tanlanmagan' });
  const on = b.paid !== false;
  const r = await pool.query(
    `UPDATE students SET paid_lesson=$3 WHERE owner_key=$1 AND id = ANY($2::uuid[]) AND COALESCE(paid_lesson,FALSE) <> $3
      RETURNING id, full_name`, [user, ids, on]);
  if (r.rowCount) {
    try {
      await logChange(null, user, { entity: 'student', action: on ? 'paid_on' : 'paid_off', entityId: null,
        entityName: r.rowCount + ' ta o‘quvchi',
        reason: (on ? 'Pullik qilindi: ' : 'Pullik belgisi olindi: ') + r.rows.slice(0, 20).map(x => x.full_name).join(', ') });
    } catch (e) { /* jurnal yozilmasa ham belgilash bajarildi */ }
  }
  return send(res, 200, { ok: true, changed: r.rowCount, paid: on });
}

/* ---------------- INSTRUKTORLARGA: PULLIK O'QUVCHILAR ----------------
   GET /api/receipts/paid-report?from=YYYY-MM-DD&to=YYYY-MM-DD
   Chekni URGAN instruktorga har bir chek uchun ulush (chek chiqarilgan
   paytdagi summa, odatda 30 000). Urilmagan cheklar alohida. */
async function paidReport(req, res, user, search) {
  let from = text(search.get('from')), to = text(search.get('to'));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) from = tkDay();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(to)) to = from;
  if (to < from) { const t = from; from = to; to = t; }
  const r = await pool.query(`
    SELECT r.id, r.code, r.status, r.issued_at, r.scanned_at, r.amount, r.instructor_share, r.payment_method,
           COALESCE(NULLIF(TRIM(r.scanned_by_name), ''), '') AS instructor,
           COALESCE(st.full_name, r.customer_name) AS student_name, g.name AS group_name, ds.name AS school_name
      FROM receipts r
      LEFT JOIN students st ON st.id = r.student_id
      LEFT JOIN school_groups g ON g.id = r.group_id
      LEFT JOIN driving_schools ds ON ds.id = r.school_id
     WHERE r.user_id = $1 AND r.paid AND r.status <> 'cancelled'
       AND r.issued_at >= ($2::date AT TIME ZONE 'Asia/Tashkent')
       AND r.issued_at <  (($3::date + 1) AT TIME ZONE 'Asia/Tashkent')
     ORDER BY r.issued_at DESC`, [user, from, to]);
  const rows = r.rows.map(x => ({ ...x, amount: Number(x.amount || 0), instructor_share: Number(x.instructor_share || 0),
    method_text: PAY_METHODS[x.payment_method] || '' }));
  const by = new Map();
  for (const x of rows.filter(x => x.status === 'scanned' && x.instructor)) {
    const k = x.instructor.toLowerCase();
    const a = by.get(k) || { instructor: x.instructor, receipts: 0, amount: 0, share: 0 };
    a.receipts++; a.amount += x.amount; a.share += x.instructor_share;
    by.set(k, a);
  }
  const instructors = Array.from(by.values()).sort((a, b) => b.share - a.share || a.instructor.localeCompare(b.instructor));
  const open = rows.filter(x => x.status !== 'scanned' || !x.instructor);
  return send(res, 200, {
    from, to, instructors, rows,
    summary: {
      receipts: rows.length,
      amount: rows.reduce((a, x) => a + x.amount, 0),
      scanned: rows.length - open.length,
      share: instructors.reduce((a, x) => a + x.share, 0),
      not_scanned: open.length
    }
  });
}

/** Chekni bekor qiladi. Chek bilan yozilgan davomat ham bekor bo'ladi:
    qator o'chirilmaydi (status='cancelled'), o'quvchining darslar soni
    shuncha kamayadi — «Davomatni bekor qilish» bilan bir xil. */
async function cancelReceipt(req, res, user, id) {
  const c = await pool.connect();
  let rec, att = null, total = null;
  try {
    await c.query('BEGIN');
    const r = await c.query(
      `UPDATE receipts SET status='cancelled', cancelled_at=NOW()
        WHERE id=$1 AND user_id=$2 AND status='issued' RETURNING *`, [id, user]);
    rec = r.rows[0];
    if (!rec) { await c.query('ROLLBACK'); return send(res, 409, { error: 'Chek topilmadi yoki allaqachon ishlatilgan' }); }
    if (rec.attendance_id) {
      const sr = await c.query(
        `SELECT id, student_id, status, to_jsonb(s)->>'lessons_counted' AS lessons
           FROM sessions s WHERE id=$1 AND user_id::text=$2 FOR UPDATE`, [rec.attendance_id, String(user)]);
      att = sr.rows[0] || null;
      if (att && att.status !== 'cancelled') {
        await c.query(`UPDATE sessions SET status='cancelled' WHERE id=$1`, [att.id]);
        if (att.student_id) {
          const n = Math.max(1, Number(att.lessons) || 1);
          const u = await c.query(
            `UPDATE students SET attendance_count = GREATEST(0, COALESCE(attendance_count,0) - $1)
              WHERE id=$2 RETURNING attendance_count`, [n, att.student_id]);
          total = u.rows[0] ? Number(u.rows[0].attendance_count) : null;
        }
      }
    }
    await c.query('COMMIT');
  } catch (e) {
    try { await c.query('ROLLBACK'); } catch {}
    throw e;
  } finally { c.release(); }

  if (att && att.student_id) {
    await logChange(null, user, {
      entity: 'student', entityId: att.student_id, entityName: rec.customer_name || '',
      action: 'attendance_cancel', field: 'lessons',
      oldValue: (Number(att.lessons) || 1) + ' dars (QR chek ' + rec.code + ')',
      newValue: 'bekor qilindi' + (total === null ? '' : ' · jami ' + total),
      reason: 'QR chek bekor qilindi', actor: user });
  }
  return send(res, 200, { receipt: rec, total });
}

/* =========================================================================
   AVTODROM SERVERI UCHUN (mashina-mashina)

   Skaner Avtodrom instruktor panelida. U bizga maxfiy kalit bilan
   murojaat qiladi — foydalanuvchi JWT si yo'q. Kalit: RECEIPT_SHARED_KEY.
   ========================================================================= */

const SHARED_KEY = String(process.env.RECEIPT_SHARED_KEY || '');

/** Maxfiy kalitni vaqt-xavfsiz solishtiradi. */
function checkKey(req) {
  if (!SHARED_KEY) return false;
  const given = String(req.headers?.['x-receipt-key'] || '');
  if (given.length !== SHARED_KEY.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(SHARED_KEY)); }
  catch { return false; }
}

/** Chekni ishlatmasdan tekshiradi (skaner darhol ko'rsatishi uchun). */
async function verifyReceipt(req, res, search) {
  const code = normCode(search.get('code'));
  if (!CODE_RE.test(code)) return send(res, 400, { ok: false, error: 'Kod formati: AVS-12345' });

  /* Ochiq chek kodi global yagona — avval o'shani qidiramiz. Topilmasa
     oxirgi holatni ko'rsatamiz ("allaqachon ishlatilgan" deyish uchun). */
  const sql = `
    SELECT r.*, st.full_name AS student_name, ds.name AS school_name, g.name AS group_name
      FROM receipts r
      LEFT JOIN students st        ON st.id = r.student_id
      LEFT JOIN driving_schools ds ON ds.id = r.school_id
      LEFT JOIN school_groups g    ON g.id  = r.group_id
     WHERE r.code=$1`;
  let r = await pool.query(`${sql} AND r.status='issued' LIMIT 1`, [code]);
  if (!r.rows[0]) r = await pool.query(`${sql} ORDER BY r.issued_at DESC LIMIT 1`, [code]);
  const rec = r.rows[0];
  if (!rec) return send(res, 404, { ok: false, error: `${code} — bunday chek topilmadi` });

  return send(res, 200, {
    ok: true,
    receipt: {
      id: rec.id,
      code: rec.code,
      status: rec.status,
      student_name: rec.student_name || rec.customer_name || null,
      student_phone: rec.customer_phone || null,
      school_name: rec.school_name || null,
      group_name: rec.group_name || null,
      planned_minutes: Number(rec.planned_minutes || 60),
      issued_at: rec.issued_at,
      scanned_at: rec.scanned_at,
      scanned_by_name: rec.scanned_by_name || null,
      free: true,
      /* Pullik avtoshkola o'quvchisi: kassada to'lagan (instruktorga ulush hisobotda) */
      paid: !!rec.paid,
    }
  });
}

/** Chekni ISHLATADI: 'scanned' qiladi va shu bazada ham sessiya ochadi.
    Bir chek faqat bir marta ishlatiladi — tranzaksiya + FOR UPDATE. */
async function redeemReceipt(req, res) {
  const b = await readBody(req);
  const code = normCode(b.code);
  if (!CODE_RE.test(code)) return send(res, 400, { ok: false, error: 'Kod formati: AVS-12345' });

  const insName  = text(b.instructor_name);
  const insRef   = text(b.instructor_ref || b.external_instructor_id);
  const rawPlate = text(b.vehicle_plate);
  const extBooking = text(b.external_booking_id) || null;

  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    /* Ochiq chek kodi global yagona, shuning uchun aynan o'shani
       bloklaymiz — boshqa operatorning cheki bilan adashmaydi. */
    let rr = await c.query(
      `SELECT * FROM receipts WHERE code=$1 AND status='issued' LIMIT 1 FOR UPDATE`, [code]);
    let rec = rr.rows[0];
    if (!rec) {
      /* Ochiq chek yo'q — nima bo'lganini aniq aytamiz */
      const last = (await c.query(
        `SELECT status, scanned_by_name FROM receipts WHERE code=$1 ORDER BY issued_at DESC LIMIT 1`, [code])).rows[0];
      await c.query('ROLLBACK');
      if (!last) return send(res, 404, { ok: false, error: `${code} — bunday chek topilmadi` });
      if (last.status === 'cancelled') return send(res, 409, { ok: false, error: 'Bu chek bekor qilingan' });
      return send(res, 409, { ok: false, error: 'Bu chek allaqachon ishlatilgan'
        + (last.scanned_by_name ? ` (${last.scanned_by_name})` : '') });
    }

    /* O'quvchi ma'lumoti */
    const sn = await c.query(`
      SELECT st.full_name, ds.name AS school_name, g.name AS group_name
        FROM students st
        LEFT JOIN driving_schools ds ON ds.id = st.school_id
        LEFT JOIN school_groups g    ON g.id  = st.group_id
       WHERE st.id=$1`, [rec.student_id]);
    const stu = sn.rows[0] || {};
    const personName = text(rec.customer_name) || stu.full_name || null;

    /* Shu bazada ham sessiya ochamiz — dars avtodrom12 hisobotida ham
       ko'rinsin. Avtomobil raqami bo'lmasa sessiya ochilmaydi, ammo chek
       baribir ishlatilgan bo'ladi (Avtodrom tomonda dars boshlanadi). */
    let sessionId = null, note = null;

    /* Avtomobil raqami: Avtodrom yuborgani -> chekdagisi -> shu yerdagi
       instruktorlar ro'yxatidan ism bo'yicha topilgani.
       Uchinchisi kerak, chunki Avtodrom tomonda instruktor profiliga
       avtomobil raqami kiritilmagan bo'lishi mumkin — o'shanda sessiya
       umuman ochilmasdi va dars avtodrom12 hisobotiga tushmasdi. */
    let plateSrc = rawPlate || rec.vehicle_plate;
    if (!splitPlate(plateSrc) && insName) {
      /* SAVEPOINT shart: bu QIDIRUV, asosiy amal emas. Postgres'da
         tranzaksiya ichidagi har qanday xato butun tranzaksiyani
         yiqitadi — jadval topilmasa ham chek ishlatilmay qolardi.
         Savepoint bilan qidiruv yiqilsa ham chek ishlatilaveradi. */
      try {
        const sh = await instructorsShape();
        if (sh && sh.plate && sh.owner && sh.name) {
          await c.query('SAVEPOINT sp_plate');
          const byName = await c.query(
            `SELECT ${sh.plate} AS plate
               FROM instructors i${sh.join}
              WHERE i.${sh.owner}::text = $1
                AND LOWER(TRIM(i.${sh.name})) = LOWER(TRIM($2))
                AND COALESCE(${sh.plate},'') <> ''
              LIMIT 1`, [String(rec.user_id), insName]);
          await c.query('RELEASE SAVEPOINT sp_plate');
          if (byName.rows[0]) plateSrc = byName.rows[0].plate;
        }
      } catch (err) {
        try { await c.query('ROLLBACK TO SAVEPOINT sp_plate'); } catch {}
        console.error('[receipt] instruktor raqamini qidirish:', err && err.message);
      }
    }
    const p = splitPlate(plateSrc);
    if (rec.attendance_id) {
      /* Davomat chek chiqarilganda yozilgan — ikkinchi sessiya OCHILMAYDI,
         aks holda o'quvchining darsi ikki marta sanalardi. Faqat qaysi
         instruktor uchirgani davomat qatoriga yozib qo'yiladi (Nazorat
         instruktor kesimida ko'rishi uchun). */
      if (insName) {
        try {
          await c.query('SAVEPOINT sp_attins');
          await c.query(
            `UPDATE sessions SET instructor_name = $1
              WHERE id = $2 AND COALESCE(instructor_name,'') = ''`, [insName, rec.attendance_id]);
          await c.query('RELEASE SAVEPOINT sp_attins');
        } catch (err) {
          try { await c.query('ROLLBACK TO SAVEPOINT sp_attins'); } catch {}
          console.error('[receipt] davomatga instruktor yozilmadi:', err && err.message);
        }
      }
    } else if (p) {
      /* ====================================================================
         SESSIYA OCHISH — SAVEPOINT ICHIDA.

         Bu blok QO'SHIMCHA ish: dars Avtodrom tomonda boshlanadi, bu yerda
         faqat avtodrom12 hisobotiga tushishi uchun sessiya ochiladi.
         Shuning uchun u yiqilsa CHEK BARIBIR ISHLATILISHI kerak.

         Ilgari savepoint yo'q edi: bu yerdagi istalgan xato (yo'q ustun,
         cheklov, boshqacha sxema) butun tranzaksiyani yiqitar va
         «Chek ishlatilmadi (server xatosi)» chiqardi.
         ==================================================================== */
      try {
      await c.query('SAVEPOINT sp_session');
      /* AVTOMOBILNI TOPISH — user_id bo'yicha CHEGARALAMASDAN.

         `vehicles.plate` butun bazada yagona (vehicles_plate_key).
         Ilgari qidiruvda `AND user_id=...` shart bor edi: raqam
         boshqa egalik bilan yoki umuman egasiz yozilgan bo'lsa
         topilmasdi, keyingi INSERT esa o'sha yagonalik cheklovga
         urilib «duplicate key value violates unique constraint
         "vehicles_plate_key"» berardi va sessiya ochilmasdi.

         Raqam yozilishi ham farq qilishi mumkin ("01 111 QQQ" /
         "01111QQQ"), shuning uchun normallashtirilgan solishtirish
         ham bor. */
      const vcol = await tableColumns('vehicles');
      const vsel = `SELECT id${vcol.has('user_id') ? ', user_id' : ''} FROM vehicles`;
      let vr = await c.query(
        `${vsel}
          WHERE plate = $1
             OR REGEXP_REPLACE(UPPER(COALESCE(plate,'')), '[^A-Z0-9]', '', 'g') = $2
          ORDER BY (plate = $1) DESC
          LIMIT 1`, [p.plate, normalizePlate(p.plate)]);

      if (!vr.rows[0]) {
        const vc = [
          ['user_id', rec.user_id],
          ['region_code', p.region],
          ['first_letter', p.firstLetter],
          ['number', p.number],
          ['last_letters', p.lastLetters],
          ['plate', p.plate],
        ].filter(([k]) => vcol.has(k));
        try {
          await c.query('SAVEPOINT sp_veh');
          vr = await c.query(
            `INSERT INTO vehicles(${vc.map(([k]) => k).join(', ')})
             VALUES(${vc.map((_, i) => '$' + (i + 1)).join(',')}) RETURNING id`,
            vc.map(([, v]) => v));
          await c.query('RELEASE SAVEPOINT sp_veh');
        } catch (err) {
          /* Poyga: shu oraliqda boshqa so'rov yozib ulgurgan bo'lishi
             mumkin. Qayta qidiramiz; topilmasa — haqiqiy xato. */
          try { await c.query('ROLLBACK TO SAVEPOINT sp_veh'); } catch {}
          vr = await c.query(`${vsel} WHERE plate=$1 LIMIT 1`, [p.plate]);
          if (!vr.rows[0]) throw err;
        }
      } else if (vcol.has('user_id') && !vr.rows[0].user_id) {
        /* Egasiz yozuv — operatorga biriktiramiz, aks holda avtomobil
           asosiy ilovada ko'rinmaydi. Boshqa operatorniki bo'lsa
           tegmaymiz. */
        try {
          await c.query('SAVEPOINT sp_vown');
          await c.query(
            `UPDATE vehicles SET user_id=$1
              WHERE id=$2 AND (user_id IS NULL OR user_id::text='')`,
            [rec.user_id, vr.rows[0].id]);
          await c.query('RELEASE SAVEPOINT sp_vown');
        } catch (err) {
          try { await c.query('ROLLBACK TO SAVEPOINT sp_vown'); } catch {}
          console.error('[receipt] avtomobil egasini yozish:', err && err.message);
        }
      }
      const vehicleId = vr.rows[0].id;
      const busy = await c.query(
        `SELECT id FROM sessions WHERE vehicle_id=$1 AND status IN ('active','paused','frozen') LIMIT 1`, [vehicleId]);
      if (busy.rows[0]) {
        note = 'Bu avtomobilda avtodrom12 da tugallanmagan dars bor — bu yerda sessiya ochilmadi.';
      } else {
        /* avtodrom12 dagi o'z instruktorini raqam bo'yicha topamiz.
           Bu ham QO'SHIMCHA ish — topilmasa sessiya instruktorsiz
           ochilaveradi, shuning uchun o'z savepoint'ida. */
        let mineId = null;
        try {
          const sh = await instructorsShape();
          if (sh && sh.plate && sh.owner) {
            await c.query('SAVEPOINT sp_ins');
            const mine = await c.query(
              `SELECT i.id FROM instructors i${sh.join}
                WHERE i.${sh.owner}::text = $1
                  AND REGEXP_REPLACE(UPPER(COALESCE(${sh.plate},'')), '[^A-Z0-9]', '', 'g') = $2
                LIMIT 1`, [String(rec.user_id), normalizePlate(p.plate)]);
            await c.query('RELEASE SAVEPOINT sp_ins');
            mineId = mine.rows[0] ? mine.rows[0].id : null;
          }
        } catch (err) {
          try { await c.query('ROLLBACK TO SAVEPOINT sp_ins'); } catch {}
          console.error('[receipt] instruktorni raqam bo‘yicha topish:', err && err.message);
        }

        /* Tarif. user_settings bo'lmasa — odatdagi qiymatlar. */
        let st = { hourly_rate: 30000, minimum_payment: 0, calculation_mode: 'hour' };
        try {
          await c.query('SAVEPOINT sp_cfg');
          const sr = await c.query(
            `SELECT hourly_rate, minimum_payment, calculation_mode FROM user_settings WHERE user_id::text=$1`,
            [rec.user_id]);
          await c.query('RELEASE SAVEPOINT sp_cfg');
          if (sr.rows[0]) st = sr.rows[0];
        } catch (err) {
          try { await c.query('ROLLBACK TO SAVEPOINT sp_cfg'); } catch {}
          console.error('[receipt] tarif o‘qilmadi:', err && err.message);
        }

        /* INSERT ni ham sxemaga qarab yig'amiz: sessions jadvalida
           yo'q ustunni yozsak, yana o'sha «column does not exist». */
        const scol = await tableColumns('sessions');
        const mins = Math.max(0, Math.round(Number(rec.planned_minutes || 60)));
        const cand = [
          ['user_id', rec.user_id],
          ['vehicle_id', vehicleId],
          ['hourly_rate', st.hourly_rate],
          ['minimum_payment', st.minimum_payment],
          ['calculation_mode', st.calculation_mode],
          ['school_id', rec.school_id],
          ['group_id', rec.group_id],
          ['student_id', rec.student_id],
          ['instructor_id', mineId],
          ['planned_minutes', mins],
          ['manual_price', true],
          ['receipt_id', rec.id],
          ['customer_type', 'school'],
          ['driver_name', personName],
          ['target_duration', mins * 60],
          ['amount', 0],
          ['cash_amount', 0],
          ['terminal_amount', 0],
          ['payment_method', 'cash'],
          ['duration_seconds', 0],
        ].filter(([k]) => scol.has(k));

        if (!scol.has('user_id') || !scol.has('vehicle_id')) {
          note = 'avtodrom12 da sessiya ochilmadi: sessions jadvali kutilganidan farq qiladi.';
        } else {
          const cols = cand.map(([k]) => k).join(', ');
          const hold = cand.map((_, i) => '$' + (i + 1)).join(',');
          const ins = await c.query(
            `INSERT INTO sessions(${cols}) VALUES(${hold}) RETURNING id`,
            cand.map(([, v]) => v));
          sessionId = ins.rows[0].id;
        }
      }
      await c.query('RELEASE SAVEPOINT sp_session');
      } catch (err) {
        /* Sessiya ochilmadi — chek baribir ishlatiladi. Sababni
           instruktorga ham, jurnalga ham yozamiz. */
        try { await c.query('ROLLBACK TO SAVEPOINT sp_session'); } catch {}
        sessionId = null;
        note = 'avtodrom12 da sessiya ochilmadi: '
             + String((err && err.message) || 'nomalum xato').slice(0, 200);
        console.error('[receipt] sessiya ochish:', err);
      }
    } else {
      note = 'Avtomobil raqami topilmadi — avtodrom12 da sessiya ochilmadi. '
           + 'Instruktorga avtomobil raqamini biriktiring (Avtodrom yoki avtodrom12 → Instruktorlar).';
    }

    await c.query(`
      UPDATE receipts SET status='scanned', scanned_at=NOW(), session_id=$1,
             scanned_by_name=$2, scanned_by_ref=$3, external_booking_id=$4,
             vehicle_plate=COALESCE($5, vehicle_plate),
             note=COALESCE($6, note)
       WHERE id=$7`,
      [sessionId, insName || null, insRef || null, extBooking, p ? p.plate : null, note, rec.id]);

    await c.query('COMMIT');
    return send(res, 200, {
      ok: true,
      receipt: {
        id: rec.id,
        code: rec.code,
        student_name: personName,
        student_phone: rec.customer_phone || null,
        school_name: stu.school_name || null,
        group_name: stu.group_name || null,
        planned_minutes: Number(rec.planned_minutes || 60),
        free: true,
      },
      session_id: sessionId,
      note,
    });
  } catch (e) {
    try { await c.query('ROLLBACK'); } catch {}
    console.error('REDEEM:', e);
    /* Sababni ham qaytaramiz — bo'lmasa administrator nimani
       tuzatishni bilmaydi va xato qayta-qayta takrorlanadi. */
    const why = String((e && e.message) || '').slice(0, 200);
    return send(res, 500, {
      ok: false,
      error: 'Chek ishlatilmadi (server xatosi)' + (why ? ': ' + why : ''),
      detail: why,
    });
  } finally { c.release(); }
}

/** Avtodrom darsni yakunladi — shu yerdagi sessiyani ham yopamiz.
    Dars tekin: summa 0, kunlik hisobotga pul qo'shilmaydi. */
async function completeReceipt(req, res) {
  const b = await readBody(req);
  const code = normCode(b.code);
  if (!CODE_RE.test(code) && !text(b.receipt_id)) return send(res, 400, { ok: false, error: 'Kod formati: AVS-12345' });

  /* receipt_id — redeem javobidan keladi va aynan o'sha chekni topadi.
     Kod bo'yicha qidirish faqat zaxira yo'l. */
  const rid = text(b.receipt_id);
  const r = rid
    ? await pool.query(`SELECT * FROM receipts WHERE id=$1`, [rid])
    : await pool.query(
        `SELECT * FROM receipts WHERE code=$1 AND status='scanned' ORDER BY scanned_at DESC LIMIT 1`, [code]);
  const rec = r.rows[0];
  if (!rec) return send(res, 404, { ok: false, error: 'Chek topilmadi' });

  /* Dars tugadi — katta ekrandagi teskari sanoqdan olib tashlanadi.
     Davomat chek chiqarilganda yozilgan bo'lsa (attendance_id), bu yerda
     boshqa ish yo'q: dars ikki marta sanalmaydi. */
  try {
    await pool.query(`UPDATE receipts SET completed_at = COALESCE(completed_at, NOW()) WHERE id=$1`, [rec.id]);
  } catch (e) { console.error('[receipt] completed_at:', e && e.message); }

  if (!rec.session_id) return send(res, 200, { ok: true, note: 'Bu chek bo‘yicha avtodrom12 da sessiya yo‘q' });

  const sr = await pool.query(`SELECT * FROM sessions WHERE id=$1`, [rec.session_id]);
  const s = sr.rows[0];
  if (!s) return send(res, 200, { ok: true, note: 'Sessiya topilmadi' });
  if (s.status === 'completed') return send(res, 200, { ok: true, note: 'Allaqachon yakunlangan' });

  const end = new Date();
  /* Vaqt: muzlatish hisobga olingan holda, asosiy ilovadagi
     elapsedSeconds() bilan bir xil mantiq. */
  const base = Number(s.duration_seconds || 0);
  const since = s.resumed_at ? new Date(s.resumed_at) : new Date(s.started_at);
  const live = s.status === 'frozen' ? 0 : Math.max(0, Math.round((end - since) / 1000));
  const given = Number(b.duration_seconds);
  const seconds = (b.duration_seconds !== undefined && b.duration_seconds !== null && Number.isFinite(given) && given > 0)
    ? Math.round(given)
    : Math.max(0, base + live);
  const lessons = s.student_id ? Math.max(1, Math.round(seconds / 3600)) : 0;

  /* Bu yerda ham ustunlar sxemaga qarab tanlanadi: `cash_amount`,
     `lessons_counted` kabi ustunlar eski bazalarda yo'q va ularsiz
     UPDATE butunlay yiqilardi — dars «Jarayonda» da osilib qolardi. */
  const scol = await tableColumns('sessions');
  const set = [
    ['finished_at', end],
    ['duration_seconds', seconds],
    ['amount', 0],
    ['cash_amount', 0],
    ['terminal_amount', 0],
    ['lessons_counted', lessons],
  ].filter(([k]) => scol.has(k));

  if (scol.has('status')) {
    const cols = set.map(([k], i) => `${k}=$${i + 1}`).join(', ');
    await pool.query(
      `UPDATE sessions SET ${cols}${cols ? ', ' : ''}status='completed' WHERE id=$${set.length + 1}`,
      [...set.map(([, v]) => v), s.id]);
  }

  return send(res, 200, { ok: true, minutes: Math.round(seconds / 60), lessons });
}

/** Chekni QAYTARADI. Avtodrom chekni ishlatib bo'lib, o'z tomonida
    darsni ocholmasa (instruktor vaqti band va h.k.) shu chaqiriladi:
    chek yana 'issued' bo'ladi va o'quvchi darsini yo'qotmaydi. */
async function releaseReceipt(req, res) {
  const b = await readBody(req);
  const rid = text(b.receipt_id);
  const code = normCode(b.code);
  if (!rid && !CODE_RE.test(code)) return send(res, 400, { ok: false, error: 'receipt_id yoki kod kerak' });

  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const rr = rid
      ? await c.query(`SELECT * FROM receipts WHERE id=$1 FOR UPDATE`, [rid])
      : await c.query(`SELECT * FROM receipts WHERE code=$1 AND status='scanned' ORDER BY scanned_at DESC LIMIT 1 FOR UPDATE`, [code]);
    const rec = rr.rows[0];
    if (!rec) { await c.query('ROLLBACK'); return send(res, 404, { ok: false, error: 'Chek topilmadi' }); }
    if (rec.status !== 'scanned') { await c.query('ROLLBACK'); return send(res, 200, { ok: true, note: 'Chek allaqachon ochiq yoki bekor' }); }

    /* Shu chek bo'yicha ochilgan sessiyani ham yopamiz — bo'sh dars
       "Jarayonda" ro'yxatida osilib qolmasin. */
    if (rec.session_id) {
      await c.query(
        `DELETE FROM sessions WHERE id=$1 AND receipt_id=$2 AND status IN ('active','paused','frozen')`,
        [rec.session_id, rec.id]);
    }
    /* Ochiq kod global yagona: shu kod boshqa ochiq chekda bo'lsa yangi
       raqam beramiz, aks holda eskisi qaytadi. */
    const taken = (await c.query(
      `SELECT 1 FROM receipts WHERE code=$1 AND status='issued' AND id<>$2 LIMIT 1`, [rec.code, rec.id])).rows[0];
    const newCode = taken ? await nextCode(rec.user_id) : rec.code;
    await c.query(`
      UPDATE receipts SET status='issued', code=$1, scanned_at=NULL, session_id=NULL, completed_at=NULL,
             scanned_by_name=NULL, scanned_by_ref=NULL, external_booking_id=NULL,
             note=COALESCE($2, note)
       WHERE id=$3`, [newCode, text(b.reason) || null, rec.id]);
    await c.query('COMMIT');
    return send(res, 200, { ok: true, code: newCode, changed: newCode !== rec.code });
  } catch (e) {
    try { await c.query('ROLLBACK'); } catch {}
    console.error('RELEASE:', e);
    return send(res, 500, { ok: false, error: 'Chek qaytarilmadi' });
  } finally { c.release(); }
}

/* =========================================================================
   KATTA EKRAN — hozir ketayotgan darslar (teskari sanoq)

   Instruktor Avtodrom'da chekni skanerlagan payt (scanned_at) — dars
   boshlanishi. Tugashi = scanned_at + planned_minutes. Instruktor «Ketdi»
   bosganda Avtodrom /complete chaqiradi → completed_at yoziladi va dars
   ekrandan tushadi. Chek qaytarilsa (release) ham tushadi.

   «Ketdi» bosilmay qolgan dars ekranda abadiy turmasin: vaqti 90 daqiqadan
   ko'p oshgani ko'rsatilmaydi. Eski (sessiyali) cheklarda sessiya
   yakunlangan bo'lsa ham ko'rsatilmaydi.
   ========================================================================= */
async function liveReceipts(req, res, user) {
  const r = await pool.query(`
    SELECT r.id, r.code, r.planned_minutes, r.scanned_at, r.scanned_by_name AS instructor_name,
           r.vehicle_plate, COALESCE(st.full_name, r.customer_name) AS student_name,
           ds.name AS school_name, g.name AS group_name,
           NULLIF(to_jsonb(a)->>'visit_index','')::int AS visit_index
      FROM receipts r
      LEFT JOIN students st        ON st.id = r.student_id
      LEFT JOIN driving_schools ds ON ds.id = r.school_id
      LEFT JOIN school_groups g    ON g.id  = r.group_id
      LEFT JOIN sessions a         ON a.id  = r.attendance_id
     WHERE r.user_id=$1 AND r.status='scanned' AND r.completed_at IS NULL
       AND r.scanned_at IS NOT NULL
       AND r.scanned_at + make_interval(mins => COALESCE(r.planned_minutes,60) + 90) > NOW()
       AND NOT EXISTS (SELECT 1 FROM sessions s
                        WHERE s.id = r.session_id AND s.status IN ('completed','cancelled'))
     ORDER BY r.scanned_at + make_interval(mins => COALESCE(r.planned_minutes,60)) ASC
     LIMIT 60`, [user]);
  return send(res, 200, {
    now: new Date().toISOString(),
    lessons: r.rows.map(x => ({
      ...x,
      planned_minutes: Number(x.planned_minutes || 60),
      ends_at: new Date(new Date(x.scanned_at).getTime() + Number(x.planned_minutes || 60) * 60000).toISOString(),
    })),
  });
}

/* =========================================================================
   DISPATCHER
   ========================================================================= */
export async function handleReceiptRequest(req, res) {
  const url = new URL(String(req.url || ''), 'http://local');
  const path = url.pathname.replace(/^\/api\/restore\//, '/api/');
  const method = (req.method || 'GET').toUpperCase();
  if (!path.startsWith('/api/')) return false;

  const isOurs =
    path === '/api/receipts' ||
    path === '/api/receipts/config' ||
    path === '/api/receipts/live' ||
    path === '/api/receipts/verify' ||
    path === '/api/receipts/redeem' ||
    path === '/api/receipts/complete' ||
    path === '/api/receipts/release' ||
    path === '/api/receipts/paid-students' ||
    path === '/api/receipts/paid-report' ||
    /^\/api\/receipts\/[^/]+\/cancel$/.test(path);
  if (!isOurs) return false;

  try {
    await ensureSchema();

    /* --- Avtodrom serveri (maxfiy kalit; JWT yo'q) --- */
    if (path === '/api/receipts/verify' || path === '/api/receipts/redeem'
        || path === '/api/receipts/complete' || path === '/api/receipts/release') {
      if (!SHARED_KEY) return send(res, 503, { ok: false, error: 'RECEIPT_SHARED_KEY sozlanmagan' });
      if (!checkKey(req)) return send(res, 401, { ok: false, error: 'Kalit noto‘g‘ri' });
      if (path === '/api/receipts/verify'   && method === 'GET')  return await verifyReceipt(req, res, url.searchParams);
      if (path === '/api/receipts/redeem'   && method === 'POST') return await redeemReceipt(req, res);
      if (path === '/api/receipts/complete' && method === 'POST') return await completeReceipt(req, res);
      if (path === '/api/receipts/release'  && method === 'POST') return await releaseReceipt(req, res);
      return send(res, 405, { ok: false, error: 'Bu manzil bu usulni qabul qilmaydi' });
    }

    // --- Operator (JWT) ---
    const user = userId(req);
    if (!user) return send(res, 401, { error: 'Kirish talab qilinadi' });

    if (path === '/api/receipts/config' && method === 'GET') return await readConfig(req, res, user);
    if (path === '/api/receipts/config' && (method === 'PUT' || method === 'POST')) return await writeConfig(req, res, user);

    if (path === '/api/receipts' && method === 'POST') return await issueReceipt(req, res, user);
    if (path === '/api/receipts' && method === 'GET')  return await listReceipts(req, res, user, url.searchParams);
    if (path === '/api/receipts/live' && method === 'GET') return await liveReceipts(req, res, user);
    if (path === '/api/receipts/paid-students' && method === 'POST') return await setPaidStudents(req, res, user);
    if (path === '/api/receipts/paid-report' && method === 'GET') return await paidReport(req, res, user, url.searchParams);

    const cancel = path.match(/^\/api\/receipts\/([^/]+)\/cancel$/);
    if (cancel && method === 'POST') return await cancelReceipt(req, res, user, cancel[1]);

    return send(res, 405, { error: 'Bu manzil bu usulni qabul qilmaydi' });
  } catch (e) {
    console.error('RECEIPT ROUTES:', e);
    /* Xom baza xabari (constraint nomi va h.k.) kassirga ko'rsatilmaydi */
    const msg = /duplicate key|violates|relation|column|syntax|operator does not exist/i.test(String(e.message))
      ? 'Server xatosi. Qayta urinib ko‘ring yoki administratorga ayting.'
      : (e.message || 'Server xatosi');
    return send(res, 500, { error: msg });
  }
}
