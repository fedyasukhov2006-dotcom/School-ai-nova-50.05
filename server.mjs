import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import OpenAI from 'openai';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, scrypt as scryptCallback, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCallback);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.SCHOOL_AI_DATA_DIR || __dirname;
const app = express();
const PORT = Number(process.env.PORT || 3000);
const MODEL = process.env.OPENAI_MODEL || 'gpt-6.2-astra';
const MAX_IMAGE_CHARS = 9_500_000;
const isProd = process.env.NODE_ENV === 'production';
const db = new DatabaseSync(path.join(dataDir, 'school-ai.sqlite'));
db.exec(`PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'student' CHECK(role IN ('student','teacher')), created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS administrators (id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS admin_sessions (token_hash TEXT PRIMARY KEY, admin_id INTEGER NOT NULL REFERENCES administrators(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS user_entitlements (user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, feature_key TEXT NOT NULL, granted_by INTEGER NOT NULL REFERENCES administrators(id), granted_at TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'admin', PRIMARY KEY(user_id,feature_key));
CREATE TABLE IF NOT EXISTS user_subscriptions (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, plan_key TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('active','cancelled','expired')), starts_at TEXT NOT NULL, expires_at TEXT, granted_by INTEGER REFERENCES administrators(id) ON DELETE SET NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS admin_audit (id INTEGER PRIMARY KEY, admin_id INTEGER REFERENCES administrators(id) ON DELETE SET NULL, action TEXT NOT NULL, target_user_id INTEGER, details TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS progress (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, payload TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS classes (id INTEGER PRIMARY KEY, title TEXT NOT NULL, join_code_hash TEXT UNIQUE NOT NULL, owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS memberships (class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, joined_at TEXT NOT NULL, PRIMARY KEY(class_id,user_id));
CREATE TABLE IF NOT EXISTS ai_usage (user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, usage_day TEXT NOT NULL, requests INTEGER NOT NULL DEFAULT 0, images INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(user_id,usage_day));
CREATE TABLE IF NOT EXISTS assignments (id INTEGER PRIMARY KEY, class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE, teacher_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, title TEXT NOT NULL, description TEXT NOT NULL, due_at TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS submissions (id INTEGER PRIMARY KEY, assignment_id INTEGER NOT NULL REFERENCES assignments(id) ON DELETE CASCADE, student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, body TEXT NOT NULL, submitted_at TEXT NOT NULL, feedback TEXT, grade INTEGER, reviewed_at TEXT, UNIQUE(assignment_id,student_id));
CREATE TABLE IF NOT EXISTS whiteboards (class_id INTEGER PRIMARY KEY REFERENCES classes(id) ON DELETE CASCADE, image_data TEXT NOT NULL, updated_by INTEGER NOT NULL REFERENCES users(id), updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS class_messages (id INTEGER PRIMARY KEY, class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, body TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_class_messages ON class_messages(class_id,id);
CREATE TABLE IF NOT EXISTS class_schedule (id INTEGER PRIMARY KEY, class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE, creator_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, weekday TEXT NOT NULL, lesson_time TEXT NOT NULL, title TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS class_notifications (id INTEGER PRIMARY KEY, class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, title TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL, read_at TEXT);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON class_notifications(user_id,id);
CREATE TABLE IF NOT EXISTS live_rooms (id INTEGER PRIMARY KEY, class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE, teacher_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, room_code TEXT NOT NULL UNIQUE, title TEXT NOT NULL, created_at TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS lessons (id INTEGER PRIMARY KEY, class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE, teacher_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, title TEXT NOT NULL, content TEXT NOT NULL, question TEXT NOT NULL, options_json TEXT NOT NULL, correct_index INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS lesson_attempts (id INTEGER PRIMARY KEY, lesson_id INTEGER NOT NULL REFERENCES lessons(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, selected_index INTEGER NOT NULL, correct INTEGER NOT NULL, created_at TEXT NOT NULL, UNIQUE(lesson_id,user_id));`);
try { db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'student' CHECK(role IN ('student','teacher'))"); } catch (e) { if (!String(e.message).includes('duplicate column')) throw e; }
try { db.exec("ALTER TABLE user_entitlements ADD COLUMN source TEXT NOT NULL DEFAULT 'admin'"); } catch (e) { if (!String(e.message).includes('duplicate column')) throw e; }

db.exec(`CREATE TABLE IF NOT EXISTS study_teams (id INTEGER PRIMARY KEY, name TEXT NOT NULL, join_code TEXT NOT NULL UNIQUE, owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS study_team_members (team_id INTEGER NOT NULL REFERENCES study_teams(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, joined_at TEXT NOT NULL, PRIMARY KEY(team_id,user_id), UNIQUE(user_id));
CREATE TABLE IF NOT EXISTS study_team_scores (team_id INTEGER NOT NULL REFERENCES study_teams(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, quiz_key TEXT NOT NULL, score INTEGER NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(team_id,user_id,quiz_key));
CREATE INDEX IF NOT EXISTS idx_study_team_scores ON study_team_scores(team_id,score DESC);`);

db.exec(`CREATE TABLE IF NOT EXISTS learning_memory (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, topics_json TEXT NOT NULL DEFAULT '[]', goals TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL);`);

db.exec(`CREATE TABLE IF NOT EXISTS practice_exams (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, topic TEXT NOT NULL, level TEXT NOT NULL, questions_json TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS practice_exam_attempts (id INTEGER PRIMARY KEY, exam_id INTEGER NOT NULL REFERENCES practice_exams(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, answers_json TEXT NOT NULL, score INTEGER NOT NULL, total INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_practice_exams_user ON practice_exams(user_id,id);
CREATE TABLE IF NOT EXISTS learning_paths (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, path_text TEXT NOT NULL, updated_at TEXT NOT NULL);`);

db.exec(`CREATE TABLE IF NOT EXISTS tournaments (id INTEGER PRIMARY KEY, class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE, teacher_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, title TEXT NOT NULL, questions_json TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tournament_attempts (id INTEGER PRIMARY KEY, tournament_id INTEGER NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, answers_json TEXT NOT NULL, score INTEGER NOT NULL, total INTEGER NOT NULL, created_at TEXT NOT NULL, UNIQUE(tournament_id,user_id));
CREATE TABLE IF NOT EXISTS exams (id INTEGER PRIMARY KEY, class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE, teacher_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, title TEXT NOT NULL, questions_json TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS exam_attempts (id INTEGER PRIMARY KEY, exam_id INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, answers_json TEXT NOT NULL, score INTEGER NOT NULL, total INTEGER NOT NULL, created_at TEXT NOT NULL, UNIQUE(exam_id,user_id));
CREATE TABLE IF NOT EXISTS courses (id INTEGER PRIMARY KEY, class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE, teacher_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, title TEXT NOT NULL, description TEXT NOT NULL, modules_json TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS campus_presence (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, zone TEXT NOT NULL, avatar TEXT NOT NULL DEFAULT '🧑‍🎓', updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_campus_presence_time ON campus_presence(updated_at);
CREATE TABLE IF NOT EXISTS campus_quest_daily (user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, quest_day TEXT NOT NULL, quest_key TEXT NOT NULL, completed_at TEXT NOT NULL, PRIMARY KEY(user_id,quest_day,quest_key));
CREATE TABLE IF NOT EXISTS campus_points (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, points INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS leaderboard_preferences (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)), display_name TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_leaderboard_points ON campus_points(points DESC);
CREATE TABLE IF NOT EXISTS campus_avatar_state (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, x REAL NOT NULL DEFAULT 0, z REAL NOT NULL DEFAULT 0, zone TEXT NOT NULL DEFAULT 'hall', updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS campus_chat (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, zone TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_campus_chat_zone_id ON campus_chat(zone,id);
CREATE TABLE IF NOT EXISTS campus_chat_reports (id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL REFERENCES campus_chat(id) ON DELETE CASCADE, reporter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved')), reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL, reviewed_at TEXT, created_at TEXT NOT NULL, UNIQUE(message_id,reporter_id));
CREATE INDEX IF NOT EXISTS idx_campus_reports_status ON campus_chat_reports(status,id DESC);
CREATE TABLE IF NOT EXISTS campus_events (id INTEGER PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL, starts_at TEXT NOT NULL, created_by INTEGER REFERENCES users(id) ON DELETE SET NULL);
-- SCHOOL AI 26.0 — centrally managed schools, memberships and invitations.
CREATE TABLE IF NOT EXISTS schools (id INTEGER PRIMARY KEY, name TEXT NOT NULL, school_type TEXT NOT NULL DEFAULT 'general', plan_key TEXT NOT NULL DEFAULT 'school', status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','suspended')), invite_code_hash TEXT UNIQUE NOT NULL, invite_expires_at TEXT, created_by INTEGER REFERENCES administrators(id) ON DELETE SET NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS school_members (school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, member_role TEXT NOT NULL CHECK(member_role IN ('manager','teacher','student')), joined_at TEXT NOT NULL, added_by INTEGER REFERENCES administrators(id) ON DELETE SET NULL, PRIMARY KEY(school_id,user_id));
CREATE INDEX IF NOT EXISTS idx_school_members_user ON school_members(user_id);
CREATE TABLE IF NOT EXISTS school_activity (id INTEGER PRIMARY KEY, school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE, admin_id INTEGER REFERENCES administrators(id) ON DELETE SET NULL, action TEXT NOT NULL, details TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS school_announcements (id INTEGER PRIMARY KEY, school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE, author_id INTEGER REFERENCES users(id) ON DELETE SET NULL, title TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_school_announcements ON school_announcements(school_id,id);
CREATE TABLE IF NOT EXISTS school_grades (id INTEGER PRIMARY KEY, school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE, class_id INTEGER REFERENCES classes(id) ON DELETE SET NULL, student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, teacher_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, subject TEXT NOT NULL, grade INTEGER NOT NULL CHECK(grade BETWEEN 1 AND 10), comment TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_school_grades_student ON school_grades(school_id,student_id,id);
CREATE TABLE IF NOT EXISTS school_attendance (id INTEGER PRIMARY KEY, school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE, class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE, student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, marked_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, attendance_date TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('present','absent','late','excused')), created_at TEXT NOT NULL, UNIQUE(class_id,student_id,attendance_date));
CREATE INDEX IF NOT EXISTS idx_school_attendance ON school_attendance(school_id,attendance_date);
-- SCHOOL AI 35.0 — school community channels and calendar.
CREATE TABLE IF NOT EXISTS school_channels (id INTEGER PRIMARY KEY, school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE, channel_key TEXT NOT NULL, title TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(school_id,channel_key));
CREATE TABLE IF NOT EXISTS school_channel_messages (id INTEGER PRIMARY KEY, channel_id INTEGER NOT NULL REFERENCES school_channels(id) ON DELETE CASCADE, user_id INTEGER REFERENCES users(id) ON DELETE SET NULL, body TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_school_channel_messages ON school_channel_messages(channel_id,id);
CREATE TABLE IF NOT EXISTS school_events (id INTEGER PRIMARY KEY, school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE, creator_id INTEGER REFERENCES users(id) ON DELETE SET NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', starts_at TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_school_events ON school_events(school_id,starts_at,id);
CREATE TABLE IF NOT EXISTS school_event_rsvps (event_id INTEGER NOT NULL REFERENCES school_events(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, response TEXT NOT NULL CHECK(response IN ('going','maybe','not_going')), updated_at TEXT NOT NULL, PRIMARY KEY(event_id,user_id));

-- SCHOOL AI 37.0 — public inter-school olympiads and learner profiles.
CREATE TABLE IF NOT EXISTS user_profiles (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, display_name TEXT NOT NULL DEFAULT '', avatar TEXT NOT NULL DEFAULT '🚀', updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS interschool_olympiads (id INTEGER PRIMARY KEY, creator_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, title TEXT NOT NULL, subject TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', questions_json TEXT NOT NULL, opens_at TEXT, closes_at TEXT, created_at TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, season TEXT NOT NULL DEFAULT 'Открытый сезон');
CREATE TABLE IF NOT EXISTS interschool_olympiad_attempts (id INTEGER PRIMARY KEY, olympiad_id INTEGER NOT NULL REFERENCES interschool_olympiads(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, answers_json TEXT NOT NULL, score INTEGER NOT NULL, total INTEGER NOT NULL, submitted_at TEXT NOT NULL, UNIQUE(olympiad_id,user_id));
CREATE INDEX IF NOT EXISTS idx_interschool_olympiads_active ON interschool_olympiads(active,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_interschool_attempts_rank ON interschool_olympiad_attempts(olympiad_id,score DESC,submitted_at ASC);
-- SCHOOL AI 28.0: guardian links use one-time hashed invitation codes.
CREATE TABLE IF NOT EXISTS family_invites (
 id INTEGER PRIMARY KEY,
 code_hash TEXT UNIQUE NOT NULL,
 school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
 student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 expires_at TEXT NOT NULL,
 used_at TEXT,
 created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS family_links (
 id INTEGER PRIMARY KEY,
 school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
 guardian_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 created_at TEXT NOT NULL,
 UNIQUE(school_id,guardian_id,student_id),
 CHECK(guardian_id <> student_id)
);
CREATE INDEX IF NOT EXISTS idx_family_guardian ON family_links(guardian_id);
CREATE INDEX IF NOT EXISTS idx_family_student ON family_links(student_id);
`);
try { db.exec("ALTER TABLE campus_chat ADD COLUMN moderation_status TEXT NOT NULL DEFAULT 'visible' CHECK(moderation_status IN ('visible','hidden'))"); } catch (e) { if (!String(e.message).includes('duplicate column')) throw e; }
try { db.exec("ALTER TABLE interschool_olympiads ADD COLUMN season TEXT NOT NULL DEFAULT 'Открытый сезон'"); } catch (e) { if (!String(e.message).includes('duplicate column')) throw e; }
try { db.exec('ALTER TABLE classes ADD COLUMN school_id INTEGER REFERENCES schools(id) ON DELETE SET NULL'); } catch (e) { if (!String(e.message).includes('duplicate column')) throw e; }

db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
db.prepare('DELETE FROM admin_sessions WHERE expires_at < ?').run(Date.now());

db.exec('PRAGMA foreign_keys = ON');
app.disable('x-powered-by');
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
app.use(express.json({ limit: '10mb' }));

// Basic per-IP request throttling. Use a shared gateway limiter for multi-instance deployments.
const hits = new Map();
app.use('/api/', (req, res, next) => {
  const key = req.ip || 'unknown'; const now = Date.now();
  const bucket = hits.get(key) || { count: 0, reset: now + 60_000 };
  if (now > bucket.reset) { bucket.count = 0; bucket.reset = now + 60_000; }
  bucket.count++; hits.set(key, bucket);
  if (bucket.count > 40) return res.status(429).json({ error: 'Слишком много запросов. Подожди минуту.' });
  next();
});

const client = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null;
const sha = value => createHash('sha256').update(value).digest('hex');
const cookieName = isProd ? '__Host-schoolai' : 'schoolai';
const cookieOptions = { httpOnly: true, sameSite: 'strict', secure: isProd, path: '/', maxAge: 7 * 24 * 60 * 60 * 1000 };
function setSessionCookie(res, token) { const parts = [`${cookieName}=${encodeURIComponent(token)}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${7*24*60*60}`]; if (isProd) parts.push('Secure'); res.append('Set-Cookie', parts.join('; ')); }
function clearSessionCookie(res) { const parts = [`${cookieName}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0']; if (isProd) parts.push('Secure'); res.append('Set-Cookie', parts.join('; ')); }
const adminCookieName = isProd ? '__Host-schoolai-admin' : 'schoolai-admin';
function setAdminCookie(res, token) { const parts=[`${adminCookieName}=${encodeURIComponent(token)}`,'Path=/','HttpOnly','SameSite=Strict',`Max-Age=${8*60*60}`]; if(isProd)parts.push('Secure'); res.append('Set-Cookie',parts.join('; ')); }
function clearAdminCookie(res) { const parts=[`${adminCookieName}=`,`Path=/`,'HttpOnly','SameSite=Strict','Max-Age=0']; if(isProd)parts.push('Secure'); res.append('Set-Cookie',parts.join('; ')); }
function adminAuth(req,res,next) { const token=req.cookies?.[adminCookieName]; if(!token)return res.status(401).json({error:'Войди в аккаунт администратора.'}); const row=db.prepare('SELECT id,username FROM administrators WHERE id=(SELECT admin_id FROM admin_sessions WHERE token_hash=? AND expires_at>?)').get(sha(token),Date.now()); if(!row){clearAdminCookie(res);return res.status(401).json({error:'Сессия администратора истекла. Войди снова.'});} req.admin=row; next(); }
const ADMIN_FEATURES = [{key:'ai_tutor',title:'AI-репетитор'},{key:'photo_solver',title:'Решение по фото'},{key:'voice_teacher',title:'Голосовой учитель'},{key:'electronic_diary',title:'Электронный дневник'},{key:'advanced_analytics',title:'Расширенная аналитика'},{key:'language_lab',title:'Языковая лаборатория'},{key:'flashcards',title:'Карточки'},{key:'physics_lab',title:'Физическая лаборатория'},{key:'biology_lab',title:'Биологическая лаборатория'},{key:'school_campus',title:'Школьный кампус'},{key:'teacher_pro',title:'Teacher PRO'},{key:'my_university',title:'My University'},{key:'portfolio',title:'Портфолио'},{key:'premium_themes',title:'Премиум-оформления'},{key:'tournaments',title:'Турниры и экзамены'},{key:'progress_sync',title:'Синхронизация прогресса'}];
const SUBSCRIPTION_PLANS = [
 {key:'free',name:'Free',description:'Базовый доступ для знакомства',features:['ai_tutor','electronic_diary','flashcards'],limits:{aiRequestsPerDay:5,photoSolvesPerDay:0,storageMb:25}},
 {key:'plus',name:'Plus',description:'Расширенные инструменты для самостоятельной учёбы',features:['ai_tutor','photo_solver','voice_teacher','electronic_diary','language_lab','flashcards','portfolio','progress_sync'],limits:{aiRequestsPerDay:50,photoSolvesPerDay:10,storageMb:500}},
 {key:'pro',name:'Pro',description:'Полный набор функций для продвинутого обучения',features:ADMIN_FEATURES.map(x=>x.key),limits:{aiRequestsPerDay:200,photoSolvesPerDay:50,storageMb:2048}},
 {key:'school',name:'School',description:'Инструменты для школьных классов и преподавателей',features:ADMIN_FEATURES.map(x=>x.key),limits:{aiRequestsPerDay:500,photoSolvesPerDay:100,storageMb:10240}}
];
function expireSubscriptions(){const now=new Date().toISOString();const expired=db.prepare("SELECT user_id FROM user_subscriptions WHERE status='active' AND expires_at IS NOT NULL AND expires_at<=?").all(now);if(!expired.length)return;const tx=db.transaction(()=>{for(const row of expired){db.prepare("UPDATE user_subscriptions SET status='expired',updated_at=? WHERE user_id=?").run(now,row.user_id);db.prepare("DELETE FROM user_entitlements WHERE user_id=? AND source='subscription'").run(row.user_id);}});tx();}
function subscriptionFor(userId){const sub=db.prepare('SELECT plan_key,status,starts_at,expires_at,updated_at FROM user_subscriptions WHERE user_id=?').get(userId);if(!sub)return null;const plan=SUBSCRIPTION_PLANS.find(x=>x.key===sub.plan_key);return {...sub,planName:plan?.name||sub.plan_key,features:plan?.features||[],limits:plan?.limits||{}};}
function accessFor(userId){expireSubscriptions();const sub=subscriptionFor(userId);const activePlan=sub&&sub.status==='active'?SUBSCRIPTION_PLANS.find(x=>x.key===sub.plan_key):SUBSCRIPTION_PLANS.find(x=>x.key==='free');const schoolPlans=db.prepare("SELECT s.id,s.name,s.plan_key FROM school_members m JOIN schools s ON s.id=m.school_id WHERE m.user_id=? AND s.status='active'").all(userId);const plans=[activePlan,...schoolPlans.map(s=>SUBSCRIPTION_PLANS.find(p=>p.key===s.plan_key)).filter(Boolean)];const manual=db.prepare("SELECT feature_key FROM user_entitlements WHERE user_id=? AND source='admin' ORDER BY feature_key").all(userId).map(x=>x.feature_key);const features=[...new Set([...plans.flatMap(p=>p.features||[]),...manual])];const limits={aiRequestsPerDay:Math.max(...plans.map(p=>p.limits.aiRequestsPerDay)),photoSolvesPerDay:Math.max(...plans.map(p=>p.limits.photoSolvesPerDay)),storageMb:Math.max(...plans.map(p=>p.limits.storageMb))};return {plan:activePlan?.key||'free',planName:activePlan?.name||'Free',subscription:sub,schoolPlans,features,limits};}
function requireFeature(featureKey){return (req,res,next)=>{const access=accessFor(req.user.id);if(!access.features.includes(featureKey))return res.status(403).json({error:`Функция «${ADMIN_FEATURES.find(x=>x.key===featureKey)?.title||featureKey}» недоступна на текущем тарифе. Попроси администратора выдать доступ.`,code:'FEATURE_LOCKED',feature:featureKey,plan:access.plan});req.access=access;next();};}
setInterval(expireSubscriptions,60_000).unref();

function adminAudit(adminId,action,targetUserId=null,details={}) { db.prepare('INSERT INTO admin_audit(admin_id,action,target_user_id,details,created_at) VALUES(?,?,?,?,?)').run(adminId,action,targetUserId,JSON.stringify(details),new Date().toISOString()); }
async function hashPassword(password) {
  const salt = randomBytes(16); const derived = await scrypt(password, salt, 64);
  return `${salt.toString('hex')}:${Buffer.from(derived).toString('hex')}`;
}
async function verifyPassword(password, stored) {
  try { const [saltHex, hashHex] = stored.split(':'); const expected = Buffer.from(hashHex, 'hex');
    const actual = Buffer.from(await scrypt(password, Buffer.from(saltHex, 'hex'), expected.length));
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch { return false; }
}
function auth(req, res, next) {
  const token = req.cookies?.[cookieName];
  if (!token) return res.status(401).json({ error: 'Войди в аккаунт, чтобы продолжить.' });
  const row = db.prepare(`SELECT users.id, users.username, users.role FROM sessions JOIN users ON users.id=sessions.user_id WHERE token_hash=? AND expires_at>?`).get(sha(token), Date.now());
  if (!row) { clearSessionCookie(res); return res.status(401).json({ error: 'Сессия истекла. Войди снова.' }); }
  req.user = row; next();
}
function validOrigin(req, res, next) {
  const origin = req.get('origin');
  if (origin) {
    try { if (new URL(origin).host !== req.get('host')) return res.status(403).json({ error: 'Запрос с другого сайта отклонён.' }); }
    catch { return res.status(403).json({ error: 'Некорректный источник запроса.' }); }
  }
  next();
}
app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
app.use('/api', validOrigin);
app.use((req, _res, next) => { // Tiny cookie parser; no third-party cookie dependency.
  const raw = req.headers.cookie || ''; req.cookies = Object.fromEntries(raw.split(';').map(x => x.trim()).filter(Boolean).map(x => { const i=x.indexOf('='); return [x.slice(0,i), decodeURIComponent(x.slice(i+1))]; })); next();
});

app.get('/api/health', (_req, res) => res.json({ ok: true, aiConfigured: Boolean(client), model: client ? MODEL : null, accounts: true, classrooms: true, assignments: true, sharedWhiteboard: true }));

// SCHOOL AI 23.0 — separate administrator identity and server-enforced management.
app.get('/api/admin/status', (req,res) => {
  const configured=Number(db.prepare('SELECT COUNT(*) AS n FROM administrators').get().n)>0;
  const token=req.cookies?.[adminCookieName];
  const admin=token?db.prepare('SELECT a.id,a.username FROM administrators a JOIN admin_sessions s ON s.admin_id=a.id WHERE s.token_hash=? AND s.expires_at>?').get(sha(token),Date.now()):null;
  res.json({configured,authenticated:Boolean(admin),admin:admin?{username:admin.username}:null});
});
app.post('/api/admin/setup', async (req,res) => {
  if(Number(db.prepare('SELECT COUNT(*) AS n FROM administrators').get().n)>0) return res.status(409).json({error:'Администратор уже создан. Повторная первичная настройка запрещена.'});
  const username=String(req.body?.username||'').trim(); const password=String(req.body?.password||'');
  if(!/^[a-zA-Z0-9_-]{3,24}$/.test(username)) return res.status(400).json({error:'Логин: 3–24 символа, латинские буквы, цифры, _ или -.'});
  if(password.length<14||password.length>128) return res.status(400).json({error:'Пароль администратора должен содержать 14–128 символов.'});
  const passwordHash=await hashPassword(password);
  let adminId; try { const create=db.transaction(()=>{if(Number(db.prepare('SELECT COUNT(*) AS n FROM administrators').get().n)>0)throw new Error('ADMIN_EXISTS');const r=db.prepare('INSERT INTO administrators(username,password_hash,created_at) VALUES(?,?,?)').run(username,passwordHash,new Date().toISOString());return Number(r.lastInsertRowid);});adminId=create(); } catch(e) { if(String(e.message).includes('ADMIN_EXISTS'))return res.status(409).json({error:'Администратор уже создан. Повторная первичная настройка запрещена.'}); throw e; }
  const token=randomBytes(32).toString('base64url'); db.prepare('INSERT INTO admin_sessions(token_hash,admin_id,expires_at) VALUES(?,?,?)').run(sha(token),adminId,Date.now()+8*60*60*1000); setAdminCookie(res,token); adminAudit(adminId,'admin_setup'); res.status(201).json({ok:true});
});
app.post('/api/admin/login', async (req,res) => {
  const username=String(req.body?.username||'').trim(), password=String(req.body?.password||'');
  const admin=db.prepare('SELECT id,username,password_hash FROM administrators WHERE username=?').get(username);
  if(!admin||!(await verifyPassword(password,admin.password_hash))) return res.status(401).json({error:'Неверный логин или пароль администратора.'});
  const token=randomBytes(32).toString('base64url'); db.prepare('INSERT INTO admin_sessions(token_hash,admin_id,expires_at) VALUES(?,?,?)').run(sha(token),admin.id,Date.now()+8*60*60*1000); setAdminCookie(res,token); res.json({ok:true});
});
app.post('/api/admin/logout', (req,res) => { const token=req.cookies?.[adminCookieName]; if(token)db.prepare('DELETE FROM admin_sessions WHERE token_hash=?').run(sha(token)); clearAdminCookie(res); res.json({ok:true}); });
app.get('/api/admin/overview',adminAuth,(req,res)=>{
 expireSubscriptions();
 const counts={users:Number(db.prepare('SELECT COUNT(*) n FROM users').get().n),students:Number(db.prepare("SELECT COUNT(*) n FROM users WHERE role='student'").get().n),teachers:Number(db.prepare("SELECT COUNT(*) n FROM users WHERE role='teacher'").get().n),classes:Number(db.prepare('SELECT COUNT(*) n FROM classes').get().n),schools:Number(db.prepare('SELECT COUNT(*) n FROM schools').get().n),admins:Number(db.prepare('SELECT COUNT(*) n FROM administrators').get().n)};
 const accounts=db.prepare('SELECT id,username,role,created_at FROM users ORDER BY id DESC LIMIT 300').all().map(u=>({...u,entitlements:db.prepare('SELECT feature_key FROM user_entitlements WHERE user_id=? ORDER BY feature_key').all(u.id).map(x=>x.feature_key),subscription:subscriptionFor(u.id),progress:(()=>{const p=db.prepare('SELECT payload FROM progress WHERE user_id=?').get(u.id);try{return p?JSON.parse(p.payload):{}}catch{return {}}})()}));
 res.json({...counts,aiConfigured:Boolean(client),features:ADMIN_FEATURES,plans:SUBSCRIPTION_PLANS,accounts});
});
app.get('/api/admin/users/:id',adminAuth,(req,res)=>{const id=Number(req.params.id);const u=db.prepare('SELECT id,username,role,created_at FROM users WHERE id=?').get(id);if(!u)return res.status(404).json({error:'Пользователь не найден.'});const p=db.prepare('SELECT payload,updated_at FROM progress WHERE user_id=?').get(id);let progress={};try{progress=p?JSON.parse(p.payload):{}}catch{};res.json({user:u,progress,entitlements:db.prepare('SELECT feature_key FROM user_entitlements WHERE user_id=?').all(id).map(x=>x.feature_key)});});
app.patch('/api/admin/users/:id/role',adminAuth,(req,res)=>{const id=Number(req.params.id),role=req.body?.role;if(!['student','teacher'].includes(role))return res.status(400).json({error:'Можно назначить только роль ученика или учителя.'});const u=db.prepare('SELECT id,username FROM users WHERE id=?').get(id);if(!u)return res.status(404).json({error:'Пользователь не найден.'});db.prepare('UPDATE users SET role=? WHERE id=?').run(role,id);adminAudit(req.admin.id,'role_change',id,{role});res.json({ok:true});});
app.post('/api/admin/users/:id/xp',adminAuth,(req,res)=>{const id=Number(req.params.id),amount=Number(req.body?.amount);if(!Number.isInteger(amount)||amount===0||Math.abs(amount)>10000000)return res.status(400).json({error:'Укажи целое число XP от -10000000 до 10000000, кроме нуля.'});if(!db.prepare('SELECT id FROM users WHERE id=?').get(id))return res.status(404).json({error:'Пользователь не найден.'});const row=db.prepare('SELECT payload FROM progress WHERE user_id=?').get(id);let payload={};try{payload=row?JSON.parse(row.payload):{}}catch{};payload.xp=Math.max(0,Math.min(10000000,(Number(payload.xp)||0)+amount));const now=new Date().toISOString();db.prepare('INSERT INTO progress(user_id,payload,updated_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at').run(id,JSON.stringify(payload),now);adminAudit(req.admin.id,'xp_adjust',id,{amount,result:payload.xp});res.json({ok:true,xp:payload.xp});});
app.put('/api/admin/users/:id/entitlements',adminAuth,(req,res)=>{const id=Number(req.params.id),keys=req.body?.features;if(!Array.isArray(keys)||keys.length>ADMIN_FEATURES.length||keys.some(k=>!ADMIN_FEATURES.some(f=>f.key===k)))return res.status(400).json({error:'Список функций содержит неизвестные значения.'});if(!db.prepare('SELECT id FROM users WHERE id=?').get(id))return res.status(404).json({error:'Пользователь не найден.'});const tx=db.transaction(()=>{db.prepare("DELETE FROM user_entitlements WHERE user_id=? AND source='admin'").run(id);for(const key of [...new Set(keys)])db.prepare('INSERT INTO user_entitlements(user_id,feature_key,granted_by,granted_at,source) VALUES(?,?,?,?,?) ON CONFLICT(user_id,feature_key) DO UPDATE SET granted_by=excluded.granted_by,granted_at=excluded.granted_at,source=excluded.source').run(id,key,req.admin.id,new Date().toISOString(),'admin');});tx();adminAudit(req.admin.id,'entitlements_replace',id,{features:[...new Set(keys)]});res.json({ok:true,features:[...new Set(keys)]});});
app.post('/api/admin/users/:id/coins',adminAuth,(req,res)=>{const id=Number(req.params.id),amount=Number(req.body?.amount);if(!Number.isInteger(amount)||amount===0||Math.abs(amount)>10000000)return res.status(400).json({error:'Укажи целое число монет от -10000000 до 10000000, кроме нуля.'});if(!db.prepare('SELECT id FROM users WHERE id=?').get(id))return res.status(404).json({error:'Пользователь не найден.'});const row=db.prepare('SELECT payload FROM progress WHERE user_id=?').get(id);let payload={};try{payload=row?JSON.parse(row.payload):{}}catch{};payload.coins=Math.max(0,Math.min(10000000,(Number(payload.coins)||0)+amount));const now=new Date().toISOString();db.prepare('INSERT INTO progress(user_id,payload,updated_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at').run(id,JSON.stringify(payload),now);adminAudit(req.admin.id,'coins_adjust',id,{amount,result:payload.coins});res.json({ok:true,coins:payload.coins});});
app.post('/api/admin/users/:id/badges',adminAuth,(req,res)=>{const id=Number(req.params.id),badge=String(req.body?.badge||'').trim();if(!badge||badge.length>48)return res.status(400).json({error:'Название значка должно содержать 1–48 символов.'});if(!db.prepare('SELECT id FROM users WHERE id=?').get(id))return res.status(404).json({error:'Пользователь не найден.'});const row=db.prepare('SELECT payload FROM progress WHERE user_id=?').get(id);let payload={};try{payload=row?JSON.parse(row.payload):{}}catch{};payload.ach=Array.isArray(payload.ach)?payload.ach:[];if(!payload.ach.includes(badge))payload.ach.push(badge);const now=new Date().toISOString();db.prepare('INSERT INTO progress(user_id,payload,updated_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at').run(id,JSON.stringify(payload),now);adminAudit(req.admin.id,'badge_grant',id,{badge});res.json({ok:true,badges:payload.ach});});
app.post('/api/admin/users/:id/password',adminAuth,async(req,res)=>{const id=Number(req.params.id),password=String(req.body?.password||'');if(password.length<12||password.length>128)return res.status(400).json({error:'Новый пароль должен содержать 12–128 символов.'});if(!db.prepare('SELECT id FROM users WHERE id=?').get(id))return res.status(404).json({error:'Пользователь не найден.'});db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(await hashPassword(password),id);db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);adminAudit(req.admin.id,'password_reset',id);res.json({ok:true});});
app.delete('/api/admin/users/:id',adminAuth,(req,res)=>{const id=Number(req.params.id);if(!db.prepare('SELECT id FROM users WHERE id=?').get(id))return res.status(404).json({error:'Пользователь не найден.'});db.prepare('DELETE FROM users WHERE id=?').run(id);adminAudit(req.admin.id,'user_delete',id);res.json({ok:true});});
// SCHOOL AI 24.0 — administrator-managed plans (no payment processing).
app.get('/api/admin/plans',adminAuth,(_req,res)=>{expireSubscriptions();res.json({plans:SUBSCRIPTION_PLANS});});
app.put('/api/admin/users/:id/subscription',adminAuth,(req,res)=>{
 expireSubscriptions();
 const id=Number(req.params.id), planKey=String(req.body?.planKey||''), days=Number(req.body?.days);
 if(!db.prepare('SELECT id FROM users WHERE id=?').get(id))return res.status(404).json({error:'Пользователь не найден.'});
 if(planKey==='none'){
  db.prepare('DELETE FROM user_subscriptions WHERE user_id=?').run(id);
  db.prepare("DELETE FROM user_entitlements WHERE user_id=? AND source='subscription'").run(id);
  adminAudit(req.admin.id,'subscription_revoked',id,{});return res.json({ok:true,subscription:null});
 }
 const plan=SUBSCRIPTION_PLANS.find(x=>x.key===planKey);
 if(!plan)return res.status(400).json({error:'Неизвестный тариф.'});
 if(!Number.isInteger(days)||days<0||days>3650)return res.status(400).json({error:'Срок должен быть от 0 до 3650 дней. 0 — без срока.'});
 const now=new Date(),startsAt=now.toISOString(),expiresAt=days===0?null:new Date(now.getTime()+days*86400000).toISOString();
 const tx=db.transaction(()=>{
  db.prepare('INSERT INTO user_subscriptions(user_id,plan_key,status,starts_at,expires_at,granted_by,updated_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET plan_key=excluded.plan_key,status=excluded.status,starts_at=excluded.starts_at,expires_at=excluded.expires_at,granted_by=excluded.granted_by,updated_at=excluded.updated_at').run(id,planKey,'active',startsAt,expiresAt,req.admin.id,startsAt);
  db.prepare("DELETE FROM user_entitlements WHERE user_id=? AND source='subscription'").run(id);
  for(const key of plan.features)db.prepare('INSERT OR IGNORE INTO user_entitlements(user_id,feature_key,granted_by,granted_at,source) VALUES(?,?,?,?,?)').run(id,key,req.admin.id,startsAt,'subscription');
 });tx();adminAudit(req.admin.id,'subscription_grant',id,{planKey,days,expiresAt});res.json({ok:true,subscription:subscriptionFor(id)});
});
app.get('/api/admin/audit',adminAuth,(req,res)=>{const rows=db.prepare(`SELECT a.id,a.action,a.target_user_id,a.details,a.created_at,u.username AS target_username FROM admin_audit a LEFT JOIN users u ON u.id=a.target_user_id ORDER BY a.id DESC LIMIT 100`).all();res.json({events:rows.map(x=>({...x,details:JSON.parse(x.details||'{}')}))});});

// SCHOOL AI 26.0 — global school administration. All management endpoints require adminAuth.
const SCHOOL_PLANS = ['school','pro','plus','free'];
function schoolSummary(id){return db.prepare(`SELECT s.id,s.name,s.school_type,s.plan_key,s.status,s.created_at,s.updated_at,
 (SELECT COUNT(*) FROM school_members m WHERE m.school_id=s.id) AS members,
 (SELECT COUNT(*) FROM school_members m JOIN users u ON u.id=m.user_id WHERE m.school_id=s.id AND u.role='student') AS students,
 (SELECT COUNT(*) FROM school_members m JOIN users u ON u.id=m.user_id WHERE m.school_id=s.id AND u.role='teacher') AS teachers,
 (SELECT COUNT(*) FROM classes c WHERE c.school_id=s.id) AS classes
 FROM schools s WHERE s.id=?`).get(id);}
function schoolAudit(schoolId,adminId,action,details={}){db.prepare('INSERT INTO school_activity(school_id,admin_id,action,details,created_at) VALUES(?,?,?,?,?)').run(schoolId,adminId,action,JSON.stringify(details),new Date().toISOString());}
app.get('/api/admin/schools',adminAuth,(_req,res)=>{
 const schools=db.prepare('SELECT id FROM schools ORDER BY id DESC').all().map(x=>schoolSummary(x.id));
 res.json({schools});
});
app.post('/api/admin/schools',adminAuth,(req,res)=>{
 const name=String(req.body?.name||'').trim(),type=String(req.body?.type||'general'),plan=String(req.body?.plan||'school');
 if(name.length<2||name.length>80)return res.status(400).json({error:'Название школы должно содержать 2–80 символов.'});
 if(!['general','primary','secondary','college','online'].includes(type))return res.status(400).json({error:'Неизвестный тип организации.'});
 if(!SCHOOL_PLANS.includes(plan))return res.status(400).json({error:'Неизвестный тариф школы.'});
 const code=randomBytes(6).toString('hex').toUpperCase(),now=new Date().toISOString();
 const result=db.prepare('INSERT INTO schools(name,school_type,plan_key,status,invite_code_hash,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)').run(name,type,plan,'active',sha(code),req.admin.id,now,now);
 const id=Number(result.lastInsertRowid);schoolAudit(id,req.admin.id,'school_created',{name,type,plan});adminAudit(req.admin.id,'school_created',null,{schoolId:id,name});
 res.status(201).json({school:schoolSummary(id),inviteCode:code});
});
app.patch('/api/admin/schools/:id',adminAuth,(req,res)=>{
 const id=Number(req.params.id),current=db.prepare('SELECT * FROM schools WHERE id=?').get(id);if(!current)return res.status(404).json({error:'Школа не найдена.'});
 const name=req.body?.name===undefined?current.name:String(req.body.name).trim(),plan=req.body?.plan===undefined?current.plan_key:String(req.body.plan),status=req.body?.status===undefined?current.status:String(req.body.status),type=req.body?.type===undefined?current.school_type:String(req.body.type);
 if(name.length<2||name.length>80||!SCHOOL_PLANS.includes(plan)||!['active','suspended'].includes(status)||!['general','primary','secondary','college','online'].includes(type))return res.status(400).json({error:'Проверь название, тип, тариф и статус школы.'});
 db.prepare('UPDATE schools SET name=?,school_type=?,plan_key=?,status=?,updated_at=? WHERE id=?').run(name,type,plan,status,new Date().toISOString(),id);schoolAudit(id,req.admin.id,'school_updated',{name,type,plan,status});adminAudit(req.admin.id,'school_updated',null,{schoolId:id,plan,status});res.json({school:schoolSummary(id)});
});
app.delete('/api/admin/schools/:id',adminAuth,(req,res)=>{const id=Number(req.params.id);if(!db.prepare('SELECT id FROM schools WHERE id=?').get(id))return res.status(404).json({error:'Школа не найдена.'});const name=db.prepare('SELECT name FROM schools WHERE id=?').get(id).name;db.prepare('DELETE FROM schools WHERE id=?').run(id);adminAudit(req.admin.id,'school_deleted',null,{schoolId:id,name});res.json({ok:true});});
app.get('/api/admin/schools/:id/members',adminAuth,(req,res)=>{const id=Number(req.params.id);if(!db.prepare('SELECT id FROM schools WHERE id=?').get(id))return res.status(404).json({error:'Школа не найдена.'});const members=db.prepare(`SELECT u.id,u.username,u.role,m.member_role,m.joined_at FROM school_members m JOIN users u ON u.id=m.user_id WHERE m.school_id=? ORDER BY m.member_role,u.username`).all(id);res.json({members});});
app.post('/api/admin/schools/:id/members',adminAuth,(req,res)=>{const schoolId=Number(req.params.id),userId=Number(req.body?.userId),memberRole=String(req.body?.memberRole||'student');if(!db.prepare('SELECT id FROM schools WHERE id=?').get(schoolId))return res.status(404).json({error:'Школа не найдена.'});const user=db.prepare('SELECT id,username,role FROM users WHERE id=?').get(userId);if(!user)return res.status(404).json({error:'Пользователь не найден.'});if(!['manager','teacher','student'].includes(memberRole))return res.status(400).json({error:'Неизвестная роль участника.'});if(memberRole==='teacher'&&user.role!=='teacher'||memberRole==='student'&&user.role!=='student')return res.status(400).json({error:'Роль участника должна соответствовать типу аккаунта.'});const now=new Date().toISOString();db.prepare('INSERT INTO school_members(school_id,user_id,member_role,joined_at,added_by) VALUES(?,?,?,?,?) ON CONFLICT(school_id,user_id) DO UPDATE SET member_role=excluded.member_role,added_by=excluded.added_by').run(schoolId,userId,memberRole,now,req.admin.id);schoolAudit(schoolId,req.admin.id,'member_added',{userId,username:user.username,memberRole});adminAudit(req.admin.id,'school_member_added',userId,{schoolId,memberRole});res.json({ok:true});});
app.delete('/api/admin/schools/:id/members/:userId',adminAuth,(req,res)=>{const schoolId=Number(req.params.id),userId=Number(req.params.userId);const result=db.prepare('DELETE FROM school_members WHERE school_id=? AND user_id=?').run(schoolId,userId);if(!Number(result.changes))return res.status(404).json({error:'Участник не найден в этой школе.'});schoolAudit(schoolId,req.admin.id,'member_removed',{userId});adminAudit(req.admin.id,'school_member_removed',userId,{schoolId});res.json({ok:true});});
app.post('/api/admin/schools/:id/invite',adminAuth,(req,res)=>{const id=Number(req.params.id);if(!db.prepare('SELECT id FROM schools WHERE id=?').get(id))return res.status(404).json({error:'Школа не найдена.'});const code=randomBytes(6).toString('hex').toUpperCase(),days=Number(req.body?.days??30);if(!Number.isInteger(days)||days<1||days>365)return res.status(400).json({error:'Срок приглашения: 1–365 дней.'});const expires=new Date(Date.now()+days*86400000).toISOString();db.prepare('UPDATE schools SET invite_code_hash=?,invite_expires_at=?,updated_at=? WHERE id=?').run(sha(code),expires,new Date().toISOString(),id);schoolAudit(id,req.admin.id,'invite_rotated',{expires});res.json({inviteCode:code,expiresAt:expires});});
app.get('/api/admin/schools/:id/classes',adminAuth,(req,res)=>{const id=Number(req.params.id);if(!db.prepare('SELECT id FROM schools WHERE id=?').get(id))return res.status(404).json({error:'Школа не найдена.'});const classes=db.prepare(`SELECT c.id,c.title,c.created_at,u.username AS owner FROM classes c JOIN users u ON u.id=c.owner_id WHERE c.school_id=? ORDER BY c.id DESC`).all(id);res.json({classes});});
app.post('/api/admin/schools/:id/classes',adminAuth,(req,res)=>{const schoolId=Number(req.params.id),classId=Number(req.body?.classId);if(!db.prepare('SELECT id FROM schools WHERE id=?').get(schoolId))return res.status(404).json({error:'Школа не найдена.'});const cls=db.prepare('SELECT id,title,school_id FROM classes WHERE id=?').get(classId);if(!cls)return res.status(404).json({error:'Класс не найден.'});if(cls.school_id&&cls.school_id!==schoolId)return res.status(409).json({error:'Этот класс уже привязан к другой школе.'});db.prepare('UPDATE classes SET school_id=? WHERE id=?').run(schoolId,classId);schoolAudit(schoolId,req.admin.id,'class_linked',{classId,title:cls.title});res.json({ok:true});});
app.delete('/api/admin/schools/:id/classes/:classId',adminAuth,(req,res)=>{const schoolId=Number(req.params.id),classId=Number(req.params.classId);const result=db.prepare('UPDATE classes SET school_id=NULL WHERE id=? AND school_id=?').run(classId,schoolId);if(!Number(result.changes))return res.status(404).json({error:'Связанный класс не найден.'});schoolAudit(schoolId,req.admin.id,'class_unlinked',{classId});res.json({ok:true});});
app.get('/api/admin/schools/:id/activity',adminAuth,(req,res)=>{const id=Number(req.params.id);if(!db.prepare('SELECT id FROM schools WHERE id=?').get(id))return res.status(404).json({error:'Школа не найдена.'});const events=db.prepare('SELECT action,details,created_at FROM school_activity WHERE school_id=? ORDER BY id DESC LIMIT 50').all(id).map(x=>({...x,details:JSON.parse(x.details||'{}')}));res.json({events});});
app.get('/api/my-schools',auth,(req,res)=>{const schools=db.prepare(`SELECT s.id,s.name,s.plan_key,s.status,m.member_role,m.joined_at FROM school_members m JOIN schools s ON s.id=m.school_id WHERE m.user_id=? ORDER BY s.name`).all(req.user.id);res.json({schools});});
app.post('/api/schools/join',auth,(req,res)=>{const code=String(req.body?.inviteCode||'').trim().toUpperCase();if(!/^[A-F0-9]{12}$/.test(code))return res.status(400).json({error:'Проверь код приглашения.'});const school=db.prepare('SELECT id,status,invite_expires_at FROM schools WHERE invite_code_hash=?').get(sha(code));if(!school||school.status!=='active'||school.invite_expires_at&&school.invite_expires_at<=new Date().toISOString())return res.status(404).json({error:'Приглашение недействительно или истекло.'});const role=req.user.role==='teacher'?'teacher':'student';db.prepare('INSERT INTO school_members(school_id,user_id,member_role,joined_at) VALUES(?,?,?,?) ON CONFLICT(school_id,user_id) DO NOTHING').run(school.id,req.user.id,role,new Date().toISOString());res.json({ok:true,school:schoolSummary(school.id)});});

app.post('/api/register', async (req, res) => {
  const { username, password } = req.body || {};
  const requestedRole = req.body?.role === 'teacher' ? 'teacher' : 'student';
  if (requestedRole === 'teacher' && (!process.env.TEACHER_INVITE_CODE || req.body?.teacherCode !== process.env.TEACHER_INVITE_CODE)) return res.status(403).json({ error: 'Для роли учителя нужен действующий код приглашения администратора.' });
  if (typeof username !== 'string' || !/^[a-zA-Z0-9_-]{3,20}$/.test(username)) return res.status(400).json({ error: 'Псевдоним: 3–20 символов, латинские буквы, цифры, _ или -.' });
  if (typeof password !== 'string' || password.length < 12 || password.length > 128) return res.status(400).json({ error: 'Пароль должен содержать от 12 до 128 символов.' });
  try {
    const result = db.prepare('INSERT INTO users(username,password_hash,role,created_at) VALUES(?,?,?,?)').run(username, await hashPassword(password), requestedRole, new Date().toISOString());
    const token = randomBytes(32).toString('base64url');
    db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)').run(sha(token), Number(result.lastInsertRowid), Date.now() + cookieOptions.maxAge);
    setSessionCookie(res, token); res.status(201).json({ user: { username, role: requestedRole } });
  } catch (e) { if (String(e.message).includes('UNIQUE')) return res.status(409).json({ error: 'Этот псевдоним уже занят.' }); throw e; }
});
app.post('/api/login', async (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string') return res.status(400).json({ error: 'Проверь псевдоним и пароль.' });
  const user = db.prepare('SELECT id,username,password_hash,role FROM users WHERE username=?').get(username);
  const expectedRole = req.body?.role === 'teacher' ? 'teacher' : 'student';
  if (!user || user.role !== expectedRole || !(await verifyPassword(password, user.password_hash))) return res.status(401).json({ error: 'Неверный псевдоним, пароль или выбран тип аккаунта.' });
  const token = randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)').run(sha(token), user.id, Date.now() + cookieOptions.maxAge);
  setSessionCookie(res, token); res.json({ user: { username: user.username, role: user.role } });
});
app.post('/api/logout', auth, (req, res) => { db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash=?').run(req.user.id, sha(req.cookies[cookieName])); clearSessionCookie(res); res.json({ ok: true }); });
app.get('/api/me', auth, (req, res) => {const access=accessFor(req.user.id);res.json({user:{...req.user,entitlements:access.features,plan:access.plan,planName:access.planName,limits:access.limits,subscription:access.subscription}});});
app.get('/api/access',auth,(req,res)=>res.json({access:accessFor(req.user.id)}));
app.delete('/api/account', auth, (req, res) => {
  db.prepare('DELETE FROM users WHERE id=?').run(req.user.id); clearSessionCookie(res); res.json({ ok: true });
});

app.get('/api/progress', auth, (req, res) => {
  const row = db.prepare('SELECT payload,updated_at FROM progress WHERE user_id=?').get(req.user.id);
  res.json({ progress: row ? JSON.parse(row.payload) : null, updatedAt: row?.updated_at || null });
});
app.put('/api/progress', auth, (req, res) => {
  const payload = req.body?.progress;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || JSON.stringify(payload).length > 150_000) return res.status(400).json({ error: 'Данные прогресса имеют неверный формат или слишком велики.' });
  const updatedAt = new Date().toISOString();
  db.prepare(`INSERT INTO progress(user_id,payload,updated_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at`).run(req.user.id, JSON.stringify(payload), updatedAt);
  res.json({ ok: true, updatedAt });
});

app.post('/api/classes', auth, requireFeature('teacher_pro'), (req, res) => {
  if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Создавать классы может только аккаунт учителя.' });
  const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
  if (title.length < 3 || title.length > 50) return res.status(400).json({ error: 'Название класса должно быть от 3 до 50 символов.' });
  const code = randomBytes(5).toString('hex').toUpperCase();
  const result = db.prepare('INSERT INTO classes(title,join_code_hash,owner_id,created_at) VALUES(?,?,?,?)').run(title, sha(code), req.user.id, new Date().toISOString());
  db.prepare('INSERT INTO memberships(class_id,user_id,joined_at) VALUES(?,?,?)').run(Number(result.lastInsertRowid), req.user.id, new Date().toISOString());
  res.status(201).json({ class: { id: Number(result.lastInsertRowid), title, code, owner: true } });
});
app.post('/api/classes/join', auth, (req, res) => {
  const code = typeof req.body?.code === 'string' ? req.body.code.trim().toUpperCase() : '';
  if (!/^[A-F0-9]{10}$/.test(code)) return res.status(400).json({ error: 'Код класса должен содержать 10 символов.' });
  const row = db.prepare('SELECT id,title FROM classes WHERE join_code_hash=?').get(sha(code));
  if (!row) return res.status(404).json({ error: 'Класс с таким кодом не найден.' });
  db.prepare('INSERT OR IGNORE INTO memberships(class_id,user_id,joined_at) VALUES(?,?,?)').run(row.id, req.user.id, new Date().toISOString());
  res.json({ class: { id: row.id, title: row.title } });
});
app.get('/api/classes', auth, (req, res) => {
  const rows = db.prepare(`SELECT c.id,c.title,c.owner_id, c.created_at, (SELECT COUNT(*) FROM memberships m2 WHERE m2.class_id=c.id) AS members FROM classes c JOIN memberships m ON m.class_id=c.id WHERE m.user_id=? ORDER BY c.id DESC`).all(req.user.id);
  res.json({ classes: rows.map(x => ({ id:x.id,title:x.title,owner:x.owner_id===req.user.id,members:x.members,createdAt:x.created_at })) });
});
app.get('/api/classes/:id/members', auth, (req, res) => {
  const id = Number(req.params.id);
  const allowed = db.prepare('SELECT 1 FROM memberships WHERE class_id=? AND user_id=?').get(id, req.user.id);
  if (!allowed) return res.status(404).json({ error: 'Класс не найден.' });
  const members = db.prepare('SELECT u.username,u.role,m.joined_at FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.class_id=? ORDER BY m.joined_at').all(id);
  res.json({ members });
});
app.delete('/api/classes/:id', auth, (req, res) => {
  const result = db.prepare('DELETE FROM classes WHERE id=? AND owner_id=?').run(Number(req.params.id), req.user.id);
  if (!result.changes) return res.status(403).json({ error: 'Удалить класс может только его создатель.' });
  res.json({ ok: true });
});


function classMembership(classId, userId) {
  return db.prepare('SELECT 1 FROM memberships WHERE class_id=? AND user_id=?').get(classId, userId);
}
function teacherInClass(classId, user) {
  return user.role === 'teacher' && Boolean(classMembership(classId, user.id));
}
app.get('/api/classes/:id/assignments', auth, (req, res) => {
  const classId = Number(req.params.id);
  if (!classMembership(classId, req.user.id)) return res.status(404).json({ error: 'Класс не найден.' });
  const rows = db.prepare(`SELECT a.id,a.title,a.description,a.due_at,a.created_at,u.username AS teacher,
    s.id AS submission_id,s.body AS submission_body,s.submitted_at,s.feedback,s.grade,s.reviewed_at,
    (SELECT COUNT(*) FROM submissions sx WHERE sx.assignment_id=a.id) AS submission_count
    FROM assignments a JOIN users u ON u.id=a.teacher_id
    LEFT JOIN submissions s ON s.assignment_id=a.id AND s.student_id=?
    WHERE a.class_id=? ORDER BY a.id DESC`).all(req.user.id,classId);
  res.json({ assignments: rows.map(a => ({ id:a.id,title:a.title,description:a.description,dueAt:a.due_at,createdAt:a.created_at,teacher:a.teacher,submission:a.submission_id?{id:a.submission_id,body:a.submission_body,submittedAt:a.submitted_at,feedback:a.feedback,grade:a.grade,reviewedAt:a.reviewed_at}:null,submissionCount:a.submission_count })) });
});
app.post('/api/classes/:id/assignments', auth, (req, res) => {
  const classId = Number(req.params.id);
  if (!teacherInClass(classId, req.user)) return res.status(403).json({ error: 'Создавать задания может только учитель этого класса.' });
  const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
  const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
  const dueAt = typeof req.body?.dueAt === 'string' && req.body.dueAt ? req.body.dueAt.slice(0,40) : null;
  if (title.length < 3 || title.length > 100 || description.length < 3 || description.length > 3000) return res.status(400).json({ error: 'Название: 3–100 символов, описание: 3–3000 символов.' });
  const result = db.prepare('INSERT INTO assignments(class_id,teacher_id,title,description,due_at,created_at) VALUES(?,?,?,?,?,?)').run(classId,req.user.id,title,description,dueAt,new Date().toISOString());
  notifyClass(classId,'Новое домашнее задание',title,req.user.id);
  res.status(201).json({ ok:true, assignment:{ id:Number(result.lastInsertRowid),title,description,dueAt } });
});
app.post('/api/assignments/:id/submit', auth, (req, res) => {
  if (req.user.role !== 'student') return res.status(403).json({ error: 'Сдавать работу можно из ученического аккаунта.' });
  const assignmentId = Number(req.params.id);
  const assignment = db.prepare('SELECT id,class_id FROM assignments WHERE id=?').get(assignmentId);
  if (!assignment || !classMembership(assignment.class_id,req.user.id)) return res.status(404).json({ error: 'Задание не найдено в твоём классе.' });
  const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
  if (body.length < 1 || body.length > 5000) return res.status(400).json({ error: 'Ответ должен содержать от 1 до 5000 символов.' });
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO submissions(assignment_id,student_id,body,submitted_at) VALUES(?,?,?,?)
    ON CONFLICT(assignment_id,student_id) DO UPDATE SET body=excluded.body,submitted_at=excluded.submitted_at,feedback=NULL,grade=NULL,reviewed_at=NULL`).run(assignmentId,req.user.id,body,now);
  res.status(201).json({ ok:true,submittedAt:now });
});
app.get('/api/assignments/:id/submissions', auth, (req, res) => {
  const assignmentId = Number(req.params.id);
  const assignment = db.prepare('SELECT id,class_id FROM assignments WHERE id=?').get(assignmentId);
  if (!assignment || !teacherInClass(assignment.class_id,req.user)) return res.status(403).json({ error: 'Работы доступны только учителю этого класса.' });
  const rows = db.prepare('SELECT s.id,s.body,s.submitted_at,s.feedback,s.grade,s.reviewed_at,u.username FROM submissions s JOIN users u ON u.id=s.student_id WHERE s.assignment_id=? ORDER BY s.submitted_at').all(assignmentId);
  res.json({ submissions:rows });
});
app.post('/api/assignments/:id/ai-feedback', auth, async (req,res) => {
  const assignmentId=Number(req.params.id);
  const assignment=db.prepare('SELECT id,class_id,title,description FROM assignments WHERE id=?').get(assignmentId);
  if(!assignment||!teacherInClass(assignment.class_id,req.user))return res.status(403).json({error:'AI-подсказки доступны только учителю этого класса.'});
  if(!client)return aiUnavailable(res);
  const submissions=db.prepare('SELECT id,body FROM submissions WHERE assignment_id=? ORDER BY submitted_at LIMIT 30').all(assignmentId);
  if(!submissions.length)return res.status(404).json({error:'Пока нет работ для анализа.'});
  const selected=Number(req.body?.submissionId||0);
  const row=selected?submissions.find(x=>x.id===selected):submissions[0];
  if(!row)return res.status(404).json({error:'Работа не найдена в этом задании.'});
  try{
    const response=await client.responses.create({model:MODEL,input:[
      {role:'system',content:[{type:'input_text',text:'Ты помощник учителя. Дай доброжелательную учебную обратную связь на школьную работу: что получилось, что стоит проверить, 2-3 конкретных шага улучшения и один вопрос для размышления. Не выставляй оценку, не утверждай, что ответ окончательно правильный, не делай выводов о способностях ученика. Если данных недостаточно, скажи об этом. Используй возрастно-уместный русский язык.'}]},
      {role:'user',content:[{type:'input_text',text:`Задание: ${assignment.title}\nУсловие: ${assignment.description}\nОтвет ученика:\n${row.body.slice(0,5000)}`} ]}
    ],max_output_tokens:700});
    const feedback=response.output_text?.trim();if(!feedback)return res.status(502).json({error:'AI не вернул подсказку.'});
    res.json({feedback,submissionId:row.id,advisoryOnly:true});
  }catch(e){console.error('Teacher feedback AI failed:',e?.status||e?.name||'unknown');res.status(502).json({error:'Не удалось получить AI-подсказку. Проверь настройки AI.'});}
});

app.patch('/api/submissions/:id/review', auth, (req, res) => {
  const submissionId = Number(req.params.id);
  const row = db.prepare('SELECT s.id,a.class_id FROM submissions s JOIN assignments a ON a.id=s.assignment_id WHERE s.id=?').get(submissionId);
  if (!row || !teacherInClass(row.class_id,req.user)) return res.status(403).json({ error: 'Проверять работы может только учитель этого класса.' });
  const grade = Number(req.body?.grade);
  const feedback = typeof req.body?.feedback === 'string' ? req.body.feedback.trim() : '';
  if (!Number.isInteger(grade) || grade < 1 || grade > 10 || feedback.length > 2000) return res.status(400).json({ error: 'Оценка должна быть 1–10, комментарий — до 2000 символов.' });
  db.prepare('UPDATE submissions SET grade=?,feedback=?,reviewed_at=? WHERE id=?').run(grade,feedback,new Date().toISOString(),submissionId);
  res.json({ ok:true });
});
app.get('/api/classes/:id/whiteboard', auth, (req, res) => {
  const classId=Number(req.params.id);
  if (!classMembership(classId,req.user.id)) return res.status(404).json({error:'Класс не найден.'});
  const row=db.prepare('SELECT image_data,updated_at,u.username FROM whiteboards w JOIN users u ON u.id=w.updated_by WHERE w.class_id=?').get(classId);
  res.json({ board:row?{image:row.image_data,updatedAt:row.updated_at,updatedBy:row.username}:null });
});
app.put('/api/classes/:id/whiteboard', auth, (req, res) => {
  const classId=Number(req.params.id);
  if (!classMembership(classId,req.user.id)) return res.status(404).json({error:'Класс не найден.'});
  const image=typeof req.body?.image==='string'?req.body.image:'';
  if (image.length>650_000 || !/^data:image\/png;base64,/.test(image)) return res.status(400).json({error:'Доска должна быть PNG размером не более примерно 480 КБ.'});
  const now=new Date().toISOString();
  db.prepare(`INSERT INTO whiteboards(class_id,image_data,updated_by,updated_at) VALUES(?,?,?,?)
    ON CONFLICT(class_id) DO UPDATE SET image_data=excluded.image_data,updated_by=excluded.updated_by,updated_at=excluded.updated_at`).run(classId,image,req.user.id,now);
  res.json({ok:true,updatedAt:now});
});


// School AI 14.0 ORBIT: class chat, notifications, schedule, lessons and video-room links.
function notifyClass(classId, title, body, exceptUserId=null) {
  const members=db.prepare('SELECT user_id FROM memberships WHERE class_id=?').all(classId);
  const insert=db.prepare('INSERT INTO class_notifications(class_id,user_id,title,body,created_at) VALUES(?,?,?,?,?)');
  const now=new Date().toISOString();
  for(const m of members) if(m.user_id!==exceptUserId) insert.run(classId,m.user_id,title,body,now);
}
app.get('/api/classes/:id/messages', auth, (req,res)=>{
  const id=Number(req.params.id), after=Math.max(0,Number(req.query.after)||0);
  if(!classMembership(id,req.user.id)) return res.status(404).json({error:'Класс не найден.'});
  const rows=db.prepare(`SELECT m.id,m.body,m.created_at,u.username FROM class_messages m JOIN users u ON u.id=m.user_id WHERE m.class_id=? AND m.id>? ORDER BY m.id ASC LIMIT 100`).all(id,after);
  res.json({messages:rows});
});
app.post('/api/classes/:id/messages', auth, (req,res)=>{
  const id=Number(req.params.id), body=typeof req.body?.body==='string'?req.body.body.trim():'';
  if(!classMembership(id,req.user.id)) return res.status(404).json({error:'Класс не найден.'});
  if(!body||body.length>1000) return res.status(400).json({error:'Сообщение должно содержать 1–1000 символов.'});
  const now=new Date().toISOString();
  const result=db.prepare('INSERT INTO class_messages(class_id,user_id,body,created_at) VALUES(?,?,?,?)').run(id,req.user.id,body,now);
  res.status(201).json({message:{id:Number(result.lastInsertRowid),body,created_at:now,username:req.user.username}});
});
app.get('/api/notifications', auth, (req,res)=>{
  const rows=db.prepare('SELECT id,class_id,title,body,created_at FROM class_notifications WHERE user_id=? AND read_at IS NULL ORDER BY id DESC LIMIT 50').all(req.user.id);
  res.json({notifications:rows});
});
app.post('/api/notifications/read', auth, (req,res)=>{
  const ids=Array.isArray(req.body?.ids)?req.body.ids.map(Number).filter(x=>Number.isInteger(x)&&x>0).slice(0,50):[];
  const stmt=db.prepare('UPDATE class_notifications SET read_at=? WHERE user_id=? AND id=?');
  const now=new Date().toISOString(); for(const id of ids) stmt.run(now,req.user.id,id);
  res.json({ok:true});
});
app.get('/api/classes/:id/schedule', auth, (req,res)=>{
  const id=Number(req.params.id); if(!classMembership(id,req.user.id)) return res.status(404).json({error:'Класс не найден.'});
  res.json({schedule:db.prepare('SELECT id,weekday,lesson_time,title FROM class_schedule WHERE class_id=? ORDER BY CASE weekday WHEN \'Понедельник\' THEN 1 WHEN \'Вторник\' THEN 2 WHEN \'Среда\' THEN 3 WHEN \'Четверг\' THEN 4 WHEN \'Пятница\' THEN 5 WHEN \'Суббота\' THEN 6 ELSE 7 END,lesson_time').all(id)});
});
app.post('/api/classes/:id/schedule', auth, (req,res)=>{
  const id=Number(req.params.id); if(!teacherInClass(id,req.user)) return res.status(403).json({error:'Расписание может менять только учитель этого класса.'});
  const weekday=String(req.body?.weekday||''), time=String(req.body?.time||''), title=typeof req.body?.title==='string'?req.body.title.trim():'';
  if(!['Понедельник','Вторник','Среда','Четверг','Пятница','Суббота'].includes(weekday)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)||title.length<2||title.length>80) return res.status(400).json({error:'Проверь день, время и название урока.'});
  const result=db.prepare('INSERT INTO class_schedule(class_id,creator_id,weekday,lesson_time,title,created_at) VALUES(?,?,?,?,?,?)').run(id,req.user.id,weekday,time,title,new Date().toISOString());
  notifyClass(id,'Новое расписание',`${weekday}, ${time}: ${title}`,req.user.id);
  res.status(201).json({ok:true,id:Number(result.lastInsertRowid)});
});
app.delete('/api/classes/:id/schedule/:lessonId', auth, (req,res)=>{
  const id=Number(req.params.id); if(!teacherInClass(id,req.user)) return res.status(403).json({error:'Удалить урок может только учитель этого класса.'});
  db.prepare('DELETE FROM class_schedule WHERE id=? AND class_id=?').run(Number(req.params.lessonId),id); res.json({ok:true});
});
app.get('/api/classes/:id/lessons', auth, (req,res)=>{
  const id=Number(req.params.id); if(!classMembership(id,req.user.id)) return res.status(404).json({error:'Класс не найден.'});
  const rows=db.prepare(`SELECT l.id,l.title,l.content,l.question,l.options_json,l.created_at,u.username AS teacher,a.selected_index,a.correct FROM lessons l JOIN users u ON u.id=l.teacher_id LEFT JOIN lesson_attempts a ON a.lesson_id=l.id AND a.user_id=? WHERE l.class_id=? ORDER BY l.id DESC`).all(req.user.id,id);
  res.json({lessons:rows.map(x=>({id:x.id,title:x.title,content:x.content,question:x.question,options:JSON.parse(x.options_json),createdAt:x.created_at,teacher:x.teacher,attempt:x.selected_index===null?null:{selectedIndex:x.selected_index,correct:Boolean(x.correct)}}))});
});
app.post('/api/classes/:id/lessons', auth, (req,res)=>{
  const id=Number(req.params.id); if(!teacherInClass(id,req.user)) return res.status(403).json({error:'Создавать уроки может только учитель этого класса.'});
  const title=typeof req.body?.title==='string'?req.body.title.trim():'';
  const content=typeof req.body?.content==='string'?req.body.content.trim():'';
  const question=typeof req.body?.question==='string'?req.body.question.trim():'';
  const options=Array.isArray(req.body?.options)?req.body.options.map(x=>String(x).trim()).slice(0,4):[];
  const correct=Number(req.body?.correctIndex);
  if(title.length<3||title.length>100||content.length<10||content.length>4000||question.length<5||question.length>500||options.length<2||options.some(x=>!x||x.length>120)||!Number.isInteger(correct)||correct<0||correct>=options.length) return res.status(400).json({error:'Проверь название, материал, вопрос и варианты ответа.'});
  const now=new Date().toISOString();
  const result=db.prepare('INSERT INTO lessons(class_id,teacher_id,title,content,question,options_json,correct_index,created_at) VALUES(?,?,?,?,?,?,?,?)').run(id,req.user.id,title,content,question,JSON.stringify(options),correct,now);
  notifyClass(id,'Новый интерактивный урок',title,req.user.id);
  res.status(201).json({ok:true,id:Number(result.lastInsertRowid)});
});
app.post('/api/lessons/:id/answer', auth, (req,res)=>{
  if(req.user.role!=='student') return res.status(403).json({error:'Отвечать на проверочный вопрос можно из ученического аккаунта.'});
  const id=Number(req.params.id), selected=Number(req.body?.selectedIndex);
  const lesson=db.prepare('SELECT id,class_id,correct_index,options_json FROM lessons WHERE id=?').get(id);
  if(!lesson||!classMembership(lesson.class_id,req.user.id)) return res.status(404).json({error:'Урок не найден в твоём классе.'});
  const options=JSON.parse(lesson.options_json); if(!Number.isInteger(selected)||selected<0||selected>=options.length) return res.status(400).json({error:'Выбери один из вариантов.'});
  const correct=selected===lesson.correct_index, now=new Date().toISOString();
  db.prepare(`INSERT INTO lesson_attempts(lesson_id,user_id,selected_index,correct,created_at) VALUES(?,?,?,?,?) ON CONFLICT(lesson_id,user_id) DO UPDATE SET selected_index=excluded.selected_index,correct=excluded.correct,created_at=excluded.created_at`).run(id,req.user.id,selected,correct?1:0,now);
  res.json({ok:true,correct});
});
app.post('/api/classes/:id/live-room', auth, (req,res)=>{
  const id=Number(req.params.id); if(!teacherInClass(id,req.user)) return res.status(403).json({error:'Создать видеовстречу может только учитель этого класса.'});
  const title=typeof req.body?.title==='string'?req.body.title.trim().slice(0,80):'Урок School AI';
  const roomCode='SchoolAIClass'+randomBytes(18).toString('hex');
  db.prepare('UPDATE live_rooms SET active=0 WHERE class_id=?').run(id);
  db.prepare('INSERT INTO live_rooms(class_id,teacher_id,room_code,title,created_at,active) VALUES(?,?,?,?,?,1)').run(id,req.user.id,roomCode,title,new Date().toISOString());
  notifyClass(id,'Начинается видеовстреча',title,req.user.id);
  res.status(201).json({room:{title,url:`https://meet.jit.si/${roomCode}`,createdAt:new Date().toISOString()}});
});
app.get('/api/classes/:id/live-room', auth, (req,res)=>{
  const id=Number(req.params.id); if(!classMembership(id,req.user.id)) return res.status(404).json({error:'Класс не найден.'});
  const room=db.prepare('SELECT title,room_code,created_at FROM live_rooms WHERE class_id=? AND active=1 ORDER BY id DESC LIMIT 1').get(id);
  res.json({room:room?{title:room.title,url:`https://meet.jit.si/${room.room_code}`,createdAt:room.created_at}:null});
});
app.delete('/api/classes/:id/live-room', auth, (req,res)=>{
  const id=Number(req.params.id); if(!teacherInClass(id,req.user)) return res.status(403).json({error:'Завершить встречу может только учитель этого класса.'});
  db.prepare('UPDATE live_rooms SET active=0 WHERE class_id=?').run(id); res.json({ok:true});
});


// School AI 15.0 NOVA: class tournaments, scored exams, course builder and aggregate progress.
function cleanQuestions(raw, max=20) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > max) return null;
  const out=[];
  for (const q of raw) {
    if (!q || typeof q.prompt!=='string' || q.prompt.trim().length<5 || q.prompt.length>500 || !Array.isArray(q.options) || q.options.length<2 || q.options.length>4 || q.options.some(x=>typeof x!=='string'||!x.trim()||x.length>160) || !Number.isInteger(q.correctIndex) || q.correctIndex<0 || q.correctIndex>=q.options.length) return null;
    out.push({prompt:q.prompt.trim(),options:q.options.map(x=>x.trim()),correctIndex:q.correctIndex});
  }
  return out;
}
function answerSet(questions, answers) {
  if (!Array.isArray(answers) || answers.length!==questions.length || answers.some((x,i)=>!Number.isInteger(x)||x<0||x>=questions[i].options.length)) return null;
  return answers.reduce((n,x,i)=>n+(x===questions[i].correctIndex?1:0),0);
}
app.get('/api/classes/:id/stats', auth, (req,res)=>{
  const id=Number(req.params.id); if(!classMembership(id,req.user.id)) return res.status(404).json({error:'Класс не найден.'});
  if(!teacherInClass(id,req.user)) return res.status(403).json({error:'Статистика класса доступна учителю.'});
  const members=db.prepare('SELECT u.id,u.username,u.role FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.class_id=? ORDER BY u.username').all(id);
  const rows=members.map(m=>{
    const submitted=db.prepare('SELECT COUNT(*) AS n, AVG(grade) AS avg FROM submissions WHERE student_id=? AND assignment_id IN (SELECT id FROM assignments WHERE class_id=?)').get(m.id,id);
    const tests=db.prepare('SELECT COUNT(*) AS n, SUM(score) AS score, SUM(total) AS total FROM tournament_attempts WHERE user_id=? AND tournament_id IN (SELECT id FROM tournaments WHERE class_id=?)').get(m.id,id);
    const exams=db.prepare('SELECT COUNT(*) AS n, SUM(score) AS score, SUM(total) AS total FROM exam_attempts WHERE user_id=? AND exam_id IN (SELECT id FROM exams WHERE class_id=?)').get(m.id,id);
    return {username:m.username,role:m.role,submitted:Number(submitted.n||0),averageGrade:submitted.avg===null?null:Number(submitted.avg.toFixed(1)),tournaments:Number(tests.n||0),tournamentCorrect:Number(tests.score||0),tournamentTotal:Number(tests.total||0),exams:Number(exams.n||0),examCorrect:Number(exams.score||0),examTotal:Number(exams.total||0)};
  });
  res.json({members:rows});
});
app.get('/api/classes/:id/tournaments', auth, requireFeature('tournaments'), (req,res)=>{
  const id=Number(req.params.id); if(!classMembership(id,req.user.id)) return res.status(404).json({error:'Класс не найден.'});
  const rows=db.prepare('SELECT t.id,t.title,t.questions_json,t.created_at,a.score,a.total FROM tournaments t LEFT JOIN tournament_attempts a ON a.tournament_id=t.id AND a.user_id=? WHERE t.class_id=? ORDER BY t.id DESC').all(req.user.id,id);
  res.json({tournaments:rows.map(x=>({id:x.id,title:x.title,questions:JSON.parse(x.questions_json).map(q=>({prompt:q.prompt,options:q.options})),attempt:x.score===null?null:{score:x.score,total:x.total},createdAt:x.created_at}))});
});
app.post('/api/classes/:id/tournaments', auth, requireFeature('tournaments'), (req,res)=>{
  const id=Number(req.params.id); if(!teacherInClass(id,req.user)) return res.status(403).json({error:'Турнир может создать учитель класса.'});
  const title=typeof req.body?.title==='string'?req.body.title.trim():''; const questions=cleanQuestions(req.body?.questions,15);
  if(title.length<3||title.length>100||!questions) return res.status(400).json({error:'Нужны название и 1–15 корректных вопросов с вариантами.'});
  const r=db.prepare('INSERT INTO tournaments(class_id,teacher_id,title,questions_json,created_at) VALUES(?,?,?,?,?)').run(id,req.user.id,title,JSON.stringify(questions),new Date().toISOString());
  notifyClass(id,'Новый турнир',title,req.user.id); res.status(201).json({ok:true,id:Number(r.lastInsertRowid)});
});
app.post('/api/tournaments/:id/submit', auth, (req,res)=>{
  if(req.user.role!=='student') return res.status(403).json({error:'Турниры проходят ученики.'});
  const id=Number(req.params.id), t=db.prepare('SELECT * FROM tournaments WHERE id=?').get(id);
  if(!t||!classMembership(t.class_id,req.user.id)) return res.status(404).json({error:'Турнир не найден.'});
  const qs=JSON.parse(t.questions_json), score=answerSet(qs,req.body?.answers); if(score===null) return res.status(400).json({error:'Ответы не совпадают с количеством вопросов.'});
  db.prepare(`INSERT INTO tournament_attempts(tournament_id,user_id,answers_json,score,total,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(tournament_id,user_id) DO UPDATE SET answers_json=excluded.answers_json,score=excluded.score,total=excluded.total,created_at=excluded.created_at`).run(id,req.user.id,JSON.stringify(req.body.answers),score,qs.length,new Date().toISOString());
  res.json({ok:true,score,total:qs.length});
});
app.get('/api/classes/:id/exams', auth, requireFeature('tournaments'), (req,res)=>{
  const id=Number(req.params.id); if(!classMembership(id,req.user.id)) return res.status(404).json({error:'Класс не найден.'});
  const rows=db.prepare('SELECT e.id,e.title,e.questions_json,e.created_at,a.score,a.total FROM exams e LEFT JOIN exam_attempts a ON a.exam_id=e.id AND a.user_id=? WHERE e.class_id=? ORDER BY e.id DESC').all(req.user.id,id);
  res.json({exams:rows.map(x=>({id:x.id,title:x.title,questions:JSON.parse(x.questions_json).map(q=>({prompt:q.prompt,options:q.options})),attempt:x.score===null?null:{score:x.score,total:x.total},createdAt:x.created_at}))});
});
app.post('/api/classes/:id/exams', auth, requireFeature('tournaments'), (req,res)=>{
  const id=Number(req.params.id); if(!teacherInClass(id,req.user)) return res.status(403).json({error:'Экзамен может создать учитель класса.'});
  const title=typeof req.body?.title==='string'?req.body.title.trim():''; const questions=cleanQuestions(req.body?.questions,30);
  if(title.length<3||title.length>100||!questions) return res.status(400).json({error:'Нужны название и 1–30 корректных вопросов.'});
  const r=db.prepare('INSERT INTO exams(class_id,teacher_id,title,questions_json,created_at) VALUES(?,?,?,?,?)').run(id,req.user.id,title,JSON.stringify(questions),new Date().toISOString());
  notifyClass(id,'Новый экзамен',title,req.user.id); res.status(201).json({ok:true,id:Number(r.lastInsertRowid)});
});
app.post('/api/exams/:id/submit', auth, (req,res)=>{
  if(req.user.role!=='student') return res.status(403).json({error:'Экзамены проходят ученики.'});
  const id=Number(req.params.id), e=db.prepare('SELECT * FROM exams WHERE id=?').get(id);
  if(!e||!classMembership(e.class_id,req.user.id)) return res.status(404).json({error:'Экзамен не найден.'});
  const qs=JSON.parse(e.questions_json), score=answerSet(qs,req.body?.answers); if(score===null) return res.status(400).json({error:'Ответы не совпадают с количеством вопросов.'});
  db.prepare(`INSERT INTO exam_attempts(exam_id,user_id,answers_json,score,total,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(exam_id,user_id) DO UPDATE SET answers_json=excluded.answers_json,score=excluded.score,total=excluded.total,created_at=excluded.created_at`).run(id,req.user.id,JSON.stringify(req.body.answers),score,qs.length,new Date().toISOString());
  res.json({ok:true,score,total:qs.length,percent:Math.round(score/qs.length*100)});
});
app.get('/api/classes/:id/courses', auth, (req,res)=>{
  const id=Number(req.params.id); if(!classMembership(id,req.user.id)) return res.status(404).json({error:'Класс не найден.'});
  const rows=db.prepare('SELECT id,title,description,modules_json,created_at FROM courses WHERE class_id=? ORDER BY id DESC').all(id);
  res.json({courses:rows.map(x=>({id:x.id,title:x.title,description:x.description,modules:JSON.parse(x.modules_json),createdAt:x.created_at}))});
});
app.post('/api/classes/:id/courses', auth, (req,res)=>{
  const id=Number(req.params.id); if(!teacherInClass(id,req.user)) return res.status(403).json({error:'Курс может создать учитель класса.'});
  const title=typeof req.body?.title==='string'?req.body.title.trim():''; const description=typeof req.body?.description==='string'?req.body.description.trim():'';
  const modules=Array.isArray(req.body?.modules)?req.body.modules.map(x=>String(x).trim()).filter(Boolean).slice(0,20):[];
  if(title.length<3||title.length>100||description.length>1000||modules.length<1||modules.some(x=>x.length>500)) return res.status(400).json({error:'Укажи название, описание до 1000 символов и 1–20 модулей.'});
  const r=db.prepare('INSERT INTO courses(class_id,teacher_id,title,description,modules_json,created_at) VALUES(?,?,?,?,?,?)').run(id,req.user.id,title,description,JSON.stringify(modules),new Date().toISOString());
  notifyClass(id,'Новый учебный курс',title,req.user.id); res.status(201).json({ok:true,id:Number(r.lastInsertRowid)});
});

app.post('/api/tutor', auth, requireFeature('ai_tutor'), async (req, res) => {
  if (!client) return res.status(503).json({ error: 'На сервере не настроен OPENAI_API_KEY. Открой README_RU.txt.' });
  const { message, subject = 'Общий предмет', level = 'Средний', image } = req.body || {};
  if (typeof message !== 'string' || !message.trim() || message.length > 5000) return res.status(400).json({ error: 'Напиши вопрос (до 5000 символов).' });
  const content = [{ type: 'input_text', text: `Предмет: ${String(subject).slice(0,80)}. Уровень: ${String(level).slice(0,40)}. Вопрос ученика: ${message.trim()}\nОбъясни по-русски, доброжелательно и по шагам. Сначала помоги понять принцип, затем покажи пример и задай короткий проверочный вопрос. Не выдумывай факты; если не уверен — скажи об этом. Учитывай, что пользователь может быть несовершеннолетним: ответы должны быть безопасными и учебными.` }];
  if (image !== undefined) {
    if (typeof image !== 'string' || image.length > MAX_IMAGE_CHARS || !/^data:image\/(jpeg|png|webp);base64,/.test(image)) return res.status(400).json({ error: 'Фото должно быть JPG, PNG или WebP и не больше 7 МБ.' });
    content.push({ type: 'input_image', image_url: image, detail: 'auto' });
  }
  if (image !== undefined && !req.access.features.includes('photo_solver')) return res.status(403).json({error:'Решение по фото недоступно на текущем тарифе. Попроси администратора выдать доступ.',code:'FEATURE_LOCKED',feature:'photo_solver'});
  const usageDay = new Date().toISOString().slice(0,10);
  const usage = db.prepare('SELECT requests,images FROM ai_usage WHERE user_id=? AND usage_day=?').get(req.user.id, usageDay) || { requests: 0, images: 0 };
  const requestLimit=Number(req.access.limits.aiRequestsPerDay)||0, imageLimit=Number(req.access.limits.photoSolvesPerDay)||0;
  if (usage.requests >= requestLimit || (image !== undefined && usage.images >= imageLimit)) return res.status(429).json({ error: `Дневной лимит тарифа ${req.access.planName}: ${requestLimit} AI-запросов и ${imageLimit} решений по фото.` });
  db.prepare(`INSERT INTO ai_usage(user_id,usage_day,requests,images) VALUES(?,?,1,?) ON CONFLICT(user_id,usage_day) DO UPDATE SET requests=requests+1,images=images+excluded.images`).run(req.user.id, usageDay, image !== undefined ? 1 : 0);
  try {
    const response = await client.responses.create({ model: MODEL, input: [{ role: 'user', content }], max_output_tokens: 900 });
    const answer = response.output_text?.trim();
    if (!answer) return res.status(502).json({ error: 'Модель не вернула текст. Попробуй ещё раз.' });
    return res.json({ answer });
  } catch (error) { console.error('OpenAI request failed:', error?.status || error?.name || 'unknown'); return res.status(502).json({ error: 'Не удалось получить ответ от AI. Проверь настройки модели и доступность API.' }); }
});

const publicDir = path.join(__dirname, 'public');
// SCHOOL AI 19.0: bounded avatar movement, zone chat and teacher-managed events.
const campusZones19 = new Set(['hall','math','bio','library','art']);
app.post('/api/campus/move', auth, (req,res) => {
  const zone=String(req.body?.zone||'hall'); const x=Number(req.body?.x); const z=Number(req.body?.z);
  const avatar=String(req.body?.avatar||'🧑‍🎓').slice(0,8);
  if(!campusZones19.has(zone) || !Number.isFinite(x) || !Number.isFinite(z) || Math.abs(x)>28 || Math.abs(z)>28) return res.status(400).json({error:'Некорректная позиция персонажа.'});
  const prev=db.prepare('SELECT x,z,zone,updated_at FROM campus_avatar_state WHERE user_id=?').get(req.user.id);
  if(prev && prev.zone===zone && Date.now()-prev.updated_at<700 && Math.hypot(x-prev.x,z-prev.z)>4.5) return res.status(429).json({error:'Слишком быстрое перемещение. Попробуй ещё раз.'});
  db.prepare(`INSERT INTO campus_avatar_state(user_id,x,z,zone,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET x=excluded.x,z=excluded.z,zone=excluded.zone,updated_at=excluded.updated_at`).run(req.user.id,x,z,zone,Date.now());
  db.prepare(`INSERT INTO campus_presence(user_id,zone,avatar,updated_at) VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET zone=excluded.zone,avatar=excluded.avatar,updated_at=excluded.updated_at`).run(req.user.id,zone,avatar,Date.now());
  res.json({ok:true});
});
app.get('/api/campus/players', auth, (req,res) => {
  const rows=db.prepare(`SELECT u.id,u.username,p.avatar,p.zone,s.x,s.z FROM campus_presence p JOIN users u ON u.id=p.user_id LEFT JOIN campus_avatar_state s ON s.user_id=p.user_id WHERE p.updated_at>? ORDER BY p.updated_at DESC LIMIT 30`).all(Date.now()-60_000);
  res.json({players:rows.map(r=>({...r,x:Number(r.x)||0,z:Number(r.z)||0}))});
});
app.get('/api/campus/chat', auth, (req,res) => {
  const zone=String(req.query.zone||'hall'); const after=Math.max(0,Number(req.query.after)||0);
  if(!campusZones19.has(zone)) return res.status(400).json({error:'Неизвестная зона.'});
  const rows=db.prepare(`SELECT c.id,u.username,c.body,c.created_at FROM campus_chat c JOIN users u ON u.id=c.user_id WHERE c.zone=? AND c.id>? AND c.moderation_status='visible' ORDER BY c.id ASC LIMIT 40`).all(zone,after);
  res.json({messages:rows});
});
app.post('/api/campus/chat', auth, (req,res) => {
  const zone=String(req.body?.zone||'hall'); const body=String(req.body?.body||'').trim();
  if(!campusZones19.has(zone) || !body || body.length>240) return res.status(400).json({error:'Сообщение должно содержать от 1 до 240 символов.'});
  if(/(?:\b\d{6,}\b|@|https?:\/\/)/i.test(body)) return res.status(400).json({error:'Не отправляй контакты, ссылки или личные данные.'});
  const result=db.prepare('INSERT INTO campus_chat(user_id,zone,body,created_at) VALUES(?,?,?,?)').run(req.user.id,zone,body,Date.now());
  res.json({ok:true,id:Number(result.lastInsertRowid)});
});
app.post('/api/campus/chat/:id/report',auth,(req,res)=>{
  const messageId=Number(req.params.id),reason=String(req.body?.reason||'').trim();
  const message=db.prepare('SELECT id,user_id FROM campus_chat WHERE id=? AND moderation_status=\'visible\'').get(messageId);
  if(!message)return res.status(404).json({error:'Сообщение не найдено.'});
  if(message.user_id===req.user.id)return res.status(400).json({error:'Нельзя пожаловаться на собственное сообщение.'});
  if(reason.length<5||reason.length>300)return res.status(400).json({error:'Опиши причину жалобы (5–300 символов).'});
  try{db.prepare('INSERT INTO campus_chat_reports(message_id,reporter_id,reason,created_at) VALUES(?,?,?,?)').run(messageId,req.user.id,reason,new Date().toISOString());}
  catch{return res.status(409).json({error:'Ты уже отправлял жалобу на это сообщение.'});}
  res.status(201).json({ok:true});
});
app.get('/api/moderation/reports',auth,(req,res)=>{
  if(req.user.role!=='teacher')return res.status(403).json({error:'Очередь жалоб доступна только учителям-модераторам.'});
  const rows=db.prepare(`SELECT r.id,r.reason,r.status,r.created_at,c.id AS message_id,c.body,c.zone,u.username AS author,ru.username AS reporter,c.moderation_status FROM campus_chat_reports r JOIN campus_chat c ON c.id=r.message_id JOIN users u ON u.id=c.user_id JOIN users ru ON ru.id=r.reporter_id WHERE r.status='open' ORDER BY r.id DESC LIMIT 100`).all();
  res.json({reports:rows});
});
app.patch('/api/moderation/reports/:id',auth,(req,res)=>{
  if(req.user.role!=='teacher')return res.status(403).json({error:'Решать жалобы могут только учителя-модераторы.'});
  const id=Number(req.params.id),action=String(req.body?.action||'');
  const report=db.prepare('SELECT id,message_id,status FROM campus_chat_reports WHERE id=?').get(id);
  if(!report||report.status!=='open')return res.status(404).json({error:'Открытая жалоба не найдена.'});
  if(!['hide','dismiss'].includes(action))return res.status(400).json({error:'Выбери hide или dismiss.'});
  const now=new Date().toISOString();
  if(action==='hide')db.prepare("UPDATE campus_chat SET moderation_status='hidden' WHERE id=?").run(report.message_id);
  db.prepare("UPDATE campus_chat_reports SET status='resolved',reviewed_by=?,reviewed_at=? WHERE id=?").run(req.user.id,now,id);
  res.json({ok:true,action});
});
app.get('/api/campus/events', auth, (_req,res) => {
  const events=db.prepare('SELECT id,title,description,starts_at FROM campus_events ORDER BY starts_at ASC LIMIT 30').all();
  res.json({events});
});
app.post('/api/campus/events', auth, (req,res) => {
  if(req.user.role!=='teacher') return res.status(403).json({error:'Создавать мероприятия может только учитель.'});
  const title=String(req.body?.title||'').trim().slice(0,70), description=String(req.body?.description||'').trim().slice(0,240), startsAt=String(req.body?.starts_at||'');
  if(!title || !description || !Number.isFinite(Date.parse(startsAt))) return res.status(400).json({error:'Заполни название, описание и корректную дату.'});
  const result=db.prepare('INSERT INTO campus_events(title,description,starts_at,created_by) VALUES(?,?,?,?)').run(title,description,new Date(startsAt).toISOString(),req.user.id);
  res.json({ok:true,id:Number(result.lastInsertRowid)});
});

// SCHOOL AI 18.0: privacy-conscious campus presence and daily quests (retained).
const campusZones18 = new Set(['hall','math','bio','library','art']);
app.post('/api/campus/presence', auth, (req,res) => {
  const zone=String(req.body?.zone||'hall'); const avatar=String(req.body?.avatar||'🧑‍🎓').slice(0,8);
  if(!campusZones18.has(zone)) return res.status(400).json({error:'Неизвестная зона кампуса.'});
  db.prepare(`INSERT INTO campus_presence(user_id,zone,avatar,updated_at) VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET zone=excluded.zone,avatar=excluded.avatar,updated_at=excluded.updated_at`).run(req.user.id,zone,avatar,Date.now());
  res.json({ok:true});
});
app.get('/api/campus/presence', auth, (_req,res) => {
  const rows=db.prepare(`SELECT u.username,p.zone,p.avatar FROM campus_presence p JOIN users u ON u.id=p.user_id WHERE p.updated_at>? ORDER BY p.updated_at DESC LIMIT 40`).all(Date.now()-60_000);
  res.json({players:rows});
});
app.get('/api/campus/quests', auth, (req,res) => {
  const day=new Date().toISOString().slice(0,10);
  const completed=db.prepare('SELECT quest_key FROM campus_quest_daily WHERE user_id=? AND quest_day=?').all(req.user.id,day).map(x=>x.quest_key);
  res.json({day,completed,quests:[{key:'visit',title:'Посети школьный кампус',points:10},{key:'learn',title:'Изучи одну учебную зону',points:15},{key:'team',title:'Помоги команде: отправь полезное сообщение в чат класса',points:20}]});
});
app.post('/api/campus/quests/:key/complete', auth, (req,res) => {
  const allowed={visit:10,learn:15,team:20}; const key=req.params.key;
  if(!Object.hasOwn(allowed,key)) return res.status(400).json({error:'Неизвестное задание.'});
  if(key==='team'){const mine=db.prepare('SELECT zone FROM campus_presence WHERE user_id=? AND updated_at>?').get(req.user.id,Date.now()-60_000);if(!mine)return res.status(409).json({error:'Сначала войди в кампус.'});const count=db.prepare('SELECT COUNT(*) AS n FROM campus_presence WHERE zone=? AND updated_at>?').get(mine.zone,Date.now()-60_000).n;if(count<2)return res.status(409).json({error:'Для командного задания нужен ещё хотя бы один активный участник в этой зоне.'});}
  const day=new Date().toISOString().slice(0,10);
  try { db.prepare('INSERT INTO campus_quest_daily(user_id,quest_day,quest_key,completed_at) VALUES(?,?,?,?)').run(req.user.id,day,key,new Date().toISOString()); }
  catch { return res.status(409).json({error:'Это задание уже выполнено сегодня.'}); }
  db.prepare(`INSERT INTO campus_points(user_id,points,updated_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET points=points+excluded.points,updated_at=excluded.updated_at`).run(req.user.id,allowed[key],new Date().toISOString());
  res.json({ok:true,points:allowed[key]});
});
app.get('/api/campus/leaderboard', auth, (_req,res) => {
  const rows=db.prepare(`SELECT u.username,p.points FROM campus_points p JOIN users u ON u.id=p.user_id ORDER BY p.points DESC,u.username ASC LIMIT 10`).all();
  res.json({leaders:rows});
});


// SCHOOL AI 27.0 — school portal: director/teacher/student workspaces.
function schoolMember(schoolId,userId){return db.prepare('SELECT member_role FROM school_members WHERE school_id=? AND user_id=?').get(schoolId,userId);}
function schoolCanManage(schoolId,userId){const m=schoolMember(schoolId,userId);return Boolean(m&&(m.member_role==='manager'||m.member_role==='teacher'));}
function schoolIsManager(schoolId,userId){return schoolMember(schoolId,userId)?.member_role==='manager';}
function validSchoolClass(schoolId,classId){return db.prepare('SELECT id,title FROM classes WHERE id=? AND school_id=?').get(classId,schoolId);}
app.get('/api/portal/me',auth,(req,res)=>{
 const schools=db.prepare(`SELECT s.id,s.name,s.school_type,s.plan_key,s.status,m.member_role FROM school_members m JOIN schools s ON s.id=m.school_id WHERE m.user_id=? ORDER BY s.name`).all(req.user.id);
 res.json({user:req.user,schools});
});
app.get('/api/portal/schools/:id/dashboard',auth,(req,res)=>{
 const id=Number(req.params.id),member=schoolMember(id,req.user.id),school=db.prepare('SELECT id,name,school_type,plan_key,status FROM schools WHERE id=?').get(id);
 if(!school||!member)return res.status(404).json({error:'Школа не найдена или у тебя нет доступа.'});
 const manager=member.member_role==='manager',staff=manager||member.member_role==='teacher';
 const counts={members:Number(db.prepare('SELECT COUNT(*) n FROM school_members WHERE school_id=?').get(id).n),students:Number(db.prepare("SELECT COUNT(*) n FROM school_members m JOIN users u ON u.id=m.user_id WHERE m.school_id=? AND u.role='student'").get(id).n),teachers:Number(db.prepare("SELECT COUNT(*) n FROM school_members m JOIN users u ON u.id=m.user_id WHERE m.school_id=? AND u.role='teacher'").get(id).n),classes:Number(db.prepare('SELECT COUNT(*) n FROM classes WHERE school_id=?').get(id).n),grades:Number(db.prepare('SELECT COUNT(*) n FROM school_grades WHERE school_id=?').get(id).n)};
 const classes=db.prepare('SELECT id,title,created_at FROM classes WHERE school_id=? ORDER BY title').all(id);
 const announcements=db.prepare('SELECT a.id,a.title,a.body,a.created_at,u.username AS author FROM school_announcements a LEFT JOIN users u ON u.id=a.author_id WHERE a.school_id=? ORDER BY a.id DESC LIMIT 20').all(id);
 const grades=staff?db.prepare(`SELECT g.id,g.subject,g.grade,g.comment,g.created_at,u.username AS student,c.title AS classTitle FROM school_grades g JOIN users u ON u.id=g.student_id LEFT JOIN classes c ON c.id=g.class_id WHERE g.school_id=? ORDER BY g.id DESC LIMIT 30`).all(id):db.prepare(`SELECT g.id,g.subject,g.grade,g.comment,g.created_at,c.title AS classTitle FROM school_grades g LEFT JOIN classes c ON c.id=g.class_id WHERE g.school_id=? AND g.student_id=? ORDER BY g.id DESC LIMIT 30`).all(id,req.user.id);
 const attendance=staff?db.prepare("SELECT COUNT(*) n FROM school_attendance WHERE school_id=? AND attendance_date=? AND status='present'").get(id,new Date().toISOString().slice(0,10)).n:null;
 const schedule=staff?db.prepare(`SELECT cs.id,cs.weekday,cs.lesson_time,cs.title,c.title AS classTitle FROM class_schedule cs JOIN classes c ON c.id=cs.class_id WHERE c.school_id=? ORDER BY cs.weekday,cs.lesson_time LIMIT 100`).all(id):db.prepare(`SELECT cs.id,cs.weekday,cs.lesson_time,cs.title,c.title AS classTitle FROM class_schedule cs JOIN classes c ON c.id=cs.class_id JOIN memberships cm ON cm.class_id=c.id AND cm.user_id=? WHERE c.school_id=? ORDER BY cs.weekday,cs.lesson_time LIMIT 100`).all(req.user.id,id);
 res.json({school,memberRole:member.member_role,counts,classes,announcements,grades,schedule,attendanceToday:attendance});
});
app.get('/api/portal/schools/:id/students',auth,(req,res)=>{
 const id=Number(req.params.id),m=schoolMember(id,req.user.id);if(!m||!['manager','teacher'].includes(m.member_role))return res.status(403).json({error:'Список учеников доступен директору и учителю школы.'});
 const students=db.prepare(`SELECT u.id,u.username,m.member_role,m.joined_at FROM school_members m JOIN users u ON u.id=m.user_id WHERE m.school_id=? AND u.role='student' ORDER BY u.username`).all(id);res.json({students});
});
app.post('/api/portal/schools/:id/announcements',auth,(req,res)=>{
 const id=Number(req.params.id);if(!schoolCanManage(id,req.user.id))return res.status(403).json({error:'Объявления может публиковать только директор или учитель школы.'});
 const title=String(req.body?.title||'').trim(),body=String(req.body?.body||'').trim();if(title.length<3||title.length>100||body.length<3||body.length>2000)return res.status(400).json({error:'Название: 3–100 символов, текст: 3–2000 символов.'});
 const now=new Date().toISOString(),r=db.prepare('INSERT INTO school_announcements(school_id,author_id,title,body,created_at) VALUES(?,?,?,?,?)').run(id,req.user.id,title,body,now);res.status(201).json({ok:true,id:Number(r.lastInsertRowid)});
});
app.post('/api/portal/schools/:id/schedule',auth,(req,res)=>{
 const id=Number(req.params.id),classId=Number(req.body?.classId);if(!schoolCanManage(id,req.user.id))return res.status(403).json({error:'Расписание может менять директор или учитель школы.'});if(!validSchoolClass(id,classId))return res.status(404).json({error:'Класс не найден в этой школе.'});
 const weekday=String(req.body?.weekday||''),time=String(req.body?.time||''),title=String(req.body?.title||'').trim();if(!['Понедельник','Вторник','Среда','Четверг','Пятница','Суббота'].includes(weekday)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)||title.length<2||title.length>80)return res.status(400).json({error:'Проверь день, время и название урока.'});
 const now=new Date().toISOString();const r=db.prepare('INSERT INTO class_schedule(class_id,creator_id,weekday,lesson_time,title,created_at) VALUES(?,?,?,?,?,?)').run(classId,req.user.id,weekday,time,title,now);res.status(201).json({ok:true,id:Number(r.lastInsertRowid)});
});
app.post('/api/portal/schools/:id/grades',auth,(req,res)=>{
 const id=Number(req.params.id),classId=Number(req.body?.classId),studentId=Number(req.body?.studentId),subject=String(req.body?.subject||'').trim(),grade=Number(req.body?.grade),comment=String(req.body?.comment||'').trim();
 if(!schoolCanManage(id,req.user.id))return res.status(403).json({error:'Оценки может выставлять директор или учитель школы.'});if(!validSchoolClass(id,classId))return res.status(404).json({error:'Класс не найден в этой школе.'});
 const student=db.prepare("SELECT u.id FROM users u JOIN school_members m ON m.user_id=u.id WHERE u.id=? AND m.school_id=? AND u.role='student'").get(studentId,id);if(!student)return res.status(404).json({error:'Ученик не найден среди участников школы.'});
 if(subject.length<2||subject.length>80||!Number.isInteger(grade)||grade<1||grade>10||comment.length>500)return res.status(400).json({error:'Предмет: 2–80 символов, оценка: 1–10, комментарий: до 500 символов.'});
 const now=new Date().toISOString();const r=db.prepare('INSERT INTO school_grades(school_id,class_id,student_id,teacher_id,subject,grade,comment,created_at) VALUES(?,?,?,?,?,?,?,?)').run(id,classId,studentId,req.user.id,subject,grade,comment,now);res.status(201).json({ok:true,id:Number(r.lastInsertRowid)});
});
app.post('/api/portal/schools/:id/attendance',auth,(req,res)=>{
 const id=Number(req.params.id),classId=Number(req.body?.classId),studentId=Number(req.body?.studentId),status=String(req.body?.status||''),date=String(req.body?.date||new Date().toISOString().slice(0,10));
 if(!schoolCanManage(id,req.user.id))return res.status(403).json({error:'Посещаемость может отмечать директор или учитель школы.'});if(!validSchoolClass(id,classId))return res.status(404).json({error:'Класс не найден в этой школе.'});
 if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!['present','absent','late','excused'].includes(status))return res.status(400).json({error:'Проверь дату и статус посещаемости.'});
 const student=db.prepare("SELECT u.id FROM users u JOIN school_members m ON m.user_id=u.id WHERE u.id=? AND m.school_id=? AND u.role='student'").get(studentId,id);if(!student)return res.status(404).json({error:'Ученик не найден в школе.'});
 db.prepare(`INSERT INTO school_attendance(school_id,class_id,student_id,marked_by,attendance_date,status,created_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(class_id,student_id,attendance_date) DO UPDATE SET status=excluded.status,marked_by=excluded.marked_by,created_at=excluded.created_at`).run(id,classId,studentId,req.user.id,date,status,new Date().toISOString());res.json({ok:true});
});
app.get('/api/portal/schools/:id/attendance',auth,(req,res)=>{
 const id=Number(req.params.id),m=schoolMember(id,req.user.id);if(!m)return res.status(404).json({error:'Нет доступа к школе.'});const date=String(req.query.date||new Date().toISOString().slice(0,10));
 if(['manager','teacher'].includes(m.member_role)){const rows=db.prepare(`SELECT a.id,a.attendance_date,a.status,u.id AS studentId,u.username,c.title AS classTitle FROM school_attendance a JOIN users u ON u.id=a.student_id JOIN classes c ON c.id=a.class_id WHERE a.school_id=? AND a.attendance_date=? ORDER BY c.title,u.username`).all(id,date);return res.json({records:rows});}
 const rows=db.prepare(`SELECT a.attendance_date,a.status,c.title AS classTitle FROM school_attendance a JOIN classes c ON c.id=a.class_id WHERE a.school_id=? AND a.student_id=? ORDER BY a.attendance_date DESC LIMIT 60`).all(id,req.user.id);res.json({records:rows});
});

// SCHOOL AI 28.0 — family portal. Guardians only see children linked by a one-time school-issued code.
const familyCodeHash = code => createHash('sha256').update(String(code)).digest('hex');
app.post('/api/family/schools/:id/invites', auth, (req,res) => {
 const schoolId=Number(req.params.id), studentId=Number(req.body?.studentId);
 const member=schoolMember(schoolId,req.user.id);
 if(!member || !['manager','teacher'].includes(member.member_role)) return res.status(403).json({error:'Создавать семейные приглашения может только директор или учитель школы.'});
 const student=db.prepare("SELECT u.id FROM users u JOIN school_members m ON m.user_id=u.id WHERE u.id=? AND m.school_id=? AND u.role='student'").get(studentId,schoolId);
 if(!student) return res.status(404).json({error:'Ученик не найден в этой школе.'});
 const code=randomBytes(9).toString('base64url').toUpperCase().replace(/[^A-Z0-9]/g,'').slice(0,12);
 const now=new Date(), expires=new Date(now.getTime()+7*24*60*60*1000).toISOString();
 db.prepare('INSERT INTO family_invites(code_hash,school_id,student_id,created_by,expires_at,created_at) VALUES(?,?,?,?,?,?)').run(familyCodeHash(code),schoolId,studentId,req.user.id,expires,now.toISOString());
 res.status(201).json({ok:true,code,expiresAt:expires,studentId});
});
app.post('/api/family/redeem', auth, (req,res) => {
 const code=String(req.body?.code||'').trim().toUpperCase();
 if(!/^[A-Z0-9]{8,16}$/.test(code)) return res.status(400).json({error:'Проверь код приглашения.'});
 const invite=db.prepare('SELECT * FROM family_invites WHERE code_hash=?').get(familyCodeHash(code));
 if(!invite || invite.used_at || Date.parse(invite.expires_at)<Date.now()) return res.status(400).json({error:'Код недействителен, уже использован или истёк.'});
 if(invite.student_id===req.user.id) return res.status(400).json({error:'Нельзя привязать собственный аккаунт как родителя.'});
 const alreadyStaff=db.prepare("SELECT 1 FROM school_members WHERE school_id=? AND user_id=? AND member_role IN ('manager','teacher')").get(invite.school_id,req.user.id);
 if(alreadyStaff) return res.status(403).json({error:'Учётная запись сотрудника школы не может использовать семейное приглашение.'});
 const now=new Date().toISOString();
 const tx=db.transaction(()=>{
  const fresh=db.prepare('SELECT used_at,expires_at FROM family_invites WHERE id=?').get(invite.id);
  if(!fresh || fresh.used_at || Date.parse(fresh.expires_at)<Date.now()) throw new Error('Код уже использован или истёк.');
  db.prepare('INSERT OR IGNORE INTO family_links(school_id,guardian_id,student_id,created_at) VALUES(?,?,?,?)').run(invite.school_id,req.user.id,invite.student_id,now);
  db.prepare('UPDATE family_invites SET used_at=? WHERE id=? AND used_at IS NULL').run(now,invite.id);
 });
 try{tx();}catch(e){return res.status(409).json({error:e.message||'Не удалось применить приглашение.'});}
 res.json({ok:true,message:'Ребёнок добавлен в семейный кабинет.'});
});
app.get('/api/family/children', auth, (req,res) => {
 const children=db.prepare(`SELECT l.id AS linkId,l.school_id AS schoolId,l.student_id AS studentId,u.username AS studentName,s.name AS schoolName,l.created_at AS linkedAt FROM family_links l JOIN users u ON u.id=l.student_id JOIN schools s ON s.id=l.school_id WHERE l.guardian_id=? ORDER BY s.name,u.username`).all(req.user.id);
 res.json({children});
});
app.get('/api/family/children/:studentId', auth, (req,res) => {
 const studentId=Number(req.params.studentId);
 const link=db.prepare(`SELECT l.school_id,s.name AS schoolName,u.username AS studentName FROM family_links l JOIN schools s ON s.id=l.school_id JOIN users u ON u.id=l.student_id WHERE l.guardian_id=? AND l.student_id=?`).get(req.user.id,studentId);
 if(!link) return res.status(404).json({error:'У тебя нет доступа к этому ученику.'});
 const grades=db.prepare('SELECT subject,grade,comment,created_at FROM school_grades WHERE school_id=? AND student_id=? ORDER BY id DESC LIMIT 50').all(link.school_id,studentId);
 const attendance=db.prepare('SELECT attendance_date,status,c.title AS classTitle FROM school_attendance a JOIN classes c ON c.id=a.class_id WHERE a.school_id=? AND a.student_id=? ORDER BY attendance_date DESC LIMIT 60').all(link.school_id,studentId);
 const announcements=db.prepare('SELECT title,body,created_at FROM school_announcements WHERE school_id=? ORDER BY id DESC LIMIT 20').all(link.school_id);
 const schedule=db.prepare(`SELECT cs.weekday,cs.lesson_time,cs.title,c.title AS classTitle FROM class_schedule cs JOIN classes c ON c.id=cs.class_id JOIN memberships cm ON cm.class_id=c.id AND cm.user_id=? WHERE c.school_id=? ORDER BY CASE cs.weekday WHEN 'Понедельник' THEN 1 WHEN 'Вторник' THEN 2 WHEN 'Среда' THEN 3 WHEN 'Четверг' THEN 4 WHEN 'Пятница' THEN 5 ELSE 6 END,cs.lesson_time LIMIT 60`).all(studentId,link.school_id);
 res.json({student:{id:studentId,username:link.studentName},schoolName:link.schoolName,grades,attendance,announcements,schedule});
});
app.delete('/api/family/links/:id', auth, (req,res) => {
 const id=Number(req.params.id), link=db.prepare('SELECT id FROM family_links WHERE id=? AND guardian_id=?').get(id,req.user.id);
 if(!link) return res.status(404).json({error:'Связь не найдена.'});
 db.prepare('DELETE FROM family_links WHERE id=?').run(id);res.json({ok:true});
});

app.use(express.static(publicDir, { extensions: ['html'], dotfiles: 'deny', index: 'index.html' }));

// School AI 29.0 — role-aware AI assistants. Only aggregate school data is sent to the model.
function aiUnavailable(res){return res.status(503).json({error:'AI сейчас недоступен: проверь OPENAI_API_KEY на сервере.',code:'AI_NOT_CONFIGURED'});}
async function runSchoolAssistant(req,res,mode){
 if(!client)return aiUnavailable(res);
 const {question=''}=req.body||{};
 if(typeof question!=='string'||question.trim().length<2||question.length>2500)return res.status(400).json({error:'Напиши вопрос от 2 до 2500 символов.'});
 let rolePrompt='', stats={};
 if(mode==='student'){
  const p=db.prepare('SELECT payload FROM progress WHERE user_id=?').get(req.user.id);
  const memory=db.prepare('SELECT topics_json,goals FROM learning_memory WHERE user_id=?').get(req.user.id);let remembered=[];try{remembered=memory?JSON.parse(memory.topics_json):[]}catch{};stats={progressSaved:Boolean(p),accountRole:req.user.role,learningTopics:remembered.slice(0,30),learningGoals:memory?.goals||''};
  rolePrompt='Ты персональный учебный наставник ученика. Объясняй понятным русским языком, помогай составлять реалистичный план, не делай домашнюю работу вместо ученика.';
 } else if(mode==='teacher'){
  if(req.user.role!=='teacher')return res.status(403).json({error:'Инструмент доступен учителям.'});
  const classes=db.prepare('SELECT id,title FROM classes WHERE owner_id=? ORDER BY id DESC LIMIT 20').all(req.user.id);
  const ids=classes.map(c=>c.id); let count=0;
  if(ids.length)count=db.prepare(`SELECT COUNT(*) n FROM assignments WHERE teacher_id=?`).get(req.user.id).n;
  stats={classCount:classes.length,assignmentCount:count,classNames:classes.map(c=>c.title)};
  rolePrompt='Ты AI-помощник учителя. Помогай составлять планы уроков, критерии оценивания, безопасные задания и объяснения. Не выставляй оценки и не делай выводов о конкретных детях.';
 } else {
  const schools=db.prepare(`SELECT s.id,s.name,m.member_role FROM school_members m JOIN schools s ON s.id=m.school_id WHERE m.user_id=?`).all(req.user.id);
  const managed=schools.filter(x=>x.member_role==='manager');
  if(!managed.length)return res.status(403).json({error:'Аналитика директора доступна менеджерам школы.'});
  const totals=managed.map(sc=>({school:sc.name,students:Number(db.prepare("SELECT COUNT(*) n FROM school_members m JOIN users u ON u.id=m.user_id WHERE m.school_id=? AND u.role='student'").get(sc.id).n),teachers:Number(db.prepare("SELECT COUNT(*) n FROM school_members m JOIN users u ON u.id=m.user_id WHERE m.school_id=? AND u.role='teacher'").get(sc.id).n),grades:Number(db.prepare('SELECT COUNT(*) n FROM school_grades WHERE school_id=?').get(sc.id).n)}));
  stats={schools:totals};
  rolePrompt='Ты AI-аналитик директора школы. Анализируй только агрегированные показатели, предлагай организационные улучшения. Не делай выводов о способностях конкретных учеников и не придумывай отсутствующие данные.';
 }
 try{
  const response=await client.responses.create({model:MODEL,input:[{role:'system',content:[{type:'input_text',text:rolePrompt+' Отвечай по-русски, структурировано и безопасно. Отмечай ограничения данных.'}]},{role:'user',content:[{type:'input_text',text:`Контекст (агрегированные данные): ${JSON.stringify(stats)}\nЗапрос: ${question.trim()}`}]}],max_output_tokens:1000});
  const answer=response.output_text?.trim(); if(!answer)return res.status(502).json({error:'AI не вернул ответ.'});
  res.json({answer,mode,generatedAt:new Date().toISOString(),dataScope:'Минимальный контекст; персональные данные учеников не передавались.'});
 }catch(e){console.error('School AI assistant error:',e.message);res.status(502).json({error:'Не удалось получить ответ AI. Попробуй позже.'});}
}
app.post('/api/ai/mentor',auth,express.json(),(req,res)=>runSchoolAssistant(req,res,'student'));
app.post('/api/ai/teacher',auth,express.json(),(req,res)=>runSchoolAssistant(req,res,'teacher'));
app.post('/api/ai/director',auth,express.json(),(req,res)=>runSchoolAssistant(req,res,'director'));

// School AI 40.0 — school-wide course catalogue and enrollment.
db.exec(`CREATE TABLE IF NOT EXISTS school_courses (
 id INTEGER PRIMARY KEY, school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
 creator_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 title TEXT NOT NULL, subject TEXT NOT NULL, description TEXT NOT NULL,
 modules_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'published' CHECK(status IN ('draft','published')),
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS school_course_enrollments (
 course_id INTEGER NOT NULL REFERENCES school_courses(id) ON DELETE CASCADE,
 user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 enrolled_at TEXT NOT NULL, completed_at TEXT, PRIMARY KEY(course_id,user_id));
CREATE INDEX IF NOT EXISTS idx_school_courses_school ON school_courses(school_id,status,created_at);`);
// School AI 41.0 — server-side module progress for enrolled learners.
db.exec(`CREATE TABLE IF NOT EXISTS school_course_module_progress (
 course_id INTEGER NOT NULL REFERENCES school_courses(id) ON DELETE CASCADE,
 user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 module_index INTEGER NOT NULL CHECK(module_index >= 0),
 completed_at TEXT NOT NULL, PRIMARY KEY(course_id,user_id,module_index));
CREATE INDEX IF NOT EXISTS idx_course_module_progress_user ON school_course_module_progress(user_id,course_id);`);
app.get('/api/school41/courses/:id/progress',auth,(req,res)=>{
 const id=Number(req.params.id),course=db.prepare('SELECT id,school_id,modules_json FROM school_courses WHERE id=?').get(id);
 if(!course||!courseSchoolRole(course.school_id,req.user.id))return res.status(404).json({error:'Курс не найден.'});
 const enrollment=db.prepare('SELECT completed_at FROM school_course_enrollments WHERE course_id=? AND user_id=?').get(id,req.user.id);
 if(!enrollment)return res.status(403).json({error:'Сначала запишись на курс.'});
 const modules=JSON.parse(course.modules_json),rows=db.prepare('SELECT module_index,completed_at FROM school_course_module_progress WHERE course_id=? AND user_id=?').all(id,req.user.id);
 const done=new Set(rows.map(x=>x.module_index));res.json({courseId:id,total:modules.length,completed:done.size,completedModules:[...done],percent:modules.length?Math.round(done.size/modules.length*100):0,courseCompleted:Boolean(enrollment.completed_at)});
});
app.get('/api/school41/schools/:id/championship',auth,(req,res)=>{
 const schoolId=Number(req.params.id);if(!courseSchoolRole(schoolId,req.user.id))return res.status(403).json({error:'Таблица доступна только участникам школы.'});
 const rows=db.prepare(`SELECT u.id,u.username,COUNT(DISTINCT p.course_id || ':' || p.module_index) AS points,COUNT(DISTINCT CASE WHEN e.completed_at IS NOT NULL THEN e.course_id END) AS completedCourses
 FROM school_members m JOIN users u ON u.id=m.user_id
 LEFT JOIN school_course_module_progress p ON p.user_id=u.id AND p.course_id IN (SELECT id FROM school_courses WHERE school_id=?)
 LEFT JOIN school_course_enrollments e ON e.user_id=u.id AND e.course_id IN (SELECT id FROM school_courses WHERE school_id=?)
 WHERE m.school_id=? GROUP BY u.id,u.username ORDER BY points DESC,completedCourses DESC,u.username COLLATE NOCASE LIMIT 20`).all(schoolId,schoolId,schoolId);
 res.json({schoolId,leaders:rows.map((r,i)=>({place:i+1,username:r.username,points:Number(r.points),completedCourses:Number(r.completedCourses)})),note:'Очки считаются по завершённым модулям курсов этой школы; оценки и личные заметки не используются.'});
});
app.post('/api/school41/courses/:id/modules/:index/complete',auth,express.json(),(req,res)=>{
 const id=Number(req.params.id),index=Number(req.params.index),course=db.prepare('SELECT id,school_id,modules_json FROM school_courses WHERE id=?').get(id);
 if(!course||!courseSchoolRole(course.school_id,req.user.id))return res.status(404).json({error:'Курс не найден.'});
 const enrollment=db.prepare('SELECT course_id FROM school_course_enrollments WHERE course_id=? AND user_id=?').get(id,req.user.id);
 if(!enrollment)return res.status(403).json({error:'Сначала запишись на курс.'});
 const modules=JSON.parse(course.modules_json);if(!Number.isInteger(index)||index<0||index>=modules.length)return res.status(400).json({error:'Такого модуля нет.'});
 db.prepare('INSERT OR IGNORE INTO school_course_module_progress(course_id,user_id,module_index,completed_at) VALUES(?,?,?,?)').run(id,req.user.id,index,new Date().toISOString());
 const completed=db.prepare('SELECT COUNT(*) AS n FROM school_course_module_progress WHERE course_id=? AND user_id=?').get(id,req.user.id).n;
 if(completed>=modules.length)db.prepare('UPDATE school_course_enrollments SET completed_at=COALESCE(completed_at,?) WHERE course_id=? AND user_id=?').run(new Date().toISOString(),id,req.user.id);
 res.json({ok:true,completed,total:modules.length,percent:Math.round(completed/modules.length*100),courseCompleted:completed>=modules.length});
});
function courseSchoolRole(schoolId,userId){return db.prepare("SELECT member_role FROM school_members WHERE school_id=? AND user_id=?").get(schoolId,userId);}
app.get('/api/school40/courses',auth,(req,res)=>{
 const schoolId=Number(req.query.schoolId); if(!schoolId||!courseSchoolRole(schoolId,req.user.id))return res.status(403).json({error:'Выбери школу, участником которой ты являешься.'});
 const courses=db.prepare(`SELECT c.id,c.title,c.subject,c.description,c.modules_json,c.status,c.created_at,u.username AS creator,
 (SELECT COUNT(*) FROM school_course_enrollments e WHERE e.course_id=c.id) AS enrolled,
 EXISTS(SELECT 1 FROM school_course_enrollments e WHERE e.course_id=c.id AND e.user_id=?) AS is_enrolled
 FROM school_courses c JOIN users u ON u.id=c.creator_id WHERE c.school_id=? AND (c.status='published' OR c.creator_id=?) ORDER BY c.created_at DESC`).all(req.user.id,schoolId,req.user.id);
 res.json({courses:courses.map(c=>({...c,modules:JSON.parse(c.modules_json)}))});
});
app.post('/api/school40/courses',auth,express.json(),(req,res)=>{
 const schoolId=Number(req.body?.schoolId),role=courseSchoolRole(schoolId,req.user.id);
 if(!role||!['manager','teacher'].includes(role))return res.status(403).json({error:'Создавать курсы могут учителя и директора своей школы.'});
 const title=String(req.body?.title||'').trim(),subject=String(req.body?.subject||'').trim(),description=String(req.body?.description||'').trim();
 const raw=Array.isArray(req.body?.modules)?req.body.modules:[];const modules=raw.slice(0,12).map(x=>String(x).trim()).filter(x=>x.length>0&&x.length<=300);
 if(title.length<3||title.length>100||subject.length<2||subject.length>60||description.length>700||modules.length<1)return res.status(400).json({error:'Укажи название, предмет, описание до 700 символов и хотя бы один модуль (до 12).'});
 const now=new Date().toISOString(),r=db.prepare("INSERT INTO school_courses(school_id,creator_id,title,subject,description,modules_json,status,created_at,updated_at) VALUES(?,?,?,?,?,?,'published',?,?)").run(schoolId,req.user.id,title,subject,description,JSON.stringify(modules),now,now);
 res.status(201).json({ok:true,id:Number(r.lastInsertRowid)});
});
app.post('/api/school40/courses/:id/enroll',auth,(req,res)=>{
 const id=Number(req.params.id),course=db.prepare("SELECT id,school_id,status FROM school_courses WHERE id=?").get(id);
 if(!course||course.status!=='published'||!courseSchoolRole(course.school_id,req.user.id))return res.status(404).json({error:'Курс не найден или недоступен.'});
 db.prepare('INSERT OR IGNORE INTO school_course_enrollments(course_id,user_id,enrolled_at) VALUES(?,?,?)').run(id,req.user.id,new Date().toISOString());res.json({ok:true});
});
app.post('/api/school40/courses/:id/complete',auth,(req,res)=>{
 const id=Number(req.params.id),course=db.prepare("SELECT id,school_id,status FROM school_courses WHERE id=?").get(id);
 if(!course||!courseSchoolRole(course.school_id,req.user.id))return res.status(404).json({error:'Курс не найден.'});
 const r=db.prepare('UPDATE school_course_enrollments SET completed_at=? WHERE course_id=? AND user_id=?').run(new Date().toISOString(),id,req.user.id);
 if(!r.changes)return res.status(403).json({error:'Сначала запишись на курс.'});res.json({ok:true});
});



// School AI 30.0 — student memory, image understanding and teacher content studio.
app.get('/api/learning-memory', auth, (req,res) => {
 const row=db.prepare('SELECT topics_json,goals,updated_at FROM learning_memory WHERE user_id=?').get(req.user.id);
 let topics=[];try{topics=row?JSON.parse(row.topics_json):[]}catch{}
 res.json({topics,goals:row?.goals||'',updatedAt:row?.updated_at||null});
});
app.put('/api/learning-memory', auth, (req,res) => {
 const topics=Array.isArray(req.body?.topics)?req.body.topics:[];
 if(topics.length>30)return res.status(400).json({error:'Можно сохранить не больше 30 тем.'});
 const clean=topics.map(x=>String(x||'').trim()).filter(x=>x&&x.length<=100).slice(0,30);
 const goals=String(req.body?.goals||'').trim();if(goals.length>600)return res.status(400).json({error:'Цель обучения слишком длинная (максимум 600 символов).'});
 const now=new Date().toISOString();db.prepare(`INSERT INTO learning_memory(user_id,topics_json,goals,updated_at) VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET topics_json=excluded.topics_json,goals=excluded.goals,updated_at=excluded.updated_at`).run(req.user.id,JSON.stringify([...new Set(clean)]),goals,now);
 res.json({ok:true,topics:[...new Set(clean)],goals,updatedAt:now});
});
// School AI 31.0 — personal practice exams and learning paths.
app.get('/api/learning/exams', auth, (req,res) => {
 const rows=db.prepare('SELECT id,topic,level,created_at FROM practice_exams WHERE user_id=? ORDER BY id DESC LIMIT 20').all(req.user.id);
 const attempts=db.prepare('SELECT exam_id,score,total,created_at FROM practice_exam_attempts WHERE user_id=? ORDER BY id DESC LIMIT 30').all(req.user.id);
 res.json({exams:rows,attempts});
});
app.post('/api/learning/exams', auth, async (req,res) => {
 if(!client)return aiUnavailable(res);
 const topic=String(req.body?.topic||'').trim(), level=String(req.body?.level||'средний');
 const count=Number(req.body?.count||8);
 if(topic.length<2||topic.length>160)return res.status(400).json({error:'Тема должна содержать 2–160 символов.'});
 if(!['начальный','средний','продвинутый'].includes(level))return res.status(400).json({error:'Выбери корректный уровень сложности.'});
 if(!Number.isInteger(count)||count<5||count>15)return res.status(400).json({error:'В контрольной должно быть от 5 до 15 вопросов.'});
 try{
  const response=await client.responses.create({model:MODEL,input:[
   {role:'system',content:[{type:'input_text',text:'Ты составляешь тренировочные школьные тесты. Возрастно-уместный русский язык, фактически точные ответы. Верни ТОЛЬКО валидный JSON без Markdown: {"questions":[{"question":"...","options":["...","...","...","..."],"correctIndex":0,"explanation":"..."}]}. Ровно указанное число вопросов. correctIndex от 0 до 3. Только один правильный ответ.'}]},
   {role:'user',content:[{type:'input_text',text:`Тема: ${topic}. Уровень: ${level}. Число вопросов: ${count}. Сделай разнообразные вопросы, не используй двусмысленные формулировки.`}]}
  ],max_output_tokens:3000});
  let raw=response.output_text?.trim()||'';raw=raw.replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,'');
  const parsed=JSON.parse(raw);const questions=parsed.questions;
  if(!Array.isArray(questions)||questions.length!==count)throw new Error('invalid questions');
  const clean=questions.map(q=>({question:String(q.question||'').slice(0,600),options:Array.isArray(q.options)?q.options.slice(0,4).map(x=>String(x).slice(0,300)):[],correctIndex:Number(q.correctIndex),explanation:String(q.explanation||'').slice(0,600)}));
  if(clean.some(q=>q.question.length<3||q.options.length!==4||q.options.some(x=>!x)||!Number.isInteger(q.correctIndex)||q.correctIndex<0||q.correctIndex>3))throw new Error('invalid question schema');
  const now=new Date().toISOString();const result=db.prepare('INSERT INTO practice_exams(user_id,topic,level,questions_json,created_at) VALUES(?,?,?,?,?)').run(req.user.id,topic,level,JSON.stringify(clean),now);
  res.json({exam:{id:Number(result.lastInsertRowid),topic,level,questions:clean.map(({question,options})=>({question,options})),createdAt:now}});
 }catch(e){console.error('Practice exam generation error:',e.message);res.status(502).json({error:'Не удалось создать корректную контрольную. Попробуй ещё раз или измени тему.'});}
});
app.post('/api/learning/exams/:id/submit', auth, (req,res) => {
 const id=Number(req.params.id);const exam=db.prepare('SELECT id,questions_json FROM practice_exams WHERE id=? AND user_id=?').get(id,req.user.id);
 if(!exam)return res.status(404).json({error:'Тренировочная контрольная не найдена.'});
 const questions=JSON.parse(exam.questions_json),answers=req.body?.answers;
 if(!Array.isArray(answers)||answers.length!==questions.length||answers.some(x=>!Number.isInteger(x)||x<0||x>3))return res.status(400).json({error:'Ответь на каждый вопрос, выбрав один вариант.'});
 const details=questions.map((q,i)=>({question:q.question,selectedIndex:answers[i],correctIndex:q.correctIndex,correct:answers[i]===q.correctIndex,explanation:q.explanation}));
 const score=details.filter(x=>x.correct).length,now=new Date().toISOString();
 db.prepare('INSERT INTO practice_exam_attempts(exam_id,user_id,answers_json,score,total,created_at) VALUES(?,?,?,?,?,?)').run(id,req.user.id,JSON.stringify(answers),score,questions.length,now);
 res.json({score,total:questions.length,percent:Math.round(score/questions.length*100),details,practiceOnly:true,createdAt:now});
});
app.get('/api/learning/path', auth, (req,res) => {
 const row=db.prepare('SELECT path_text,updated_at FROM learning_paths WHERE user_id=?').get(req.user.id);
 res.json({path:row?.path_text||'',updatedAt:row?.updated_at||null});
});
app.post('/api/learning/path', auth, async (req,res) => {
 if(!client)return aiUnavailable(res);
 const goal=String(req.body?.goal||'').trim();if(goal.length<3||goal.length>500)return res.status(400).json({error:'Цель должна содержать 3–500 символов.'});
 const memory=db.prepare('SELECT topics_json,goals FROM learning_memory WHERE user_id=?').get(req.user.id);let topics=[];try{topics=memory?JSON.parse(memory.topics_json):[]}catch{}
 try{
  const response=await client.responses.create({model:MODEL,input:[{role:'system',content:[{type:'input_text',text:'Ты персональный методист школьника. Составь реалистичную персональную траекторию на 14 дней по-русски: этапы, небольшие ежедневные занятия, повторение, практику и дни отдыха. Не обещай гарантированные оценки. Не перегружай ученика.'}]},{role:'user',content:[{type:'input_text',text:`Цель ученика: ${goal}\nТемы, которые он изучает: ${topics.join(', ')||'не указаны'}\nРанее записанная цель: ${memory?.goals||'не указана'}`}]}],max_output_tokens:1800});
  const pathText=response.output_text?.trim();if(!pathText)return res.status(502).json({error:'AI не вернул учебную траекторию.'});
  const now=new Date().toISOString();db.prepare('INSERT INTO learning_paths(user_id,path_text,updated_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET path_text=excluded.path_text,updated_at=excluded.updated_at').run(req.user.id,pathText,now);res.json({path:pathText,updatedAt:now});
 }catch(e){console.error('Learning path error:',e.message);res.status(502).json({error:'Не удалось построить учебную траекторию. Попробуй позже.'});}
});

app.post('/api/ai/photo', auth, async (req,res) => {
 if(!client)return aiUnavailable(res);
 const image=String(req.body?.image||''),question=String(req.body?.question||'Объясни задание пошагово.');
 if(!/^data:image\/(png|jpeg|webp);base64,/.test(image)||image.length>7_000_000)return res.status(400).json({error:'Загрузи изображение PNG, JPG или WebP размером до 5 МБ.'});
 if(question.length>1000)return res.status(400).json({error:'Вопрос слишком длинный.'});
 try{
  const response=await client.responses.create({model:MODEL,input:[{role:'system',content:[{type:'input_text',text:'Ты внимательный учебный помощник. Прочитай задание с изображения. Объясняй на русском пошагово, показывай ход решения и проверяй результат. Если фото нечёткое или условие неразборчиво, честно попроси более чёткое фото. Не выдумывай текст задания.'}]},{role:'user',content:[{type:'input_text',text:question},{type:'input_image',image_url:image}]}],max_output_tokens:1400});
  res.json({answer:response.output_text?.trim()||'Не удалось распознать задание. Попробуй другое фото.'});
 }catch(e){console.error('AI photo error:',e.message);res.status(502).json({error:'Не удалось обработать фото. Проверь подключение AI и попробуй ещё раз.'});}
});
app.post('/api/ai/generate', auth, async (req,res) => {
 if(req.user.role!=='teacher')return res.status(403).json({error:'Генератор курсов и контрольных доступен учителям.'});
 if(!client)return aiUnavailable(res);
 const kind=String(req.body?.kind||''),topic=String(req.body?.topic||'').trim(),level=String(req.body?.level||'средний');
 if(!['course','quiz'].includes(kind))return res.status(400).json({error:'Неизвестный тип материала.'});
 if(topic.length<2||topic.length>240)return res.status(400).json({error:'Тема должна содержать 2–240 символов.'});
 const instruction=kind==='course'?'Создай структурированный мини-курс из 4–6 модулей. Для каждого дай название, цель, краткое содержание и практическое задание.':'Создай контрольную из 8 вопросов с четырьмя вариантами ответа, правильным ответом и коротким объяснением. В конце добавь ключ ответов для учителя.';
 try{const response=await client.responses.create({model:MODEL,input:[{role:'system',content:[{type:'input_text',text:'Ты методист образовательной платформы. Создавай возрастно-уместные, точные учебные материалы на русском языке. Не включай личные данные учеников. Форматируй результат с заголовками и нумерацией.'}]},{role:'user',content:[{type:'input_text',text:`Тип: ${kind}. Тема: ${topic}. Уровень: ${level}. ${instruction}`}]}],max_output_tokens:2200});res.json({content:response.output_text?.trim()||'AI не вернул материал.'});}
 catch(e){console.error('AI generation error:',e.message);res.status(502).json({error:'Не удалось создать материал. Попробуй позже.'});}
});

// SCHOOL AI 32.0 — conversational AI voice tutor. Speech recognition/synthesis run in the user's browser.
app.post('/api/ai/voice-tutor', auth, async (req,res) => {
 if(!client)return aiUnavailable(res);
 const message=String(req.body?.message||'').trim();
 const history=Array.isArray(req.body?.history)?req.body.history.slice(-8):[];
 const language=String(req.body?.language||'ru');
 if(message.length<1||message.length>1800)return res.status(400).json({error:'Сообщение должно содержать 1–1800 символов.'});
 const langs={ru:'русском',en:'английском',sv:'шведском'};
 const turns=history.filter(x=>x&&['user','assistant'].includes(x.role)&&typeof x.content==='string').map(x=>({role:x.role,content:[{type:'input_text',text:x.content.slice(0,1800)}]}));
 turns.push({role:'user',content:[{type:'input_text',text:message}]});
 try{
  const response=await client.responses.create({model:MODEL,input:[{role:'system',content:[{type:'input_text',text:`Ты голосовой школьный репетитор School AI. Отвечай на ${langs[language]||'русском'} языке. Веди естественный диалог, задавай один понятный уточняющий вопрос, если нужно. Объясняй пошагово и по возрасту школьника, помогай понять тему, а не просто выдавай готовое решение. Для опасных экспериментов не давай практических инструкций. Не проси личные данные, пароли или адрес. Если не уверен — скажи об этом.`}]},...turns],max_output_tokens:900});
  const answer=response.output_text?.trim();if(!answer)return res.status(502).json({error:'AI не вернул ответ.'});
  res.json({answer,language,generatedAt:new Date().toISOString()});
 }catch(e){console.error('Voice tutor error:',e.message);res.status(502).json({error:'Голосовой репетитор сейчас недоступен. Попробуй позже.'});}
});

// SCHOOL AI 33.0 — opt-in leaderboard and personal learning analytics.
app.get('/api/learning33/leaderboard', auth, (req,res) => {
 const pref=db.prepare('SELECT enabled,display_name FROM leaderboard_preferences WHERE user_id=?').get(req.user.id) || {enabled:0,display_name:''};
 const rows=db.prepare(`SELECT p.user_id,p.points,p.updated_at,lp.display_name
   FROM campus_points p JOIN leaderboard_preferences lp ON lp.user_id=p.user_id
   WHERE lp.enabled=1 ORDER BY p.points DESC,p.updated_at ASC LIMIT 50`).all();
 const leaderboard=rows.map((r,i)=>({rank:i+1,name:r.display_name,points:r.points}));
 res.json({enabled:!!pref.enabled,displayName:pref.display_name,leaderboard});
});
app.put('/api/learning33/leaderboard', auth, (req,res) => {
 const enabled=req.body?.enabled===true?1:0;
 let name=String(req.body?.displayName||'').trim().replace(/\s+/g,' ');
 if(enabled && (name.length<2||name.length>20||/[<>@\\/]|https?:|\d{5,}/i.test(name))) return res.status(400).json({error:'Псевдоним должен содержать 2–20 символов и не должен включать контакты, ссылки или личные данные.'});
 if(!enabled) name='';
 db.prepare(`INSERT INTO leaderboard_preferences(user_id,enabled,display_name,updated_at) VALUES(?,?,?,?)
   ON CONFLICT(user_id) DO UPDATE SET enabled=excluded.enabled,display_name=excluded.display_name,updated_at=excluded.updated_at`).run(req.user.id,enabled,name,new Date().toISOString());
 res.json({ok:true,enabled:!!enabled,displayName:name});
});
app.get('/api/learning33/analytics', auth, (req,res) => {
 const points=db.prepare('SELECT points FROM campus_points WHERE user_id=?').get(req.user.id)?.points||0;
 const exams=db.prepare(`SELECT COUNT(*) AS attempts,COALESCE(SUM(score),0) AS score,COALESCE(SUM(total),0) AS total FROM practice_exam_attempts WHERE user_id=?`).get(req.user.id);
 const recent=db.prepare(`SELECT e.topic,e.level,a.score,a.total,a.created_at FROM practice_exam_attempts a JOIN practice_exams e ON e.id=a.exam_id WHERE a.user_id=? ORDER BY a.id DESC LIMIT 10`).all(req.user.id);
 const correct=db.prepare('SELECT COUNT(*) AS n FROM lesson_attempts WHERE user_id=? AND correct=1').get(req.user.id).n;
 const lessonTotal=db.prepare('SELECT COUNT(*) AS n FROM lesson_attempts WHERE user_id=?').get(req.user.id).n;
 const average=exams.total?Math.round(exams.score/exams.total*100):null;
 res.json({points,exams:{attempts:exams.attempts,averagePercent:average,correct:exams.score,total:exams.total},lessons:{attempts:lessonTotal,correct},recent});
});

// SCHOOL AI 34.0 — persistent team learning challenges.
const TEAM_QUIZ = [
 {id:1,q:'What is the correct form? “She ___ to school every day.”',o:['go','goes','going']},
 {id:2,q:'What is 12 × 8?',o:['86','96','108']},
 {id:3,q:'Which process lets plants make glucose using light?',o:['Respiration','Photosynthesis','Evaporation']},
 {id:4,q:'Choose the past form of “write”.',o:['wrote','written','writed']},
 {id:5,q:'What is the unit of electric current?',o:['Volt','Ohm','Ampere']}
];
const TEAM_ANSWERS = {1:1,2:1,3:1,4:0,5:2};
function currentTeam(userId){return db.prepare(`SELECT t.id,t.name,t.join_code,t.owner_id FROM study_teams t JOIN study_team_members m ON m.team_id=t.id WHERE m.user_id=?`).get(userId)||null;}
app.get('/api/learning34/team',auth,(req,res)=>{
 const team=currentTeam(req.user.id); if(!team)return res.json({team:null});
 const members=db.prepare(`SELECT u.id,u.username,m.joined_at FROM study_team_members m JOIN users u ON u.id=m.user_id WHERE m.team_id=? ORDER BY m.joined_at`).all(team.id);
 const scores=db.prepare(`SELECT u.username,COALESCE(SUM(s.score),0) AS points FROM study_team_members m JOIN users u ON u.id=m.user_id LEFT JOIN study_team_scores s ON s.team_id=m.team_id AND s.user_id=m.user_id WHERE m.team_id=? GROUP BY u.id ORDER BY points DESC,u.username`).all(team.id);
 const total=db.prepare('SELECT COALESCE(SUM(score),0) AS points FROM study_team_scores WHERE team_id=?').get(team.id).points;
 res.json({team:{id:team.id,name:team.name,joinCode:team.join_code,isOwner:team.owner_id===req.user.id},members,scores,totalPoints:total});
});
app.post('/api/learning34/team',auth,(req,res)=>{
 if(currentTeam(req.user.id))return res.status(409).json({error:'Ты уже состоишь в команде. Сначала выйди из неё.'});
 const name=String(req.body?.name||'').trim().replace(/\s+/g,' ');if(name.length<2||name.length>32||/[<>]/.test(name))return res.status(400).json({error:'Название команды должно содержать 2–32 символа.'});
 let code;do{code=randomBytes(4).toString('hex').toUpperCase()}while(db.prepare('SELECT id FROM study_teams WHERE join_code=?').get(code));
 const now=new Date().toISOString();const tx=db.transaction(()=>{const info=db.prepare('INSERT INTO study_teams(name,join_code,owner_id,created_at) VALUES(?,?,?,?)').run(name,code,req.user.id,now);db.prepare('INSERT INTO study_team_members(team_id,user_id,joined_at) VALUES(?,?,?)').run(Number(info.lastInsertRowid),req.user.id,now);});tx();res.json({ok:true,joinCode:code});
});
app.post('/api/learning34/team/join',auth,(req,res)=>{
 if(currentTeam(req.user.id))return res.status(409).json({error:'Ты уже состоишь в команде.'});const code=String(req.body?.code||'').trim().toUpperCase();const team=db.prepare('SELECT id FROM study_teams WHERE join_code=?').get(code);if(!team)return res.status(404).json({error:'Команда с таким кодом не найдена.'});const count=db.prepare('SELECT COUNT(*) AS n FROM study_team_members WHERE team_id=?').get(team.id).n;if(count>=8)return res.status(409).json({error:'В команде уже максимум 8 участников.'});db.prepare('INSERT INTO study_team_members(team_id,user_id,joined_at) VALUES(?,?,?)').run(team.id,req.user.id,new Date().toISOString());res.json({ok:true});
});
app.delete('/api/learning34/team',auth,(req,res)=>{const team=currentTeam(req.user.id);if(!team)return res.status(404).json({error:'Ты пока не в команде.'});if(team.owner_id===req.user.id){db.prepare('DELETE FROM study_teams WHERE id=?').run(team.id);}else{db.prepare('DELETE FROM study_team_members WHERE team_id=? AND user_id=?').run(team.id,req.user.id);}res.json({ok:true});});
app.get('/api/learning34/quiz',auth,(req,res)=>{const team=currentTeam(req.user.id);if(!team)return res.status(403).json({error:'Сначала создай команду или вступи в неё.'});const quizKey='core-quiz-1';const done=db.prepare('SELECT score FROM study_team_scores WHERE team_id=? AND user_id=? AND quiz_key=?').get(team.id,req.user.id,quizKey);res.json({quizKey,done:!!done,score:done?.score??null,questions:TEAM_QUIZ});});
app.post('/api/learning34/quiz/submit',auth,(req,res)=>{const team=currentTeam(req.user.id);if(!team)return res.status(403).json({error:'Сначала создай команду или вступи в неё.'});const answers=req.body?.answers;if(!Array.isArray(answers)||answers.length!==TEAM_QUIZ.length||answers.some((x,i)=>!Number.isInteger(x)||x<0||x>2))return res.status(400).json({error:'Отправлены некорректные ответы.'});const quizKey='core-quiz-1';if(db.prepare('SELECT 1 FROM study_team_scores WHERE team_id=? AND user_id=? AND quiz_key=?').get(team.id,req.user.id,quizKey))return res.status(409).json({error:'Ты уже проходил эту командную тренировку.'});const score=TEAM_QUIZ.reduce((n,q,i)=>n+(answers[i]===TEAM_ANSWERS[q.id]?1:0),0);db.prepare('INSERT INTO study_team_scores(team_id,user_id,quiz_key,score,created_at) VALUES(?,?,?,?,?)').run(team.id,req.user.id,quizKey,score,new Date().toISOString());res.json({ok:true,score,total:TEAM_QUIZ.length,correct:TEAM_QUIZ.map(q=>TEAM_ANSWERS[q.id])});});


// SCHOOL AI 35.0 — membership-scoped school community.
const COMMUNITY_CHANNELS=[['general','💬 Общий'],['study','📚 Учёба'],['announcements','📢 Объявления']];
function ensureCommunityChannels(schoolId){const now=new Date().toISOString();for(const [key,title] of COMMUNITY_CHANNELS)db.prepare('INSERT INTO school_channels(school_id,channel_key,title,created_at) VALUES(?,?,?,?) ON CONFLICT(school_id,channel_key) DO NOTHING').run(schoolId,key,title,now);}
function communityAccess(schoolId,userId){const school=db.prepare("SELECT id,name,status FROM schools WHERE id=? AND status='active'").get(schoolId);const member=schoolMember(schoolId,userId);return school&&member?{school,member}:null;}
app.get('/api/community35/schools',auth,(req,res)=>{const schools=db.prepare(`SELECT s.id,s.name,m.member_role FROM school_members m JOIN schools s ON s.id=m.school_id WHERE m.user_id=? AND s.status='active' ORDER BY s.name`).all(req.user.id);res.json({schools});});
app.get('/api/community35/schools/:id/channels',auth,(req,res)=>{const id=Number(req.params.id),access=communityAccess(id,req.user.id);if(!access)return res.status(403).json({error:'Доступен только участникам этой школы.'});ensureCommunityChannels(id);const channels=db.prepare('SELECT id,channel_key,title FROM school_channels WHERE school_id=? ORDER BY id').all(id);res.json({school:access.school,memberRole:access.member.member_role,channels});});
app.get('/api/community35/channels/:id/messages',auth,(req,res)=>{const id=Number(req.params.id),channel=db.prepare('SELECT id,school_id FROM school_channels WHERE id=?').get(id);if(!channel||!communityAccess(channel.school_id,req.user.id))return res.status(404).json({error:'Канал не найден.'});const after=Math.max(0,Number(req.query.after)||0);const messages=db.prepare(`SELECT m.id,m.body,m.created_at,COALESCE(u.username,'Участник') AS username FROM school_channel_messages m LEFT JOIN users u ON u.id=m.user_id WHERE m.channel_id=? AND m.id>? ORDER BY m.id DESC LIMIT 60`).all(id,after).reverse();res.json({messages});});
app.post('/api/community35/channels/:id/messages',auth,(req,res)=>{const id=Number(req.params.id),channel=db.prepare('SELECT id,school_id,channel_key FROM school_channels WHERE id=?').get(id);if(!channel||!communityAccess(channel.school_id,req.user.id))return res.status(404).json({error:'Канал не найден.'});const body=String(req.body?.body||'').trim();if(body.length<1||body.length>500)return res.status(400).json({error:'Сообщение должно содержать 1–500 символов.'});if(/(?:https?:\/\/|www\.|\b\+?\d[\d\s()\-]{7,}\b)/i.test(body))return res.status(400).json({error:'Для безопасности школьный чат не принимает ссылки и номера телефонов.'});const last=db.prepare('SELECT created_at FROM school_channel_messages WHERE user_id=? ORDER BY id DESC LIMIT 1').get(req.user.id);if(last&&Date.now()-Date.parse(last.created_at)<2500)return res.status(429).json({error:'Подожди немного перед следующим сообщением.'});if(channel.channel_key==='announcements'&&!schoolCanManage(channel.school_id,req.user.id))return res.status(403).json({error:'Публиковать в объявлениях могут учителя и администрация школы.'});const now=new Date().toISOString();const info=db.prepare('INSERT INTO school_channel_messages(channel_id,user_id,body,created_at) VALUES(?,?,?,?)').run(id,req.user.id,body,now);res.status(201).json({ok:true,id:Number(info.lastInsertRowid),created_at:now});});
app.get('/api/community35/schools/:id/events',auth,(req,res)=>{const id=Number(req.params.id);if(!communityAccess(id,req.user.id))return res.status(403).json({error:'Доступен только участникам этой школы.'});const events=db.prepare(`SELECT e.id,e.title,e.description,e.starts_at,COALESCE(r.response,'') AS my_response,(SELECT COUNT(*) FROM school_event_rsvps x WHERE x.event_id=e.id AND x.response='going') AS going_count FROM school_events e LEFT JOIN school_event_rsvps r ON r.event_id=e.id AND r.user_id=? WHERE e.school_id=? ORDER BY e.starts_at LIMIT 100`).all(req.user.id,id);res.json({events});});
app.post('/api/community35/schools/:id/events',auth,(req,res)=>{const id=Number(req.params.id);if(!schoolCanManage(id,req.user.id))return res.status(403).json({error:'Создавать мероприятия могут учителя и администрация школы.'});const title=String(req.body?.title||'').trim(),description=String(req.body?.description||'').trim(),startsAt=String(req.body?.startsAt||'');const date=Date.parse(startsAt);if(title.length<3||title.length>80||description.length>400||!Number.isFinite(date)||date<Date.now()-60000||date>Date.now()+366*86400000)return res.status(400).json({error:'Проверь название, описание и дату мероприятия (не дальше года).'});const info=db.prepare('INSERT INTO school_events(school_id,creator_id,title,description,starts_at,created_at) VALUES(?,?,?,?,?,?)').run(id,req.user.id,title,description,new Date(date).toISOString(),new Date().toISOString());res.status(201).json({ok:true,id:Number(info.lastInsertRowid)});});
app.put('/api/community35/events/:id/rsvp',auth,(req,res)=>{const id=Number(req.params.id),event=db.prepare('SELECT id,school_id FROM school_events WHERE id=?').get(id);if(!event||!communityAccess(event.school_id,req.user.id))return res.status(404).json({error:'Мероприятие не найдено.'});const response=String(req.body?.response||'');if(!['going','maybe','not_going'].includes(response))return res.status(400).json({error:'Выбери один из вариантов участия.'});db.prepare('INSERT INTO school_event_rsvps(event_id,user_id,response,updated_at) VALUES(?,?,?,?) ON CONFLICT(event_id,user_id) DO UPDATE SET response=excluded.response,updated_at=excluded.updated_at').run(id,req.user.id,response,new Date().toISOString());res.json({ok:true,response});});

// SCHOOL AI 37.0 — profile identity and platform-wide inter-school olympiads.
const PROFILE_AVATARS = ['🚀','🦊','🐼','🐸','🦉','🐙','🐬','🦄','🐯','🐧','🤖','🌟','🎨','⚽','🎮','📚'];
app.get('/api/profile', auth, (req,res) => {
  const row=db.prepare('SELECT display_name,avatar,updated_at FROM user_profiles WHERE user_id=?').get(req.user.id);
  res.json({profile:row||{display_name:req.user.username,avatar:'🚀',updated_at:null},username:req.user.username});
});
app.put('/api/profile', auth, (req,res) => {
  const displayName=String(req.body?.displayName||'').trim();
  const avatar=String(req.body?.avatar||'');
  if(displayName.length<3||displayName.length>20||/[<>\n\r]/.test(displayName)) return res.status(400).json({error:'Отображаемое имя должно содержать 3–20 символов.'});
  if(!PROFILE_AVATARS.includes(avatar)) return res.status(400).json({error:'Выбери аватар из предложенного списка.'});
  const now=new Date().toISOString();
  db.prepare(`INSERT INTO user_profiles(user_id,display_name,avatar,updated_at) VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET display_name=excluded.display_name,avatar=excluded.avatar,updated_at=excluded.updated_at`).run(req.user.id,displayName,avatar,now);
  res.json({ok:true,profile:{display_name:displayName,avatar,updated_at:now}});
});
function validateOlympiadQuestions(raw){
  if(!Array.isArray(raw)||raw.length<3||raw.length>20)return null;
  const out=[];
  for(const q of raw){
    if(!q||typeof q.prompt!=='string'||q.prompt.trim().length<5||q.prompt.length>500||!Array.isArray(q.options)||q.options.length<2||q.options.length>5||q.options.some(x=>typeof x!=='string'||!x.trim()||x.length>180)||!Number.isInteger(q.correctIndex)||q.correctIndex<0||q.correctIndex>=q.options.length)return null;
    out.push({prompt:q.prompt.trim(),options:q.options.map(x=>x.trim()),correctIndex:q.correctIndex});
  }
  return out;
}
app.get('/api/interschool/olympiads',auth,(req,res)=>{
  const now=new Date().toISOString();
  const rows=db.prepare(`SELECT o.id,o.title,o.subject,o.description,o.season,o.opens_at,o.closes_at,o.created_at,u.username AS organizer,
    (SELECT COUNT(*) FROM interschool_olympiad_attempts a WHERE a.olympiad_id=o.id) AS participants,
    a.score AS my_score,a.total AS my_total
    FROM interschool_olympiads o JOIN users u ON u.id=o.creator_id
    LEFT JOIN interschool_olympiad_attempts a ON a.olympiad_id=o.id AND a.user_id=?
    WHERE o.active=1 AND (o.opens_at IS NULL OR o.opens_at<=?) AND (o.closes_at IS NULL OR o.closes_at>=?) ORDER BY o.id DESC LIMIT 100`).all(req.user.id,now,now);
  res.json({olympiads:rows});
});
app.post('/api/interschool/olympiads',auth,(req,res)=>{
  if(req.user.role!=='teacher')return res.status(403).json({error:'Создавать межшкольные олимпиады может только аккаунт учителя.'});
  const title=String(req.body?.title||'').trim(),subject=String(req.body?.subject||'').trim(),description=String(req.body?.description||'').trim(),season=String(req.body?.season||'Открытый сезон').trim();
  const questions=validateOlympiadQuestions(req.body?.questions);
  const opensAt=req.body?.opensAt?new Date(req.body.opensAt):null,closesAt=req.body?.closesAt?new Date(req.body.closesAt):null;
  if(title.length<3||title.length>100||subject.length<2||subject.length>60||description.length>500||season.length<2||season.length>50||!questions)return res.status(400).json({error:'Проверь название, предмет, описание и вопросы (от 3 до 20).'});
  if((opensAt&&!Number.isFinite(opensAt.getTime()))||(closesAt&&!Number.isFinite(closesAt.getTime()))||(opensAt&&closesAt&&closesAt<=opensAt))return res.status(400).json({error:'Проверь даты начала и окончания.'});
  const r=db.prepare('INSERT INTO interschool_olympiads(creator_id,title,subject,description,questions_json,opens_at,closes_at,created_at,season) VALUES(?,?,?,?,?,?,?,?,?)').run(req.user.id,title,subject,description,JSON.stringify(questions),opensAt?.toISOString()||null,closesAt?.toISOString()||null,new Date().toISOString(),season);
  res.status(201).json({ok:true,id:Number(r.lastInsertRowid)});
});
app.get('/api/interschool/olympiads/:id',auth,(req,res)=>{
  const id=Number(req.params.id),o=db.prepare('SELECT id,title,subject,description,opens_at,closes_at,questions_json FROM interschool_olympiads WHERE id=? AND active=1').get(id);
  if(!o)return res.status(404).json({error:'Олимпиада не найдена или завершена.'});
  const now=new Date().toISOString();if(o.opens_at&&o.opens_at>now||o.closes_at&&o.closes_at<now)return res.status(403).json({error:'Сейчас олимпиада недоступна.'});
  const prior=db.prepare('SELECT score,total,submitted_at FROM interschool_olympiad_attempts WHERE olympiad_id=? AND user_id=?').get(id,req.user.id);
  const questions=JSON.parse(o.questions_json).map((q,i)=>({id:i+1,prompt:q.prompt,options:q.options}));
  res.json({olympiad:{id:o.id,title:o.title,subject:o.subject,description:o.description,questions,attempted:Boolean(prior),result:prior||null}});
});
app.post('/api/interschool/olympiads/:id/submit',auth,(req,res)=>{
  if(req.user.role!=='student')return res.status(403).json({error:'Участвовать в олимпиаде можно из ученического аккаунта.'});
  const id=Number(req.params.id),o=db.prepare('SELECT id,questions_json,opens_at,closes_at,active FROM interschool_olympiads WHERE id=?').get(id);
  if(!o||!o.active)return res.status(404).json({error:'Олимпиада не найдена.'});
  const now=new Date().toISOString();if(o.opens_at&&o.opens_at>now||o.closes_at&&o.closes_at<now)return res.status(403).json({error:'Время участия завершено или ещё не наступило.'});
  if(db.prepare('SELECT 1 FROM interschool_olympiad_attempts WHERE olympiad_id=? AND user_id=?').get(id,req.user.id))return res.status(409).json({error:'Попытка уже сохранена. Повторно пройти олимпиаду нельзя.'});
  const questions=JSON.parse(o.questions_json),answers=req.body?.answers;
  if(!Array.isArray(answers)||answers.length!==questions.length||answers.some((x,i)=>!Number.isInteger(x)||x<0||x>=questions[i].options.length))return res.status(400).json({error:'Ответь на каждый вопрос, выбрав один вариант.'});
  const score=questions.reduce((n,q,i)=>n+(q.correctIndex===answers[i]?1:0),0);
  db.prepare('INSERT INTO interschool_olympiad_attempts(olympiad_id,user_id,answers_json,score,total,submitted_at) VALUES(?,?,?,?,?,?)').run(id,req.user.id,JSON.stringify(answers),score,questions.length,now);
  res.status(201).json({ok:true,score,total:questions.length});
});
app.get('/api/interschool/olympiads/:id/leaderboard',auth,(req,res)=>{
  const id=Number(req.params.id);if(!db.prepare('SELECT id FROM interschool_olympiads WHERE id=? AND active=1').get(id))return res.status(404).json({error:'Олимпиада не найдена.'});
  const rows=db.prepare(`SELECT COALESCE(NULLIF(p.display_name,''),'Ученик') AS display_name,p.avatar,a.score,a.total,a.submitted_at FROM interschool_olympiad_attempts a LEFT JOIN user_profiles p ON p.user_id=a.user_id WHERE a.olympiad_id=? ORDER BY a.score DESC,a.submitted_at ASC LIMIT 100`).all(id);
  res.json({leaderboard:rows});
});


// SCHOOL AI 39.0 — director insights, learning milestones, certificates and mentor journal.
db.exec(`CREATE TABLE IF NOT EXISTS mentor_journal (
 id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 topic TEXT NOT NULL, note TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mentor_journal_user ON mentor_journal(user_id,id DESC);
CREATE TABLE IF NOT EXISTS learning_certificates (
 id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 source_type TEXT NOT NULL, source_id INTEGER NOT NULL, title TEXT NOT NULL,
 score INTEGER NOT NULL, total INTEGER NOT NULL, issued_at TEXT NOT NULL,
 UNIQUE(user_id,source_type,source_id)
);`);

app.get('/api/learning39/journal',auth,(req,res)=>{
 const entries=db.prepare('SELECT id,topic,note,created_at FROM mentor_journal WHERE user_id=? ORDER BY id DESC LIMIT 40').all(req.user.id);
 res.json({entries});
});
app.post('/api/learning39/journal',auth,(req,res)=>{
 const topic=String(req.body?.topic||'').trim(),note=String(req.body?.note||'').trim();
 if(topic.length<2||topic.length>100||note.length<3||note.length>700)return res.status(400).json({error:'Тема: 2–100 символов, заметка: 3–700 символов.'});
 const now=new Date().toISOString(),r=db.prepare('INSERT INTO mentor_journal(user_id,topic,note,created_at) VALUES(?,?,?,?)').run(req.user.id,topic,note,now);
 res.status(201).json({ok:true,id:Number(r.lastInsertRowid),created_at:now});
});
app.delete('/api/learning39/journal/:id',auth,(req,res)=>{
 const r=db.prepare('DELETE FROM mentor_journal WHERE id=? AND user_id=?').run(Number(req.params.id),req.user.id);
 if(!r.changes)return res.status(404).json({error:'Заметка не найдена.'});res.json({ok:true});
});
app.get('/api/learning39/achievements',auth,(req,res)=>{
 const exams=Number(db.prepare('SELECT COUNT(*) n FROM practice_exam_attempts WHERE user_id=?').get(req.user.id).n);
 const perfect=Number(db.prepare('SELECT COUNT(*) n FROM practice_exam_attempts WHERE user_id=? AND score=total AND total>0').get(req.user.id).n);
 const olympiads=Number(db.prepare('SELECT COUNT(*) n FROM interschool_olympiad_attempts WHERE user_id=?').get(req.user.id).n);
 const notes=Number(db.prepare('SELECT COUNT(*) n FROM mentor_journal WHERE user_id=?').get(req.user.id).n);
 const achievements=[
  {key:'first_exam',title:'Первый шаг',description:'Завершена первая тренировочная работа',unlocked:exams>=1,progress:Math.min(exams,1),target:1},
  {key:'five_exams',title:'Практика каждый день',description:'Завершено 5 тренировочных работ',unlocked:exams>=5,progress:Math.min(exams,5),target:5},
  {key:'perfect',title:'Без ошибок',description:'Есть работа с максимальным результатом',unlocked:perfect>=1,progress:Math.min(perfect,1),target:1},
  {key:'olympiad',title:'Участник олимпиады',description:'Пройдена межшкольная олимпиада',unlocked:olympiads>=1,progress:Math.min(olympiads,1),target:1},
  {key:'journal',title:'Осознанное обучение',description:'Сохранены 3 заметки для AI-наставника',unlocked:notes>=3,progress:Math.min(notes,3),target:3}
 ];res.json({achievements,unlocked:achievements.filter(x=>x.unlocked).length});
});
app.post('/api/learning39/certificates/practice/:attemptId',auth,(req,res)=>{
 const attempt=db.prepare(`SELECT a.id,a.exam_id,a.score,a.total,e.topic FROM practice_exam_attempts a JOIN practice_exams e ON e.id=a.exam_id WHERE a.id=? AND a.user_id=?`).get(Number(req.params.attemptId),req.user.id);
 if(!attempt)return res.status(404).json({error:'Результат тренировки не найден.'});
 if(!attempt.total||attempt.score/attempt.total<0.8)return res.status(403).json({error:'Для учебного сертификата нужен результат не ниже 80%. Это не официальный документ об образовании.'});
 const title=`Тренировка: ${attempt.topic}`;const now=new Date().toISOString();
 db.prepare('INSERT INTO learning_certificates(user_id,source_type,source_id,title,score,total,issued_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(user_id,source_type,source_id) DO NOTHING').run(req.user.id,'practice',attempt.id,title,attempt.score,attempt.total,now);
 const cert=db.prepare('SELECT id,title,score,total,issued_at FROM learning_certificates WHERE user_id=? AND source_type=? AND source_id=?').get(req.user.id,'practice',attempt.id);
 res.status(201).json({certificate:cert,notice:'Подтверждение учебной тренировки School AI. Не является официальным дипломом или аккредитованным сертификатом.'});
});
app.get('/api/learning39/certificates',auth,(req,res)=>{
 const certificates=db.prepare('SELECT id,title,score,total,issued_at FROM learning_certificates WHERE user_id=? ORDER BY id DESC').all(req.user.id);res.json({certificates});
});
app.get('/api/learning39/sync-status',auth,(req,res)=>{
 const memory=db.prepare('SELECT updated_at FROM learning_memory WHERE user_id=?').get(req.user.id);
 const pathRow=db.prepare('SELECT updated_at FROM learning_paths WHERE user_id=?').get(req.user.id);
 const journal=db.prepare('SELECT COUNT(*) n FROM mentor_journal WHERE user_id=?').get(req.user.id).n;
 res.json({storage:'server',accountId:req.user.id,lastLearningMemorySync:memory?.updated_at||null,lastLearningPathSync:pathRow?.updated_at||null,journalEntries:Number(journal),message:'Эти серверные учебные данные доступны после входа в аккаунт на другом устройстве. Локальные настройки браузера автоматически не синхронизируются.'});
});
app.get('/api/director39/schools/:id/analytics',auth,(req,res)=>{
 const id=Number(req.params.id);if(!schoolIsManager(id,req.user.id))return res.status(403).json({error:'Аналитика директора доступна только менеджеру этой школы.'});
 const school=db.prepare("SELECT id,name FROM schools WHERE id=? AND status='active'").get(id);if(!school)return res.status(404).json({error:'Школа не найдена.'});
 const counts={students:Number(db.prepare("SELECT COUNT(*) n FROM school_members m JOIN users u ON u.id=m.user_id WHERE m.school_id=? AND m.member_role='student'").get(id).n),teachers:Number(db.prepare("SELECT COUNT(*) n FROM school_members WHERE school_id=? AND member_role='teacher'").get(id).n),classes:Number(db.prepare('SELECT COUNT(*) n FROM classes WHERE school_id=?').get(id).n),grades:Number(db.prepare('SELECT COUNT(*) n FROM school_grades WHERE school_id=?').get(id).n)};
 const gradeSummary=db.prepare('SELECT subject,COUNT(*) AS entries,ROUND(AVG(grade),2) AS average,MIN(grade) AS min,MAX(grade) AS max FROM school_grades WHERE school_id=? GROUP BY subject ORDER BY subject').all(id);
 const recentActivity=db.prepare(`SELECT action,details,created_at FROM school_activity WHERE school_id=? ORDER BY id DESC LIMIT 12`).all(id).map(x=>({...x,details:(()=>{try{return JSON.parse(x.details)}catch{return {}}})()}));
 res.json({school,counts,gradeSummary,recentActivity,privacy:'Показаны агрегированные данные школы. Индивидуальные оценки и личные учебные записи учеников здесь не раскрываются.'});
});


// SCHOOL AI 43.0 — moderated school clubs and scored team challenges.
db.exec(`CREATE TABLE IF NOT EXISTS school43_clubs (
 id INTEGER PRIMARY KEY, school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
 creator_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 name TEXT NOT NULL, topic TEXT NOT NULL, icon TEXT NOT NULL DEFAULT '🚀',
 status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived')),
 created_at TEXT NOT NULL, UNIQUE(school_id,name));
CREATE TABLE IF NOT EXISTS school43_club_members (
 club_id INTEGER NOT NULL REFERENCES school43_clubs(id) ON DELETE CASCADE,
 user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 joined_at TEXT NOT NULL, PRIMARY KEY(club_id,user_id));
CREATE TABLE IF NOT EXISTS school43_challenges (
 id INTEGER PRIMARY KEY, school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
 creator_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 title TEXT NOT NULL, question TEXT NOT NULL, answer_hash TEXT NOT NULL,
 created_at TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS school43_challenge_entries (
 id INTEGER PRIMARY KEY, challenge_id INTEGER NOT NULL REFERENCES school43_challenges(id) ON DELETE CASCADE,
 user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 team_name TEXT NOT NULL, answer_hash TEXT NOT NULL, correct INTEGER NOT NULL CHECK(correct IN (0,1)),
 submitted_at TEXT NOT NULL, UNIQUE(challenge_id,user_id));
CREATE INDEX IF NOT EXISTS idx_school43_clubs_school ON school43_clubs(school_id,status);
CREATE INDEX IF NOT EXISTS idx_school43_challenges_school ON school43_challenges(school_id,active,id DESC);`);
const school43Hash = value => createHash('sha256').update(String(value).trim().toLocaleLowerCase()).digest('hex');
app.get('/api/school43/schools/:id/clubs',auth,(req,res)=>{
 const schoolId=Number(req.params.id);if(!schoolMember(schoolId,req.user.id))return res.status(403).json({error:'Доступно только участникам этой школы.'});
 const clubs=db.prepare(`SELECT c.id,c.name,c.topic,c.icon,c.status,(SELECT COUNT(*) FROM school43_club_members m WHERE m.club_id=c.id) AS members,EXISTS(SELECT 1 FROM school43_club_members m WHERE m.club_id=c.id AND m.user_id=?) AS joined FROM school43_clubs c WHERE c.school_id=? AND c.status='active' ORDER BY c.name`).all(req.user.id,schoolId);
 res.json({clubs});
});
app.post('/api/school43/schools/:id/clubs',auth,(req,res)=>{
 const schoolId=Number(req.params.id);if(!schoolCanManage(schoolId,req.user.id))return res.status(403).json({error:'Создавать клубы может учитель или директор этой школы.'});
 const name=String(req.body?.name||'').trim(),topic=String(req.body?.topic||'').trim(),icon=String(req.body?.icon||'🚀');
 if(name.length<3||name.length>60||topic.length<5||topic.length>300||!['🔬','💻','🎨','📖','♟️','🌱','🎵','🚀'].includes(icon))return res.status(400).json({error:'Название: 3–60 символов, описание: 5–300 символов.'});
 try{const r=db.prepare('INSERT INTO school43_clubs(school_id,creator_id,name,topic,icon,created_at) VALUES(?,?,?,?,?,?)').run(schoolId,req.user.id,name,topic,icon,new Date().toISOString());db.prepare('INSERT INTO school43_club_members(club_id,user_id,joined_at) VALUES(?,?,?)').run(Number(r.lastInsertRowid),req.user.id,new Date().toISOString());res.status(201).json({ok:true,id:Number(r.lastInsertRowid)});}catch(e){if(String(e.message).includes('UNIQUE'))return res.status(409).json({error:'Клуб с таким названием уже существует.'});throw e;}
});
app.post('/api/school43/clubs/:id/join',auth,(req,res)=>{
 const id=Number(req.params.id),club=db.prepare("SELECT id,school_id FROM school43_clubs WHERE id=? AND status='active'").get(id);if(!club||!schoolMember(club.school_id,req.user.id))return res.status(404).json({error:'Клуб не найден в твоей школе.'});
 db.prepare('INSERT OR IGNORE INTO school43_club_members(club_id,user_id,joined_at) VALUES(?,?,?)').run(id,req.user.id,new Date().toISOString());res.json({ok:true});
});
app.delete('/api/school43/clubs/:id',auth,(req,res)=>{
 const id=Number(req.params.id),club=db.prepare('SELECT id,school_id FROM school43_clubs WHERE id=?').get(id);if(!club)return res.status(404).json({error:'Клуб не найден.'});if(!schoolIsManager(club.school_id,req.user.id))return res.status(403).json({error:'Архивировать клуб может только директор школы.'});db.prepare("UPDATE school43_clubs SET status='archived' WHERE id=?").run(id);res.json({ok:true});
});
app.get('/api/school43/schools/:id/challenges',auth,(req,res)=>{
 const schoolId=Number(req.params.id);if(!schoolMember(schoolId,req.user.id))return res.status(403).json({error:'Доступно только участникам этой школы.'});
 const challenges=db.prepare(`SELECT c.id,c.title,c.question,(SELECT COUNT(*) FROM school43_challenge_entries e WHERE e.challenge_id=c.id) AS entries,EXISTS(SELECT 1 FROM school43_challenge_entries e WHERE e.challenge_id=c.id AND e.user_id=?) AS my_entry FROM school43_challenges c WHERE c.school_id=? AND c.active=1 ORDER BY c.id DESC LIMIT 50`).all(req.user.id,schoolId);res.json({challenges});
});
app.post('/api/school43/schools/:id/challenges',auth,(req,res)=>{
 const schoolId=Number(req.params.id);if(!schoolCanManage(schoolId,req.user.id))return res.status(403).json({error:'Создавать испытания может учитель или директор этой школы.'});
 const title=String(req.body?.title||'').trim(),question=String(req.body?.question||'').trim(),answer=String(req.body?.answer||'').trim();if(title.length<3||title.length>80||question.length<8||question.length>500||answer.length<1||answer.length>120)return res.status(400).json({error:'Проверь название (3–80), вопрос (8–500) и ответ (1–120 символов).'});
 const r=db.prepare('INSERT INTO school43_challenges(school_id,creator_id,title,question,answer_hash,created_at) VALUES(?,?,?,?,?,?)').run(schoolId,req.user.id,title,question,school43Hash(answer),new Date().toISOString());res.status(201).json({ok:true,id:Number(r.lastInsertRowid)});
});
app.post('/api/school43/challenges/:id/submit',auth,(req,res)=>{
 if(req.user.role!=='student')return res.status(403).json({error:'В командных испытаниях отвечают ученические аккаунты.'});const id=Number(req.params.id),challenge=db.prepare("SELECT id,school_id,answer_hash FROM school43_challenges WHERE id=? AND active=1").get(id);if(!challenge||!schoolMember(challenge.school_id,req.user.id))return res.status(404).json({error:'Испытание не найдено в твоей школе.'});
 const team=String(req.body?.team||'').trim(),answer=String(req.body?.answer||'').trim();if(team.length<2||team.length>50||answer.length<1||answer.length>120)return res.status(400).json({error:'Название команды: 2–50 символов; ответ: 1–120.'});if(db.prepare('SELECT 1 FROM school43_challenge_entries WHERE challenge_id=? AND user_id=?').get(id,req.user.id))return res.status(409).json({error:'Ты уже отправил ответ на это испытание.'});
 const correct=school43Hash(answer)===challenge.answer_hash;db.prepare('INSERT INTO school43_challenge_entries(challenge_id,user_id,team_name,answer_hash,correct,submitted_at) VALUES(?,?,?,?,?,?)').run(id,req.user.id,team,school43Hash(answer),correct?1:0,new Date().toISOString());res.status(201).json({ok:true,correct});
});
app.get('/api/school43/challenges/:id/leaderboard',auth,(req,res)=>{
 const id=Number(req.params.id),challenge=db.prepare('SELECT school_id FROM school43_challenges WHERE id=? AND active=1').get(id);if(!challenge||!schoolMember(challenge.school_id,req.user.id))return res.status(404).json({error:'Испытание не найдено.'});const rows=db.prepare(`SELECT team_name,COUNT(*) AS members,SUM(correct) AS points FROM school43_challenge_entries WHERE challenge_id=? GROUP BY team_name ORDER BY points DESC,members DESC,team_name LIMIT 30`).all(id);res.json({rows});
});

// SCHOOL AI 44.0 — school events and safe RSVP management.
db.exec(`CREATE TABLE IF NOT EXISTS school44_events (
 id INTEGER PRIMARY KEY, school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
 creator_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 title TEXT NOT NULL, description TEXT NOT NULL, starts_at TEXT NOT NULL,
 created_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'published' CHECK(status IN ('published','cancelled')));
CREATE TABLE IF NOT EXISTS school44_event_rsvps (
 event_id INTEGER NOT NULL REFERENCES school44_events(id) ON DELETE CASCADE,
 user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 response TEXT NOT NULL CHECK(response IN ('going','maybe')),
 updated_at TEXT NOT NULL, PRIMARY KEY(event_id,user_id));
CREATE INDEX IF NOT EXISTS idx_school44_events_school ON school44_events(school_id,status,starts_at);`);
app.get('/api/school44/schools/:id/events',auth,(req,res)=>{
 const schoolId=Number(req.params.id);if(!schoolMember(schoolId,req.user.id))return res.status(403).json({error:'Доступно только участникам этой школы.'});
 const events=db.prepare(`SELECT e.id,e.title,e.description,e.starts_at,(SELECT COUNT(*) FROM school44_event_rsvps r WHERE r.event_id=e.id AND r.response='going') AS going,(SELECT response FROM school44_event_rsvps r WHERE r.event_id=e.id AND r.user_id=?) AS my_response FROM school44_events e WHERE e.school_id=? AND e.status='published' ORDER BY e.starts_at LIMIT 50`).all(req.user.id,schoolId);res.json({events});
});
app.post('/api/school44/schools/:id/events',auth,(req,res)=>{
 const schoolId=Number(req.params.id);if(!schoolCanManage(schoolId,req.user.id))return res.status(403).json({error:'Создавать мероприятия могут учителя и директора школы.'});
 const title=String(req.body?.title||'').trim(),description=String(req.body?.description||'').trim(),startsAt=String(req.body?.startsAt||'');const date=new Date(startsAt);
 if(title.length<3||title.length>90||description.length>500||!startsAt||!Number.isFinite(date.getTime())||date.getTime()<Date.now()-60000||date.getTime()>Date.now()+366*86400000)return res.status(400).json({error:'Проверь название, описание и дату (не далее чем через год).'});
 const result=db.prepare('INSERT INTO school44_events(school_id,creator_id,title,description,starts_at,created_at) VALUES(?,?,?,?,?,?)').run(schoolId,req.user.id,title,description,date.toISOString(),new Date().toISOString());res.status(201).json({ok:true,id:Number(result.lastInsertRowid)});
});
app.post('/api/school44/events/:id/rsvp',auth,(req,res)=>{
 const id=Number(req.params.id),event=db.prepare("SELECT id,school_id FROM school44_events WHERE id=? AND status='published'").get(id);if(!event||!schoolMember(event.school_id,req.user.id))return res.status(404).json({error:'Мероприятие не найдено.'});
 const response=String(req.body?.response||'');if(!['going','maybe'].includes(response))return res.status(400).json({error:'Выбери один из доступных вариантов.'});
 db.prepare('INSERT INTO school44_event_rsvps(event_id,user_id,response,updated_at) VALUES(?,?,?,?) ON CONFLICT(event_id,user_id) DO UPDATE SET response=excluded.response,updated_at=excluded.updated_at').run(id,req.user.id,response,new Date().toISOString());res.json({ok:true});
});
app.delete('/api/school44/events/:id',auth,(req,res)=>{
 const id=Number(req.params.id),event=db.prepare('SELECT id,school_id FROM school44_events WHERE id=?').get(id);if(!event)return res.status(404).json({error:'Мероприятие не найдено.'});if(!schoolIsManager(event.school_id,req.user.id))return res.status(403).json({error:'Отменять мероприятия может только директор школы.'});db.prepare("UPDATE school44_events SET status='cancelled' WHERE id=?").run(id);res.json({ok:true});
});

// SCHOOL AI 46 — personal weekly learning goals, protected by school membership.
db.exec(`CREATE TABLE IF NOT EXISTS school46_goals (
 id INTEGER PRIMARY KEY, school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
 user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 title TEXT NOT NULL CHECK(length(title) BETWEEN 3 AND 120),
 done INTEGER NOT NULL DEFAULT 0 CHECK(done IN (0,1)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_school46_goals_user ON school46_goals(school_id,user_id,done);`);
app.get('/api/school46/schools/:id/goals',auth,(req,res)=>{
 const schoolId=Number(req.params.id);if(!Number.isSafeInteger(schoolId)||!schoolMember(schoolId,req.user.id))return res.status(403).json({error:'Доступно только участникам этой школы.'});
 const goals=db.prepare('SELECT id,title,done,created_at,updated_at FROM school46_goals WHERE school_id=? AND user_id=? ORDER BY done ASC,created_at DESC').all(schoolId,req.user.id);
 res.json({goals:goals.map(g=>({...g,done:!!g.done}))});
});
app.post('/api/school46/schools/:id/goals',auth,express.json(),(req,res)=>{
 const schoolId=Number(req.params.id);if(!Number.isSafeInteger(schoolId)||!schoolMember(schoolId,req.user.id))return res.status(403).json({error:'Доступно только участникам этой школы.'});
 const title=String(req.body?.title||'').trim();if(title.length<3||title.length>120)return res.status(400).json({error:'Название цели должно содержать от 3 до 120 символов.'});
 const count=db.prepare('SELECT COUNT(*) AS n FROM school46_goals WHERE school_id=? AND user_id=? AND done=0').get(schoolId,req.user.id).n;if(count>=12)return res.status(400).json({error:'Можно иметь не более 12 активных целей одновременно.'});
 const now=new Date().toISOString();const result=db.prepare('INSERT INTO school46_goals(school_id,user_id,title,created_at,updated_at) VALUES(?,?,?,?,?)').run(schoolId,req.user.id,title,now,now);res.status(201).json({ok:true,id:Number(result.lastInsertRowid)});
});
app.patch('/api/school46/goals/:id',auth,express.json(),(req,res)=>{
 const id=Number(req.params.id),goal=db.prepare('SELECT id,school_id,user_id FROM school46_goals WHERE id=?').get(id);if(!goal||goal.user_id!==req.user.id||!schoolMember(goal.school_id,req.user.id))return res.status(404).json({error:'Цель не найдена.'});
 const done=req.body?.done;if(typeof done!=='boolean')return res.status(400).json({error:'Поле done должно быть true или false.'});db.prepare('UPDATE school46_goals SET done=?,updated_at=? WHERE id=?').run(done?1:0,new Date().toISOString(),id);res.json({ok:true});
});
app.delete('/api/school46/goals/:id',auth,(req,res)=>{const id=Number(req.params.id),goal=db.prepare('SELECT id,school_id,user_id FROM school46_goals WHERE id=?').get(id);if(!goal||goal.user_id!==req.user.id||!schoolMember(goal.school_id,req.user.id))return res.status(404).json({error:'Цель не найдена.'});db.prepare('DELETE FROM school46_goals WHERE id=?').run(id);res.json({ok:true});});

// SCHOOL AI 47 — moderated school-wide public channels and learning badges.
db.exec(`CREATE TABLE IF NOT EXISTS school47_channels (
 id INTEGER PRIMARY KEY, school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
 name TEXT NOT NULL CHECK(length(name) BETWEEN 2 AND 32), topic TEXT NOT NULL DEFAULT '',
 creator_id INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL,
 UNIQUE(school_id,name));
CREATE TABLE IF NOT EXISTS school47_messages (
 id INTEGER PRIMARY KEY, channel_id INTEGER NOT NULL REFERENCES school47_channels(id) ON DELETE CASCADE,
 user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 body TEXT NOT NULL CHECK(length(body) BETWEEN 1 AND 1000), created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_school47_messages_channel ON school47_messages(channel_id,id DESC);`);
function school47ChannelAccess(channelId,userId){const c=db.prepare('SELECT c.id,c.school_id FROM school47_channels c WHERE c.id=?').get(channelId);return c&&schoolMember(c.school_id,userId)?c:null;}
app.get('/api/school47/schools/:id/channels',auth,(req,res)=>{
 const schoolId=Number(req.params.id);if(!Number.isSafeInteger(schoolId)||!schoolMember(schoolId,req.user.id))return res.status(403).json({error:'Доступно только участникам этой школы.'});
 let general=db.prepare('SELECT id FROM school47_channels WHERE school_id=? AND name=?').get(schoolId,'general');if(!general){const r=db.prepare('INSERT OR IGNORE INTO school47_channels(school_id,name,topic,creator_id,created_at) VALUES(?,?,?,?,?)').run(schoolId,'general','Общий школьный канал',req.user.id,new Date().toISOString());general=db.prepare('SELECT id FROM school47_channels WHERE school_id=? AND name=?').get(schoolId,'general');}
 const channels=db.prepare('SELECT id,name,topic,created_at FROM school47_channels WHERE school_id=? ORDER BY CASE WHEN name=\'general\' THEN 0 ELSE 1 END,name COLLATE NOCASE').all(schoolId);res.json({channels,defaultChannelId:general.id});
});
app.post('/api/school47/schools/:id/channels',auth,(req,res)=>{
 const schoolId=Number(req.params.id);if(!Number.isSafeInteger(schoolId)||!schoolIsManager(schoolId,req.user.id))return res.status(403).json({error:'Создавать каналы может директор школы.'});
 const name=String(req.body?.name||'').trim().toLowerCase().replace(/[^a-z0-9а-яё_-]/gi,'').slice(0,32),topic=String(req.body?.topic||'').trim().slice(0,120);if(name.length<2)return res.status(400).json({error:'Название канала: минимум 2 символа (буквы, цифры, _ или -).'});
 try{const r=db.prepare('INSERT INTO school47_channels(school_id,name,topic,creator_id,created_at) VALUES(?,?,?,?,?)').run(schoolId,name,topic,req.user.id,new Date().toISOString());res.status(201).json({ok:true,id:Number(r.lastInsertRowid)});}catch(e){if(String(e.message).includes('UNIQUE'))return res.status(409).json({error:'Канал с таким названием уже существует.'});throw e;}
});
app.get('/api/school47/channels/:id/messages',auth,(req,res)=>{
 const channel=school47ChannelAccess(Number(req.params.id),req.user.id);if(!channel)return res.status(404).json({error:'Канал не найден.'});const before=Number(req.query.before)||Number.MAX_SAFE_INTEGER;
 const messages=db.prepare(`SELECT m.id,m.body,m.created_at,u.username FROM school47_messages m JOIN users u ON u.id=m.user_id WHERE m.channel_id=? AND m.id<? ORDER BY m.id DESC LIMIT 100`).all(channel.id,before).reverse();res.json({messages});
});
app.post('/api/school47/channels/:id/messages',auth,(req,res)=>{
 const channel=school47ChannelAccess(Number(req.params.id),req.user.id);if(!channel)return res.status(404).json({error:'Канал не найден.'});const body=String(req.body?.body||'').trim();if(!body||body.length>1000)return res.status(400).json({error:'Сообщение должно содержать от 1 до 1000 символов.'});
 const last=db.prepare('SELECT created_at FROM school47_messages WHERE channel_id=? AND user_id=? ORDER BY id DESC LIMIT 1').get(channel.id,req.user.id);if(last&&Date.now()-new Date(last.created_at).getTime()<1800)return res.status(429).json({error:'Подожди немного перед следующим сообщением.'});
 const now=new Date().toISOString(),r=db.prepare('INSERT INTO school47_messages(channel_id,user_id,body,created_at) VALUES(?,?,?,?)').run(channel.id,req.user.id,body,now);res.status(201).json({ok:true,id:Number(r.lastInsertRowid),created_at:now});
});
app.get('/api/school47/schools/:id/badges',auth,(req,res)=>{
 const schoolId=Number(req.params.id);if(!schoolMember(schoolId,req.user.id))return res.status(403).json({error:'Доступно только участникам этой школы.'});
 const xp=db.prepare('SELECT COUNT(*) AS days,COALESCE(SUM(points),0) AS points FROM school45_daily_xp WHERE school_id=? AND user_id=?').get(schoolId,req.user.id);
 const goals=db.prepare('SELECT COUNT(*) AS done FROM school46_goals WHERE school_id=? AND user_id=? AND done=1').get(schoolId,req.user.id);
 const badges=[];if(xp.days>=1)badges.push({id:'first-day',icon:'🌱',title:'Первый учебный день',detail:'Сделана первая ежедневная отметка'});if(xp.days>=5)badges.push({id:'five-days',icon:'🔥',title:'Пять учебных дней',detail:'Пять дней учебной активности'});if(xp.days>=10)badges.push({id:'ten-days',icon:'🏅',title:'Постоянство',detail:'Десять учебных дней'});if(goals.done>=1)badges.push({id:'goal-one',icon:'🎯',title:'Первая цель',detail:'Выполнена личная учебная цель'});if(goals.done>=5)badges.push({id:'goal-five',icon:'🏆',title:'Мастер планирования',detail:'Выполнено пять учебных целей'});res.json({badges,stats:{days:Number(xp.days),points:Number(xp.points),goals:Number(goals.done)}});
});

// SCHOOL AI 48.0 — supervised school study rooms with server-side membership checks.
db.exec(`CREATE TABLE IF NOT EXISTS school48_rooms (
 id INTEGER PRIMARY KEY, school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
 creator_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 title TEXT NOT NULL CHECK(length(title) BETWEEN 3 AND 80), subject TEXT NOT NULL CHECK(length(subject) BETWEEN 2 AND 40),
 description TEXT NOT NULL DEFAULT '', capacity INTEGER NOT NULL DEFAULT 8 CHECK(capacity BETWEEN 2 AND 12),
 status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed')), created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS school48_room_members (
 room_id INTEGER NOT NULL REFERENCES school48_rooms(id) ON DELETE CASCADE,
 user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 joined_at TEXT NOT NULL, PRIMARY KEY(room_id,user_id));
CREATE INDEX IF NOT EXISTS idx_school48_rooms_school ON school48_rooms(school_id,status,created_at DESC);`);
function school48RoomAccess(roomId,userId){const room=db.prepare('SELECT r.*,s.name AS school_name FROM school48_rooms r JOIN schools s ON s.id=r.school_id WHERE r.id=?').get(roomId);return room&&schoolMember(room.school_id,userId)?room:null;}
app.get('/api/school48/schools/:id/rooms',auth,(req,res)=>{
 const schoolId=Number(req.params.id);if(!Number.isSafeInteger(schoolId)||!schoolMember(schoolId,req.user.id))return res.status(403).json({error:'Доступно только участникам этой школы.'});
 const rooms=db.prepare(`SELECT r.id,r.title,r.subject,r.description,r.capacity,r.status,r.created_at,u.username AS creator,
 (SELECT COUNT(*) FROM school48_room_members m WHERE m.room_id=r.id) AS members,
 EXISTS(SELECT 1 FROM school48_room_members mine WHERE mine.room_id=r.id AND mine.user_id=?) AS joined,
 (r.creator_id=?) AS isCreator
 FROM school48_rooms r JOIN users u ON u.id=r.creator_id WHERE r.school_id=? ORDER BY CASE r.status WHEN 'open' THEN 0 ELSE 1 END,r.created_at DESC LIMIT 100`).all(req.user.id,req.user.id,schoolId);
 res.json({rooms:rooms.map(x=>({...x,joined:!!x.joined,isCreator:!!x.isCreator,members:Number(x.members)}))});
});
app.post('/api/school48/schools/:id/rooms',auth,(req,res)=>{
 const schoolId=Number(req.params.id);if(!Number.isSafeInteger(schoolId)||!schoolMember(schoolId,req.user.id))return res.status(403).json({error:'Доступно только участникам этой школы.'});
 const title=String(req.body?.title||'').trim(),subject=String(req.body?.subject||'').trim(),description=String(req.body?.description||'').trim().slice(0,240),capacity=Number(req.body?.capacity||8);
 if(title.length<3||title.length>80||subject.length<2||subject.length>40||!Number.isInteger(capacity)||capacity<2||capacity>12)return res.status(400).json({error:'Проверь название, предмет и размер группы (2–12 участников).'});
 const now=new Date().toISOString();const result=db.prepare('INSERT INTO school48_rooms(school_id,creator_id,title,subject,description,capacity,created_at) VALUES(?,?,?,?,?,?,?)').run(schoolId,req.user.id,title,subject,description,capacity,now);
 db.prepare('INSERT INTO school48_room_members(room_id,user_id,joined_at) VALUES(?,?,?)').run(Number(result.lastInsertRowid),req.user.id,now);
 res.status(201).json({ok:true,id:Number(result.lastInsertRowid)});
});
app.post('/api/school48/rooms/:id/join',auth,(req,res)=>{
 const room=school48RoomAccess(Number(req.params.id),req.user.id);if(!room)return res.status(404).json({error:'Комната не найдена.'});if(room.status!=='open')return res.status(409).json({error:'Эта учебная комната закрыта.'});
 const exists=db.prepare('SELECT 1 AS yes FROM school48_room_members WHERE room_id=? AND user_id=?').get(room.id,req.user.id);if(exists)return res.json({ok:true,joined:true});
 const count=db.prepare('SELECT COUNT(*) AS n FROM school48_room_members WHERE room_id=?').get(room.id).n;if(count>=room.capacity)return res.status(409).json({error:'В комнате уже нет свободных мест.'});
 db.prepare('INSERT INTO school48_room_members(room_id,user_id,joined_at) VALUES(?,?,?)').run(room.id,req.user.id,new Date().toISOString());res.json({ok:true,joined:true});
});
app.post('/api/school48/rooms/:id/leave',auth,(req,res)=>{const room=school48RoomAccess(Number(req.params.id),req.user.id);if(!room)return res.status(404).json({error:'Комната не найдена.'});db.prepare('DELETE FROM school48_room_members WHERE room_id=? AND user_id=?').run(room.id,req.user.id);res.json({ok:true});});
app.post('/api/school48/rooms/:id/close',auth,(req,res)=>{const room=school48RoomAccess(Number(req.params.id),req.user.id);if(!room)return res.status(404).json({error:'Комната не найдена.'});if(room.creator_id!==req.user.id&&!schoolCanManage(room.school_id,req.user.id))return res.status(403).json({error:'Закрыть комнату может её создатель или сотрудник школы.'});db.prepare("UPDATE school48_rooms SET status='closed' WHERE id=?").run(room.id);res.json({ok:true});});


// SCHOOL AI 49.0 — interschool tournaments with school registration and staff-verified scores.
db.exec(`CREATE TABLE IF NOT EXISTS school49_tournaments (
 id INTEGER PRIMARY KEY, host_school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
 creator_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, title TEXT NOT NULL,
 subject TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed')),
 created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS school49_entries (
 id INTEGER PRIMARY KEY, tournament_id INTEGER NOT NULL REFERENCES school49_tournaments(id) ON DELETE CASCADE,
 school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
 captain_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 score INTEGER NOT NULL DEFAULT 0 CHECK(score BETWEEN 0 AND 1000), score_note TEXT NOT NULL DEFAULT '',
 joined_at TEXT NOT NULL, UNIQUE(tournament_id,school_id));
CREATE INDEX IF NOT EXISTS idx_school49_entries ON school49_entries(tournament_id,score DESC,joined_at);`);
app.get('/api/school49/tournaments',auth,(req,res)=>{
 const rows=db.prepare(`SELECT t.id,t.host_school_id,t.title,t.subject,t.description,t.status,t.created_at,s.name AS host_school,
 (SELECT COUNT(*) FROM school49_entries e WHERE e.tournament_id=t.id) AS schools,
 (SELECT score FROM school49_entries e JOIN school_members m ON m.school_id=e.school_id AND m.user_id=? WHERE e.tournament_id=t.id LIMIT 1) AS my_school_score
 FROM school49_tournaments t JOIN schools s ON s.id=t.host_school_id ORDER BY CASE t.status WHEN 'open' THEN 0 ELSE 1 END,t.created_at DESC LIMIT 100`).all(req.user.id);
 res.json({tournaments:rows.map(t=>({...t,schools:Number(t.schools),my_school_score:t.my_school_score==null?null:Number(t.my_school_score)}))});
});
app.post('/api/school49/schools/:id/tournaments',auth,(req,res)=>{
 const schoolId=Number(req.params.id);if(!Number.isSafeInteger(schoolId)||!schoolCanManage(schoolId,req.user.id))return res.status(403).json({error:'Создать турнир может учитель или руководитель этой школы.'});
 const title=String(req.body?.title||'').trim(),subject=String(req.body?.subject||'').trim(),description=String(req.body?.description||'').trim().slice(0,500);
 if(title.length<4||title.length>100||subject.length<2||subject.length>50)return res.status(400).json({error:'Название: 4–100 символов, предмет: 2–50 символов.'});
 const result=db.prepare('INSERT INTO school49_tournaments(host_school_id,creator_id,title,subject,description,created_at) VALUES(?,?,?,?,?,?)').run(schoolId,req.user.id,title,subject,description,new Date().toISOString());res.status(201).json({ok:true,id:Number(result.lastInsertRowid)});
});
app.post('/api/school49/tournaments/:id/join',auth,(req,res)=>{
 const id=Number(req.params.id),schoolId=Number(req.body?.schoolId);const t=db.prepare("SELECT * FROM school49_tournaments WHERE id=? AND status='open'").get(id);
 if(!t)return res.status(404).json({error:'Открытый турнир не найден.'});if(!Number.isSafeInteger(schoolId)||!schoolMember(schoolId,req.user.id))return res.status(403).json({error:'Для регистрации выбери школу, участником которой ты являешься.'});
 const prior=db.prepare('SELECT id FROM school49_entries WHERE tournament_id=? AND school_id=?').get(id,schoolId);if(prior)return res.json({ok:true,joined:true});
 const result=db.prepare('INSERT INTO school49_entries(tournament_id,school_id,captain_id,joined_at) VALUES(?,?,?,?)').run(id,schoolId,req.user.id,new Date().toISOString());res.status(201).json({ok:true,entryId:Number(result.lastInsertRowid)});
});
app.get('/api/school49/tournaments/:id/leaderboard',auth,(req,res)=>{
 const id=Number(req.params.id),t=db.prepare('SELECT * FROM school49_tournaments WHERE id=?').get(id);if(!t)return res.status(404).json({error:'Турнир не найден.'});
 const rows=db.prepare(`SELECT e.id,e.score,e.score_note,e.joined_at,s.name AS school_name FROM school49_entries e JOIN schools s ON s.id=e.school_id WHERE e.tournament_id=? ORDER BY e.score DESC,e.joined_at ASC LIMIT 100`).all(id);res.json({leaderboard:rows});
});
app.patch('/api/school49/entries/:id/score',auth,(req,res)=>{
 const entry=db.prepare('SELECT e.*,t.host_school_id FROM school49_entries e JOIN school49_tournaments t ON t.id=e.tournament_id WHERE e.id=?').get(Number(req.params.id));
 if(!entry)return res.status(404).json({error:'Заявка не найдена.'});if(!schoolCanManage(entry.host_school_id,req.user.id))return res.status(403).json({error:'Результаты подтверждает учитель или руководитель школы-организатора.'});
 const score=Number(req.body?.score),note=String(req.body?.note||'').trim().slice(0,240);if(!Number.isInteger(score)||score<0||score>1000)return res.status(400).json({error:'Результат должен быть целым числом от 0 до 1000.'});
 db.prepare('UPDATE school49_entries SET score=?,score_note=? WHERE id=?').run(score,note,entry.id);res.json({ok:true});
});
app.post('/api/school49/tournaments/:id/close',auth,(req,res)=>{const t=db.prepare('SELECT * FROM school49_tournaments WHERE id=?').get(Number(req.params.id));if(!t)return res.status(404).json({error:'Турнир не найден.'});if(!schoolCanManage(t.host_school_id,req.user.id))return res.status(403).json({error:'Закрыть турнир может только сотрудник школы-организатора.'});db.prepare("UPDATE school49_tournaments SET status='closed' WHERE id=?").run(t.id);res.json({ok:true});});



// SCHOOL AI 45.0 — server-backed, once-per-day learning XP and school leaderboard.
db.exec(`CREATE TABLE IF NOT EXISTS school45_daily_xp (
 id INTEGER PRIMARY KEY, school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
 user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 day TEXT NOT NULL, points INTEGER NOT NULL DEFAULT 10 CHECK(points BETWEEN 1 AND 20),
 created_at TEXT NOT NULL, UNIQUE(school_id,user_id,day));
CREATE INDEX IF NOT EXISTS idx_school45_xp_school ON school45_daily_xp(school_id,day,user_id);`);
app.get('/api/school45/schools/:id/progress',auth,(req,res)=>{
 const schoolId=Number(req.params.id);if(!schoolMember(schoolId,req.user.id))return res.status(403).json({error:'Доступно только участникам этой школы.'});
 const today=new Date().toISOString().slice(0,10);
 const total=db.prepare('SELECT COALESCE(SUM(points),0) AS points,COUNT(*) AS checkins FROM school45_daily_xp WHERE school_id=? AND user_id=?').get(schoolId,req.user.id);
 const todayRow=db.prepare('SELECT points FROM school45_daily_xp WHERE school_id=? AND user_id=? AND day=?').get(schoolId,req.user.id,today);
 const board=db.prepare(`SELECT u.username, SUM(x.points) AS points, COUNT(*) AS days FROM school45_daily_xp x JOIN users u ON u.id=x.user_id JOIN school_members m ON m.school_id=x.school_id AND m.user_id=x.user_id WHERE x.school_id=? GROUP BY x.user_id ORDER BY points DESC, u.username COLLATE NOCASE LIMIT 20`).all(schoolId);
 res.json({today,points:Number(total.points),checkins:Number(total.checkins),checkedIn:!!todayRow,leaderboard:board});
});
app.post('/api/school45/schools/:id/checkin',auth,(req,res)=>{
 const schoolId=Number(req.params.id);const member=schoolMember(schoolId,req.user.id);if(!member)return res.status(403).json({error:'Доступно только участникам этой школы.'});if(member.member_role!=='student'||req.user.role!=='student')return res.status(403).json({error:'Ежедневные учебные отметки доступны ученическим аккаунтам.'});
 const today=new Date().toISOString().slice(0,10),now=new Date().toISOString();const result=db.prepare('INSERT OR IGNORE INTO school45_daily_xp(school_id,user_id,day,points,created_at) VALUES(?,?,?,?,?)').run(schoolId,req.user.id,today,10,now);
 const total=db.prepare('SELECT COALESCE(SUM(points),0) AS points,COUNT(*) AS checkins FROM school45_daily_xp WHERE school_id=? AND user_id=?').get(schoolId,req.user.id);
 res.json({ok:true,awarded:Number(result.changes)>0?10:0,points:Number(total.points),checkins:Number(total.checkins),message:Number(result.changes)>0?'Получено 10 XP за учебный день!':'Сегодняшние 10 XP уже получены.'});
});


// SCHOOL AI 50.0 — school assignments, submissions, teacher review and progress analytics.
db.exec(`CREATE TABLE IF NOT EXISTS school50_assignments (
 id INTEGER PRIMARY KEY, school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
 creator_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 title TEXT NOT NULL, subject TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', due_at TEXT,
 created_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed')));
CREATE TABLE IF NOT EXISTS school50_submissions (
 id INTEGER PRIMARY KEY, assignment_id INTEGER NOT NULL REFERENCES school50_assignments(id) ON DELETE CASCADE,
 student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 answer TEXT NOT NULL, submitted_at TEXT NOT NULL, grade INTEGER, feedback TEXT,
 reviewed_at TEXT, UNIQUE(assignment_id,student_id));
CREATE INDEX IF NOT EXISTS idx_school50_assignments ON school50_assignments(school_id,status,created_at);
CREATE INDEX IF NOT EXISTS idx_school50_submissions ON school50_submissions(assignment_id,submitted_at);`);
app.get('/api/school50/schools/:id/assignments',auth,(req,res)=>{
 const schoolId=Number(req.params.id);const member=schoolMember(schoolId,req.user.id);if(!member)return res.status(403).json({error:'Доступно только участникам этой школы.'});
 const assignments=db.prepare(`SELECT a.id,a.title,a.subject,a.description,a.due_at,a.created_at,a.status,u.username AS creator,
 (SELECT COUNT(*) FROM school50_submissions x WHERE x.assignment_id=a.id) AS submissions,
 (SELECT COUNT(*) FROM school50_submissions x WHERE x.assignment_id=a.id AND x.grade IS NOT NULL) AS reviewed,
 (SELECT answer FROM school50_submissions x WHERE x.assignment_id=a.id AND x.student_id=?) AS my_answer,
 (SELECT grade FROM school50_submissions x WHERE x.assignment_id=a.id AND x.student_id=?) AS my_grade,
 (SELECT feedback FROM school50_submissions x WHERE x.assignment_id=a.id AND x.student_id=?) AS my_feedback
 FROM school50_assignments a JOIN users u ON u.id=a.creator_id WHERE a.school_id=? ORDER BY a.created_at DESC LIMIT 100`).all(req.user.id,req.user.id,req.user.id,schoolId);
 const canManage=schoolCanManage(schoolId,req.user.id);
 const result=assignments.map(a=>({...a,submissions:canManage?a.submissions:undefined,reviewed:canManage?a.reviewed:undefined}));
 res.json({assignments:result,canManage,analytics:{total:assignments.length,open:assignments.filter(a=>a.status==='open').length,submitted:assignments.reduce((n,a)=>n+Number(a.submissions),0),reviewed:assignments.reduce((n,a)=>n+Number(a.reviewed),0)}});
});
app.post('/api/school50/schools/:id/assignments',auth,(req,res)=>{
 const schoolId=Number(req.params.id);if(!schoolCanManage(schoolId,req.user.id))return res.status(403).json({error:'Создавать задания могут учителя и руководители школы.'});
 const title=String(req.body?.title||'').trim(),subject=String(req.body?.subject||'').trim(),description=String(req.body?.description||'').trim();
 const dueRaw=String(req.body?.dueAt||'').trim();let dueAt=null;if(dueRaw){const t=Date.parse(dueRaw);if(!Number.isFinite(t)||t<Date.now()-86400000||t>Date.now()+366*86400000)return res.status(400).json({error:'Проверь срок: дата должна быть в пределах ближайшего года.'});dueAt=new Date(t).toISOString();}
 if(title.length<3||title.length>100||subject.length<2||subject.length>50||description.length>2000)return res.status(400).json({error:'Название: 3–100 символов, предмет: 2–50, описание — до 2000.'});
 const info=db.prepare('INSERT INTO school50_assignments(school_id,creator_id,title,subject,description,due_at,created_at) VALUES(?,?,?,?,?,?,?)').run(schoolId,req.user.id,title,subject,description,dueAt,new Date().toISOString());res.status(201).json({ok:true,id:Number(info.lastInsertRowid)});
});
app.post('/api/school50/assignments/:id/submit',auth,(req,res)=>{
 const id=Number(req.params.id),a=db.prepare('SELECT * FROM school50_assignments WHERE id=?').get(id);if(!a||!schoolMember(a.school_id,req.user.id))return res.status(404).json({error:'Задание не найдено.'});
 const member=schoolMember(a.school_id,req.user.id);if(member.member_role!=='student'||req.user.role!=='student')return res.status(403).json({error:'Сдавать ответы могут ученические аккаунты.'});if(a.status!=='open')return res.status(409).json({error:'Приём ответов завершён.'});
 const answer=String(req.body?.answer||'').trim();if(answer.length<2||answer.length>5000)return res.status(400).json({error:'Ответ должен содержать 2–5000 символов.'});
 const now=new Date().toISOString();db.prepare(`INSERT INTO school50_submissions(assignment_id,student_id,answer,submitted_at) VALUES(?,?,?,?) ON CONFLICT(assignment_id,student_id) DO UPDATE SET answer=excluded.answer,submitted_at=excluded.submitted_at,grade=NULL,feedback=NULL,reviewed_at=NULL`).run(id,req.user.id,answer,now);res.status(201).json({ok:true,submittedAt:now});
});
app.get('/api/school50/assignments/:id/submissions',auth,(req,res)=>{
 const id=Number(req.params.id),a=db.prepare('SELECT * FROM school50_assignments WHERE id=?').get(id);if(!a||!schoolCanManage(a.school_id,req.user.id))return res.status(404).json({error:'Задание не найдено или нет доступа.'});
 const rows=db.prepare(`SELECT s.id,s.answer,s.submitted_at,s.grade,s.feedback,s.reviewed_at,u.username FROM school50_submissions s JOIN users u ON u.id=s.student_id WHERE s.assignment_id=? ORDER BY s.submitted_at DESC LIMIT 200`).all(id);res.json({submissions:rows});
});
app.patch('/api/school50/submissions/:id/review',auth,(req,res)=>{
 const sub=db.prepare('SELECT s.*,a.school_id FROM school50_submissions s JOIN school50_assignments a ON a.id=s.assignment_id WHERE s.id=?').get(Number(req.params.id));if(!sub||!schoolCanManage(sub.school_id,req.user.id))return res.status(404).json({error:'Работа не найдена или нет доступа.'});
 const grade=Number(req.body?.grade),feedback=String(req.body?.feedback||'').trim().slice(0,1000);if(!Number.isInteger(grade)||grade<1||grade>10)return res.status(400).json({error:'Оценка должна быть целым числом от 1 до 10.'});
 db.prepare('UPDATE school50_submissions SET grade=?,feedback=?,reviewed_at=? WHERE id=?').run(grade,feedback,new Date().toISOString(),sub.id);res.json({ok:true});
});
app.post('/api/school50/assignments/:id/close',auth,(req,res)=>{const a=db.prepare('SELECT * FROM school50_assignments WHERE id=?').get(Number(req.params.id));if(!a||!schoolCanManage(a.school_id,req.user.id))return res.status(404).json({error:'Задание не найдено или нет доступа.'});db.prepare("UPDATE school50_assignments SET status='closed' WHERE id=?").run(a.id);res.json({ok:true});});

app.get('*', (_req, res) => res.sendFile(path.join(publicDir, 'index.html')));
app.listen(PORT, () => console.log(`School AI 50.0 ULTIMATE запускается на порту ${PORT}`));
