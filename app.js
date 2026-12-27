
const createCsvWriter = require('csv-writer').createObjectCsvWriter;
const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const path = require('path');
const QRCode = require('qrcode');
const nodemailer = require('nodemailer');
const { body, validationResult } = require('express-validator');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
require('dotenv').config();
const multer = require('multer');
const fs = require('fs');
const csvParser = require('csv-parser');
const crypto = require('crypto');

const app = express();
app.set('trust proxy', 1); // Vercelなどのリバースプロキシで正しいクライアントIPを取得するため
const port = process.env.PORT || 3007;

// 環境変数の検証
if (!process.env.JWT_SECRET) {
    console.error("Please set JWT_SECRET in your environment variables.");
    process.exit(1);
}
if (!process.env.EMAIL_USER_1 || !process.env.EMAIL_PASSWORD_1) {
    console.warn("EMAIL_USER_1 or EMAIL_PASSWORD_1 not set. Email functionality may be limited.");
}

// CORS設定の厳格化
const corsOptions = {
    origin: process.env.NODE_ENV === 'production' ? process.env.FRONTEND_URL : 'http://localhost:3007', // 本番環境と開発環境でオリジンを分ける
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE',
    credentials: true,
    optionsSuccessStatus: 204
};
app.use(cors(corsOptions));

// セキュリティヘッダー (Helmet)
app.use(helmet({
    contentSecurityPolicy: false, // 静的ファイル・CDN利用のため無効化
    crossOriginEmbedderPolicy: false
}));

// レート制限 (全体)
const generalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 2000, 
    message: { message: 'リクエストが多すぎます。しばらくしてから再度お試しください。' }
});
app.use('/api/', generalLimiter);

// ログイン用レート制限
const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 100, 
    message: { message: 'ログイン試行回数が上限に達しました。しばらくしてから再度お試しください。' },
    standardHeaders: true,
    legacyHeaders: false
});

// OTP用レート制限
const otpLimiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 50,
    message: { message: 'OTP送信回数が上限に達しました。しばらくしてから再度お試しください。' },
    standardHeaders: true,
    legacyHeaders: false
});

// XSS対策ユーティリティ
function escapeHtml(str) {
    if (typeof str !== 'string') return str;
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));

// 静的ファイルの提供
const staticOptions = {
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        }
    }
};
app.use('/guest',   express.static(path.join(__dirname, 'server/public/guest'),   staticOptions));
app.use('/student', express.static(path.join(__dirname, 'server/public/student'), staticOptions));
app.use(            express.static(path.join(__dirname, 'server/public'),         staticOptions));

// DB initialization (PostgreSQL)
const { sequelize, User, Student, GuestSlot, Config, AuditLog, Op, decrypt, decryptDeterministic, encrypt, encryptDeterministic, getConfig, readConfigs, setConfigs, loadConfigCache } = require('./server/db-postgres');
const { createOperations } = require('./server/operations');
const operations = createOperations({ Config, AuditLog, GuestSlot, sequelize, Op, webhook: process.env.OPS_DISCORD_WEBHOOK_URL });

// アップロード (CSVインポート用)。Vercelはファイルシステム書込制限があるため memoryStorage を使う。
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024 } });

// テスト用グローバル設定（本番環境では常に無効）
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
let isFixedOtpMode = false;
const TEST_FIXED_OTP = '123456';

// データベース同期 (自動でテーブルを作成/変更)
// 本番(サーバーレス)ではコールドスタートのたびに実行されDDLのロック競合や遅延を招くため、
// RUN_DB_SYNC=true を指定したときだけ実行する。スキーマ変更時は一時的に有効化すること。
const shouldRunDbSync = !IS_PRODUCTION || process.env.RUN_DB_SYNC === 'true';
(async () => {
    if (shouldRunDbSync) {
        await sequelize.sync({ alter: true });
        console.log('Database synced (PostgreSQL)');
        // 譲渡カラムのマイグレーション（syncが追加しない場合の保険）
        try {
            await sequelize.query(`ALTER TABLE "GuestSlots" ADD COLUMN IF NOT EXISTS "transfer_code" VARCHAR(8)`);
            await sequelize.query(`ALTER TABLE "GuestSlots" ADD COLUMN IF NOT EXISTS "transfer_expires_at" TIMESTAMPTZ`);
        } catch(e) { console.error('Transfer columns migration error:', e.message); }
        // 初期ユーザーの作成 (開発用、本番では別途管理)
        const adminUser = await User.findOne({ where: { username: 'admin' } });
        if (!adminUser) {
            const hashedPassword = await bcrypt.hash('rikasai123', 10);
            await User.create({ username: 'admin', password: hashedPassword, role: 'admin' });
            console.log('Admin user created');
        }
    }
    // 設定キャッシュの初回ロード (失敗してもデフォルトで動作するため握りつぶす)
    try { await loadConfigCache(); } catch (e) { console.error('Initial config cache load error:', e.message); }
})().catch(err => console.error('Database sync error:', err));

// 注意: エラーハンドリングミドルウェアはファイル末尾に配置

// 認証ミドルウェア
const authenticateToken = (req, res, next) => {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];

    if (token == null) return res.sendStatus(401); // トークンがない場合は認証失敗

    jwt.verify(token, process.env.JWT_SECRET, (err, user) => {
        if (err) return res.sendStatus(403); // トークンが無効な場合はアクセス拒否
        req.user = user;
        next();
    });
};

// 認可ミドルウェア
const authorizeRole = (roles) => {
    return (req, res, next) => {
        // developer は admin 系の全権限を持つ (デバッグ用の上位ロール)
        if (req.user.role === 'developer') return next();
        if (!roles.includes(req.user.role)) {
            return res.status(403).json({ message: 'アクセス権がありません。' });
        }
        next();
    };
};

operations.register(app, authenticateToken, authorizeRole);

// 監査ログ記録ヘルパー。失敗しても本処理を止めない (best-effort)。
// detail には個人情報を入れない (ID・件数・設定値など非個人情報のみ)。
async function logAudit(req, action, detail = '') {
    try {
        await AuditLog.create({
            actor: req.user ? req.user.username : 'system',
            actor_role: req.user ? req.user.role : null,
            action,
            detail: String(detail).slice(0, 500),
            ip: req.ip,
            createdAt: new Date()
        });
    } catch (e) {
        console.error('audit log error:', e.message);
    }
}

// メールアカウント設定（EMAIL_USER_1..N を自動検出）
// 環境変数に EMAIL_USER_4 / EMAIL_PASSWORD_4 を足すだけで4つめ以降が有効になる
const emailAccounts = {};
const MAX_EMAIL_ACCOUNTS = 10; // 必要なら上限拡張
for (let i = 1; i <= MAX_EMAIL_ACCOUNTS; i++) {
    const user = process.env[`EMAIL_USER_${i}`];
    const pass = process.env[`EMAIL_PASSWORD_${i}`];
    if (user && pass) {
        emailAccounts[`account${i}`] = { user, pass, active: true };
    }
}

let currentAccountIndex = 0;
const accountKeys = Object.keys(emailAccounts);

function getNextActiveAccount() {
    let attempts = 0;
    const accountCount = accountKeys.length;

    while (attempts < accountCount) {
        currentAccountIndex = (currentAccountIndex + 1) % accountCount;
        const nextAccountKey = accountKeys[currentAccountIndex];

        if (emailAccounts[nextAccountKey].active) {
            return nextAccountKey;
        }
        attempts++;
    }
    throw new Error('No active email accounts available');
}

function createTransporter(accountKey) {
    const account = emailAccounts[accountKey];
    if (!account || !account.active) {
        throw new Error(`Account ${accountKey} is not available`);
    }
    return nodemailer.createTransport({
        service: 'gmail',
        auth: {
            user: account.user,
            pass: account.pass
        }
    });
}

// 次のアカウントに切り替えるべきエラーか（送信上限・認証・接続エラー）
function shouldFailover(error) {
    const code = error && error.code;                 // EAUTH, ECONNECTION, ETIMEDOUT, ESOCKET 等
    const responseCode = error && error.responseCode; // SMTP数値: 421,450,454,535,550,552 等
    const msg = (error && error.message) || '';
    const codes = ['EAUTH', 'ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'ECONNRESET', 'ECONNREFUSED', 'EDNS'];
    if (code && codes.includes(code)) return true;
    if (responseCode && [421, 450, 454, 535, 550, 552].includes(responseCode)) return true;
    return /quota|rate limit|450|535|550|421/i.test(msg); // 後方互換
}

// 既知の恒久エラー（上限到達・認証拒否）は24h停止。一時的な接続エラーは停止せず次へ回すだけ
function isPersistentError(error) {
    const responseCode = error && error.responseCode;
    const msg = (error && error.message) || '';
    if (error && error.code === 'EAUTH') return true;
    if (responseCode && [421, 450, 535, 550, 552].includes(responseCode)) return true;
    return /quota|rate limit|450|535|550|421/i.test(msg);
}

async function sendEmailWithFailover(mailOptions, initialAccountKey = accountKeys[currentAccountIndex]) {
    try { return await sendEmailWithFailoverInternal(mailOptions, initialAccountKey); }
    catch (error) { await operations.signal('mail_failure'); throw error; }
}

async function sendEmailWithFailoverInternal(mailOptions, initialAccountKey) {
    let currentAccountKey = initialAccountKey;
    let attempts = 0;
    const maxAttempts = accountKeys.length;

    while (attempts < maxAttempts) {
        try {
            const transporter = createTransporter(currentAccountKey);
            mailOptions.from = emailAccounts[currentAccountKey].user;
            const result = await transporter.sendMail(mailOptions);
            console.log(`メール送信成功 (${currentAccountKey}): ${result.messageId}`);
            return result;
        } catch (error) {
            console.error(`メール送信エラー (${currentAccountKey}):`, error);
            if (shouldFailover(error)) {
                console.log(`アカウント${currentAccountKey}で送信できません。次のアカウントに切り替えます。`);
                if (isPersistentError(error)) {
                    // 上限到達・認証拒否などは24時間このアカウントを停止
                    emailAccounts[currentAccountKey].active = false;
                    setTimeout(() => {
                        emailAccounts[currentAccountKey].active = true;
                        console.log(`アカウント${currentAccountKey}を再有効化しました`);
                    }, 24 * 60 * 60 * 1000);
                }

                try {
                    currentAccountKey = getNextActiveAccount();
                    console.log(`次のアカウント${currentAccountKey}に切り替えました`);
                } catch (e) {
                    throw new Error('すべてのメールアカウントが利用できません。後でもう一度お試しください。');
                }
            } else {
                // 宛先不正(EENVELOPE)など、アカウントを替えても無意味なエラーはそのまま
                throw error;
            }
        }
        attempts++;
    }
    throw new Error('最大試行回数に達しました。メールを送信できませんでした。');
}

// QRコード生成関数
async function generateQRCodeDataURL(qrData) {
    return await QRCode.toDataURL(qrData);
}

// ダッシュボード等で使用する共通関数
// (以前の招待コード生成関数などは削除済み)

// ログインエンドポイント (レート制限付き)
app.post('/api/login', loginLimiter, async (req, res, next) => {
    try {
        const { username, password } = req.body;
        const user = await User.findOne({ where: { username } });

        if (user && await bcrypt.compare(password, user.password)) {
            const token = jwt.sign(
                { id: user.id, username: user.username, role: user.role },
                process.env.JWT_SECRET,
                { expiresIn: '12h' } // 受付端末が開催時間中（朝〜夕方）に失効しないよう12時間
            );
            await logAudit({ user: { username: user.username, role: user.role }, ip: req.ip }, 'login', `role=${user.role}`);
            res.json({ success: true, token });
        } else {
            await operations.signal('admin_login_failure');
            res.status(401).json({ success: false, message: '無効な資格情報' });
        }
    } catch (error) {
        next(error);
    }
});

// レポートエンドポイント (管理者のみ) — GuestSlot ベース
app.get('/api/report', authenticateToken, authorizeRole(['admin']), async (req, res, next) => {
    try {
        const slotsRaw = await GuestSlot.findAll({ raw: true });
        const studentsRaw = await Student.findAll({ raw: true });

        const slots = slotsRaw.map(s => ({
            ...s,
            student_name: decrypt(s.student_name),
            student_email: decryptDeterministic(s.student_email)
        }));
        const students = studentsRaw.map(s => ({
            ...s,
            email: decryptDeterministic(s.email),
            grade_class: decrypt(s.grade_class),
            name: decrypt(s.name)
        }));

        const totalSlots = slots.length;
        const checkedInCount = slots.filter(s => s.used).length;
        const unusedCount = slots.filter(s => !s.used).length;
        const totalStudents = students.length;

        // 時間帯別・日別入場者数 (checked_in_at ベース)
        const hourlyDataMap = {};
        const dailyDataMap = {};

        slots.forEach(s => {
            if (s.used && s.checked_in_at) {
                // サーバーはUTCで動くため、日本時間(UTC+9)に変換してから時刻・日付を取り出す
                const jst = new Date(new Date(s.checked_in_at).getTime() + 9 * 60 * 60 * 1000);
                const hour = jst.getUTCHours();
                const day = jst.toISOString().split('T')[0];

                hourlyDataMap[hour] = (hourlyDataMap[hour] || 0) + 1;
                dailyDataMap[day] = (dailyDataMap[day] || 0) + 1;
            }
        });

        const hourlyData = Object.keys(hourlyDataMap).map(h => ({ hour: parseInt(h), count: hourlyDataMap[h] })).sort((a, b) => a.hour - b.hour);
        const dailyData = Object.keys(dailyDataMap).map(d => ({ date: d, count: dailyDataMap[d] })).sort((a, b) => a.date.localeCompare(b.date));

        // ピーク時間帯
        let peakTime = 'データなし';
        if (hourlyData.length > 0) {
            const maxCountEntry = hourlyData.reduce((prev, current) => (prev.count > current.count) ? prev : current);
            peakTime = `${maxCountEntry.hour}:00 - ${maxCountEntry.hour + 1}:00`;
        }

        // 最新入場
        const checkedInSlots = slots.filter(s => s.used && s.checked_in_at);
        const latestSlot = checkedInSlots.sort((a, b) => new Date(b.checked_in_at) - new Date(a.checked_in_at))[0];
        const latestCheckin = latestSlot ? latestSlot.checked_in_at : null;

        // 生徒別統計
        const studentStatsMap = {};
        slots.forEach(s => {
            const key = s.student_email || 'unknown';
            if (!studentStatsMap[key]) {
                studentStatsMap[key] = { name: s.student_name || key, total: 0, checkedIn: 0 };
            }
            studentStatsMap[key].total++;
            if (s.used) studentStatsMap[key].checkedIn++;
        });
        const studentStats = Object.values(studentStatsMap).sort((a, b) => b.total - a.total);

        // クラス別統計
        const classStatsMap = {};
        const studentClassMap = {};
        students.forEach(s => {
            if (s.grade_class) studentClassMap[s.email] = s.grade_class;
        });
        slots.forEach(s => {
            const gc = studentClassMap[s.student_email] || '未設定';
            if (!classStatsMap[gc]) classStatsMap[gc] = { grade_class: gc, total: 0, checkedIn: 0, students: new Set() };
            classStatsMap[gc].total++;
            if (s.used) classStatsMap[gc].checkedIn++;
            classStatsMap[gc].students.add(s.student_email);
        });
        const classStats = Object.values(classStatsMap).map(c => ({
            grade_class: c.grade_class, total: c.total, checkedIn: c.checkedIn, studentCount: c.students.size
        })).sort((a, b) => a.grade_class.localeCompare(b.grade_class, 'ja'));

        res.json({
            total_slots: totalSlots,
            checked_in_count: checkedInCount,
            unused_count: unusedCount,
            total_students: totalStudents,
            hourly_data: hourlyData,
            daily_data: dailyData,
            peak_time: peakTime,
            latest_checkin: latestCheckin,
            student_stats: studentStats,
            class_stats: classStats,
        });
    } catch (error) {
        next(error);
    }
});

// QRコード検証エンドポイント (認証必須)
app.post('/api/verify', authenticateToken, async (req, res, next) => {
    try {
        const { qrData } = req.body;
        let token = null;

        try {
            const url = new URL(qrData);
            token = url.searchParams.get('token');
        } catch (e) {
            return res.status(400).json({ message: '無効なQRコードデータです。' });
        }

        if (!token) {
            return res.status(400).json({ message: 'QRコードに有効なトークンが含まれていません。' });
        }

        const slot = await GuestSlot.findOne({ where: { token } });

        if (!slot) {
            return res.status(404).json({ message: '招待リンクが見つかりません。' });
        }

        // used=false の行だけを更新する条件付きUPDATEで、同一QRの同時読み取りでも
        // 入場承認が1回しか成立しないことを保証する
        const [affectedCount] = await GuestSlot.update(
            { used: true, checked_in_at: new Date().toISOString() },
            { where: { token, used: false } }
        );

        if (affectedCount === 0) {
            await operations.signal('duplicate_scan');
            return res.json({
                message: '既に入場済みです。',
                slot: {
                    guest_name: slot.guest_name,
                    student_name: slot.student_name,
                    status: 'checked-in'
                }
            });
        }

        await logAudit(req, 'checkin.scan', `slotId=${slot.id}`);
        return res.json({
            message: '入場が承認されました。',
            slot: {
                guest_name: slot.guest_name,
                student_name: slot.student_name,
                status: 'checked-in'
            }
        });
    } catch (error) {
        next(error);
    }
});

// 管理者: guest_slots一覧 (reception, scannerも閲覧可)
app.get('/api/admin/guest-slots', authenticateToken, authorizeRole(['admin', 'reception', 'scanner']), async (req, res, next) => {
    try {
        const slotsRaw = await GuestSlot.findAll({ raw: true });
        const studentsRaw = await Student.findAll({ raw: true });

        const slots = slotsRaw.map(s => ({
            ...s,
            student_name: decrypt(s.student_name),
            guest_name: decrypt(s.guest_name),
            student_email: decryptDeterministic(s.student_email),
            grade_class: decrypt(s.grade_class)
        }));
        const students = studentsRaw.map(s => ({
            ...s,
            name: decrypt(s.name),
            email: decryptDeterministic(s.email),
            grade_class: decrypt(s.grade_class)
        }));

        const classMap = {};
        students.forEach(s => { if (s.grade_class) classMap[s.email] = s.grade_class; });
        
        const slotsWithClass = slots.map(s => ({
            ...s,
            grade_class: classMap[s.student_email] || null
        }));
        res.json({ slots: slotsWithClass });
    } catch (error) {
        next(error);
    }
});

// 管理者: guest_slot 手動チェックイン (reception, scannerも操作可)
app.post('/api/admin/guest-slots/:id/check-in', authenticateToken, authorizeRole(['admin', 'reception', 'scanner']), async (req, res, next) => {
    try {
        const { id } = req.params;
        const slot = await GuestSlot.findOne({ where: { id } });
        if (!slot) return res.status(404).json({ message: 'スロットが見つかりません。' });
        const [affectedCount] = await GuestSlot.update(
            { used: true, checked_in_at: new Date().toISOString() },
            { where: { id, used: false } }
        );
        if (affectedCount === 0) return res.json({ message: '既に入場済みです。' });
        await logAudit(req, 'checkin', `slotId=${id}`);
        res.json({ message: 'チェックイン完了' });
    } catch (error) {
        next(error);
    }
});


// (以前の予約削除エンドポイントなどは削除済み)

// ===== 拡張管理者API =====

// 生徒一覧（招待スロット数付き）
app.get('/api/admin/students', authenticateToken, authorizeRole(['admin']), async (req, res, next) => {
    try {
        const studentsRaw = await Student.findAll({ raw: true });
        const slotsRaw = await GuestSlot.findAll({ raw: true });
        const result = studentsRaw.map(s => {
            const mySlots = slotsRaw.filter(sl => sl.student_email === s.email);
            return {
                id: s.id,
                name: decrypt(s.name),
                email: decryptDeterministic(s.email),
                grade_class: decrypt(s.grade_class) || null,
                createdAt: s.createdAt,
                totalSlots: mySlots.length,
                usedSlots: mySlots.filter(sl => sl.used).length,
                max_slots: s.max_guest_slots || null,
                slots: mySlots.map(sl => ({
                    id: sl.id,
                    guest_name: decrypt(sl.guest_name),
                    used: sl.used,
                    checked_in_at: sl.checked_in_at,
                    createdAt: sl.createdAt,
                    token: sl.token
                }))
            };
        });
        res.json({ students: result });
    } catch (error) { next(error); }
});

// 生徒情報編集（名前、個別枠数）
app.put('/api/admin/students/:id', authenticateToken, authorizeRole(['admin']), async (req, res, next) => {
    try {
        const { name, max_guest_slots } = req.body;
        const student = await Student.findOne({ where: { id: req.params.id } });
        if (!student) return res.status(404).json({ message: '生徒が見つかりません。' });
        
        const updates = {};
        if (name) updates.name = name;
        if (max_guest_slots !== undefined) updates.max_guest_slots = max_guest_slots === '' ? null : parseInt(max_guest_slots, 10);
        if (req.body.grade_class !== undefined) updates.grade_class = req.body.grade_class || null;
        
        await Student.update(updates, { where: { id: req.params.id } });
        await logAudit(req, 'student.update', `studentId=${req.params.id}`);
        res.json({ message: '生徒情報を更新しました。' });
    } catch (error) { next(error); }
});

// 生徒削除（関連スロットごと削除）
app.delete('/api/admin/students/:id', authenticateToken, authorizeRole(['admin']), async (req, res, next) => {
    try {
        const student = await Student.findOne({ where: { id: req.params.id } });
        if (!student) return res.status(404).json({ message: '生徒が見つかりません。' });
        await GuestSlot.destroy({ where: { student_email: encryptDeterministic(student.email) } });
        await Student.destroy({ where: { id: req.params.id } });
        await logAudit(req, 'student.delete', `studentId=${req.params.id}`);
        res.json({ message: `${student.name} のアカウントと招待スロットを削除しました。` });
    } catch (error) { next(error); }
});

// ゲストスロット削除
app.delete('/api/admin/guest-slots/:id', authenticateToken, authorizeRole(['admin']), async (req, res, next) => {
    try {
        const deleted = await GuestSlot.destroy({ where: { id: req.params.id } });
        if (deleted > 0) {
            await logAudit(req, 'slot.delete', `slotId=${req.params.id}`);
            res.json({ message: 'スロットを削除しました。' });
        }
        else res.status(404).json({ message: 'スロットが見つかりません。' });
    } catch (error) { next(error); }
});

// 管理者によるゲスト強制追加
app.post('/api/admin/students/:id/guest-slots', authenticateToken, authorizeRole(['admin']), async (req, res, next) => {
    try {
        const { guest_name } = req.body;
        if (!guest_name || guest_name.trim() === '') {
            return res.status(400).json({ message: '名前を入力してください。' });
        }
        if (guest_name.trim().length > 50) {
            return res.status(400).json({ message: 'ゲストの名前は50文字以内で入力してください。' });
        }

        const student = await Student.findOne({ where: { id: req.params.id } });
        if (!student) return res.status(404).json({ message: '生徒が見つかりません。' });

        const crypto = require('crypto');
        const token = crypto.randomBytes(24).toString('hex');
        const slot = await GuestSlot.create({
            id: crypto.randomBytes(8).toString('hex'),
            token,
            student_email: student.email,
            student_name: student.name,
            guest_name: escapeHtml(guest_name.trim()),
            used: false
        });

        await logAudit(req, 'slot.create', `studentId=${req.params.id} slotId=${slot.id}`);
        res.json({ message: 'ゲストを追加しました。', slot });
    } catch (error) { next(error); }
});

// 管理者によるゲスト名修正
app.put('/api/admin/guest-slots/:id', authenticateToken, authorizeRole(['admin']), async (req, res, next) => {
    try {
        const { guest_name } = req.body;
        if (!guest_name || guest_name.trim() === '') {
            return res.status(400).json({ message: '名前を入力してください。' });
        }
        if (guest_name.trim().length > 50) {
            return res.status(400).json({ message: 'ゲストの名前は50文字以内で入力してください。' });
        }

        const slot = await GuestSlot.findOne({ where: { id: req.params.id } });
        if (!slot) return res.status(404).json({ message: '指定された招待枠が見つかりません。' });

        await GuestSlot.update({ guest_name: escapeHtml(guest_name.trim()) }, { where: { id: req.params.id } });
        res.json({ message: 'ゲスト名を更新しました。' });
    } catch (error) { next(error); }
});

// チェックイン取り消し (reception も操作可)
app.post('/api/admin/guest-slots/:id/uncheck-in', authenticateToken, authorizeRole(['admin', 'reception']), async (req, res, next) => {
    try {
        const slot = await GuestSlot.findOne({ where: { id: req.params.id } });
        if (!slot) return res.status(404).json({ message: 'スロットが見つかりません。' });
        await GuestSlot.update({ used: false, checked_in_at: null }, { where: { id: req.params.id } });
        await logAudit(req, 'checkin.undo', `slotId=${req.params.id}`);
        res.json({ message: 'チェックインを取り消しました。' });
    } catch (error) { next(error); }
});

const festivalSettingKeys = ['systemName', 'festivalDates'];

app.get('/api/festival-settings', async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    try {
        res.json(await readConfigs(festivalSettingKeys));
    } catch (error) { next(error); }
});

// システム設定取得
app.get('/api/admin/settings', authenticateToken, authorizeRole(['admin']), async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    try {
        const [settings, totalStudents, totalSlots, checkedInSlots] = await Promise.all([
            readConfigs([...festivalSettingKeys, 'guestSlotsPerStudent']),
            Student.count(),
            GuestSlot.count(),
            GuestSlot.count({ where: { used: true } })
        ]);
        res.json({
            ...settings,
            guestSlotsPerStudent: parseInt(settings.guestSlotsPerStudent, 10),
            totalStudents,
            totalSlots,
            checkedInSlots
        });
    } catch (error) { next(error); }
});

// システム設定の更新 (システム名・招待枠数・開催日)
app.put('/api/admin/settings', authenticateToken, authorizeRole(['admin']), async (req, res, next) => {
    try {
        const { systemName, guestSlotsPerStudent, festivalDates } = req.body;
        const settings = {};

        if (systemName !== undefined) {
            const name = typeof systemName === 'string' ? systemName.trim() : '';
            if (!name || name.length > 100) {
                return res.status(400).json({ message: 'システム名は1〜100文字で入力してください。' });
            }
            settings.systemName = name;
        }

        if (guestSlotsPerStudent !== undefined) {
            const slots = Number(guestSlotsPerStudent);
            if (!['number', 'string'].includes(typeof guestSlotsPerStudent) || !Number.isInteger(slots) || slots < 1 || slots > 50) {
                return res.status(400).json({ message: '生徒あたり招待枠数は1〜50の整数で入力してください。' });
            }
            settings.guestSlotsPerStudent = slots;
        }

        if (festivalDates !== undefined) {
            const dates = typeof festivalDates === 'string' ? festivalDates.split(',').map(date => date.trim()) : [];
            const valid = dates.length > 0 && dates.every(date => {
                if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
                const parsed = new Date(date);
                return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
            });
            if (!valid) {
                return res.status(400).json({ message: '開催日は実在する日付を YYYY-MM-DD 形式のカンマ区切りで入力してください。' });
            }
            settings.festivalDates = [...new Set(dates)].sort().join(',');
        }

        const entries = Object.entries(settings);
        if (entries.length === 0) {
            return res.status(400).json({ message: '変更内容がありません。' });
        }

        await setConfigs(settings);
        await logAudit(req, 'settings.update', entries.map(([key, value]) => `${key}=${value}`).join(' / '));
        res.json({ message: 'システム設定を更新しました。', settings });
    } catch (error) { next(error); }
});

// 管理者パスワード変更
app.post('/api/admin/change-password', authenticateToken, authorizeRole(['admin']), async (req, res, next) => {
    try {
        const { currentPassword, newPassword } = req.body;
        if (!currentPassword || !newPassword)
            return res.status(400).json({ message: '現在のパスワードと新しいパスワードを入力してください。' });
        if (newPassword.length < 8)
            return res.status(400).json({ message: 'パスワードは8文字以上で設定してください。' });
        const admin = await User.findOne({ where: { username: req.user.username } });
        if (!admin) return res.status(404).json({ message: '管理者が見つかりません。' });
        const isValid = await bcrypt.compare(currentPassword, admin.password);
        if (!isValid) return res.status(401).json({ message: '現在のパスワードが正しくありません。' });
        const hashed = await bcrypt.hash(newPassword, 10);
        await User.update({ password: hashed }, { where: { username: req.user.username } });
        await logAudit(req, 'password.change', `username=${req.user.username}`);
        res.json({ message: 'パスワードを変更しました。' });
    } catch (error) { next(error); }
});

// ====== アカウント管理 (admin専用) ======
app.get('/api/admin/accounts', authenticateToken, authorizeRole(['admin']), async (req, res, next) => {
    try {
        const users = await User.findAll({ attributes: ['id', 'username', 'role', 'createdAt'] });
        res.json({ accounts: users });
    } catch (error) { next(error); }
});

app.post('/api/admin/accounts', authenticateToken, authorizeRole(['admin']), async (req, res, next) => {
    try {
        const { username, password, role } = req.body;
        if (!username || !password || !role) return res.status(400).json({ message: '入力が不足しています。' });
        const allowedRoles = ['admin', 'reception', 'scanner', 'developer'];
        if (!allowedRoles.includes(role)) return res.status(400).json({ message: '不正な権限が指定されました。' });
        if (password.length < 8) return res.status(400).json({ message: 'パスワードは8文字以上で設定してください。' });

        const existing = await User.findOne({ where: { username } });
        if (existing) return res.status(400).json({ message: 'そのユーザー名は既に使用されています。' });

        const hashed = await bcrypt.hash(password, 10);
        await User.create({ username, password: hashed, role });
        await logAudit(req, 'account.create', `username=${username} role=${role}`);
        res.json({ message: 'アカウントを作成しました。' });
    } catch (error) { next(error); }
});

app.delete('/api/admin/accounts/:id', authenticateToken, authorizeRole(['admin']), async (req, res, next) => {
    try {
        const { id } = req.params;
        const user = await User.findByPk(id);
        if (!user) return res.status(404).json({ message: 'アカウントが見つかりません。' });
        if (user.username === req.user.username) {
            return res.status(400).json({ message: '自分自身のアカウントは削除できません。' });
        }
        await User.destroy({ where: { id } });
        await logAudit(req, 'account.delete', `username=${user.username} role=${user.role}`);
        res.json({ message: 'アカウントを削除しました。' });
    } catch (error) { next(error); }
});

// CSVエクスポート（ゲストスロット全件）
app.get('/api/admin/export/csv', authenticateToken, authorizeRole(['admin']), async (req, res, next) => {
    try {
        const slotsRaw = await GuestSlot.findAll({ raw: true });
        const studentsRaw = await Student.findAll({ raw: true });
        const classMap = {};
        studentsRaw.forEach(s => { 
            const email = decryptDeterministic(s.email);
            const cls = decrypt(s.grade_class);
            classMap[email] = cls || ''; 
        });

        const rows = [['ゲスト名', '招待した生徒', '学年クラス', '生徒メール', '入場済み', 'チェックイン日時', '作成日時']];
        slotsRaw.forEach(s => {
            const guest_name = decrypt(s.guest_name);
            const student_name = decrypt(s.student_name);
            const student_email = decryptDeterministic(s.student_email);
            rows.push([
                guest_name, student_name || '', classMap[student_email] || '', student_email || '',
                s.used ? '済み' : '未', s.checked_in_at || '', s.createdAt
            ]);
        });
        const csv = rows.map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="guest_list.csv"');
        res.send('\uFEFF' + csv); // UTF-8 BOM for Excel
    } catch (error) { next(error); }
});

// レポートデータエクスポートエンドポイント (廃止)
app.get('/api/export-report', authenticateToken, authorizeRole(['admin']), async (req, res, next) => {
    res.status(404).json({ message: 'This endpoint is deprecated.' });
});

// ====== 操作履歴 (監査ログ) ======
app.get('/api/admin/audit-logs', authenticateToken, authorizeRole(['admin']), async (req, res, next) => {
    try {
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const pageSize = Math.min(200, Math.max(1, parseInt(req.query.pageSize, 10) || 50));
        const where = {};
        if (req.query.action) where.action = req.query.action;
        const { count, rows } = await AuditLog.findAndCountAll({
            where,
            order: [['createdAt', 'DESC']],
            limit: pageSize,
            offset: (page - 1) * pageSize
        });
        res.json({ logs: rows, total: count, page, pageSize });
    } catch (error) { next(error); }
});

// ====== データ初期化 (本番でも admin/developer が実行可能・confirm必須) ======
app.post('/api/admin/data/reset', authenticateToken, authorizeRole(['admin']), async (req, res, next) => {
    try {
        const { confirm, mode } = req.body;
        if (confirm !== 'RESET') {
            return res.status(400).json({ message: '確認文字列が正しくありません。「RESET」と入力してください。' });
        }
        if (mode === 'slots_only') {
            await GuestSlot.destroy({ where: {}, truncate: true, cascade: true });
            await logAudit(req, 'data.reset', 'mode=slots_only');
            return res.json({ message: '招待スロットを全て削除しました。' });
        }
        // mode === 'all'
        await GuestSlot.destroy({ where: {}, truncate: true, cascade: true });
        await Student.destroy({ where: {}, truncate: true, cascade: true });
        await logAudit(req, 'data.reset', 'mode=all');
        res.json({ message: 'ゲスト・生徒データを全て削除しました。(アカウントは保持されます)' });
    } catch (error) { next(error); }
});

// ====== 生徒CSVインポート ======
// ヘッダ必須: email,name,grade_class[,max_guest_slots]
app.post('/api/admin/import/students', authenticateToken, authorizeRole(['admin']), upload.single('file'), async (req, res, next) => {
    try {
        if (!req.file) return res.status(400).json({ message: 'CSVファイルが選択されていません。' });

        // BOM除去してパース
        const text = req.file.buffer.toString('utf8').replace(/^﻿/, '');
        const records = await new Promise((resolve, reject) => {
            const out = [];
            const stream = require('stream').Readable.from(text);
            stream.pipe(csvParser())
                .on('data', (row) => out.push(row))
                .on('end', () => resolve(out))
                .on('error', reject);
        });

        let created = 0, updated = 0, skipped = 0;
        const errors = [];
        const seenEmails = new Set();

        for (let i = 0; i < records.length; i++) {
            const rowNum = i + 2; // ヘッダ行を考慮
            const r = records[i];
            try {
                const email = String(r.email || '').trim().toLowerCase();
                const name = String(r.name || '').trim();
                const grade_class = r.grade_class !== undefined ? String(r.grade_class).trim() : undefined;
                const hasMaxSlots = r.max_guest_slots !== undefined && String(r.max_guest_slots).trim() !== '';
                const maxSlots = hasMaxSlots ? parseInt(r.max_guest_slots, 10) : undefined;

                if (!email || !name) { skipped++; errors.push({ row: rowNum, message: 'email または name が空です。' }); continue; }
                if (!email.endsWith(ALLOWED_DOMAIN)) { skipped++; errors.push({ row: rowNum, message: `ドメインが ${ALLOWED_DOMAIN} ではありません。` }); continue; }
                if (seenEmails.has(email)) { skipped++; errors.push({ row: rowNum, message: 'CSV内で重複したメールです。' }); continue; }
                if (hasMaxSlots && (!Number.isInteger(maxSlots) || maxSlots < 0 || maxSlots > 50)) {
                    skipped++; errors.push({ row: rowNum, message: 'max_guest_slots は0〜50の整数で指定してください。' }); continue;
                }
                seenEmails.add(email);

                const existing = await Student.findOne({ where: { email } });
                if (existing) {
                    existing.name = escapeHtml(name);
                    if (grade_class !== undefined) existing.grade_class = grade_class ? escapeHtml(grade_class) : null;
                    if (hasMaxSlots) existing.max_guest_slots = maxSlots;
                    await existing.save();
                    updated++;
                } else {
                    await Student.create({
                        id: crypto.randomBytes(8).toString('hex'),
                        email,
                        name: escapeHtml(name),
                        grade_class: grade_class ? escapeHtml(grade_class) : null,
                        max_guest_slots: hasMaxSlots ? maxSlots : null
                    });
                    created++;
                }
            } catch (rowErr) {
                skipped++;
                errors.push({ row: rowNum, message: rowErr.message });
            }
        }

        await logAudit(req, 'students.import', `created=${created} updated=${updated} skipped=${skipped}`);
        res.json({ created, updated, skipped, errors });
    } catch (error) { next(error); }
});

// ====== メール設定: 状態確認 ======
app.get('/api/admin/email/status', authenticateToken, authorizeRole(['admin']), (req, res, next) => {
    try {
        const maskEmail = (e) => {
            if (!e) return null;
            const [local, domain] = e.split('@');
            if (!domain) return '***';
            const head = local.slice(0, 2);
            return `${head}${'*'.repeat(Math.max(1, local.length - 2))}@${domain}`;
        };
        const accounts = Object.keys(emailAccounts).map(key => ({
            key,
            user: maskEmail(emailAccounts[key].user),
            configured: !!(emailAccounts[key].user && emailAccounts[key].pass),
            active: emailAccounts[key].active
        }));
        res.json({ accounts });
    } catch (error) { next(error); }
});

// ====== メール設定: テスト送信 ======
app.post('/api/admin/email/test', authenticateToken, authorizeRole(['admin']), async (req, res, next) => {
    try {
        const { to } = req.body;
        if (!to || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(to).trim())) {
            return res.status(400).json({ message: '有効な宛先メールアドレスを入力してください。' });
        }
        const systemName = await getConfig('systemName', { fresh: true });
        await sendEmailWithFailover({
            to: String(to).trim(),
            subject: `[${systemName}] テストメール`,
            html: `<p>これは管理画面からのテストメールです。</p><p>このメールが届いていれば、メール送信設定は正常に動作しています。</p><p>送信日時: ${new Date().toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })}</p>`
        });
        const maskedTo = String(to).trim().replace(/^(.{2}).*(@.*)$/, '$1***$2');
        await logAudit(req, 'email.test', `to=${maskedTo}`);
        res.json({ message: 'テストメールを送信しました。' });
    } catch (error) {
        console.error('テストメール送信エラー:', error.message);
        res.status(500).json({ message: 'テストメールの送信に失敗しました: ' + error.message });
    }
});

// ===== テスト支援機能 API (管理者のみ・本番環境では無効) =====

app.use('/api/admin/test', authenticateToken, (req, res, next) => {
    // 本番環境では developer ロールのみテスト機能を利用可能
    if (IS_PRODUCTION && req.user.role !== 'developer') {
        return res.status(403).json({ message: 'テスト機能は本番環境では無効です。' });
    }
    next();
});

// データ削除
app.post('/api/admin/test/clear', authenticateToken, authorizeRole(['admin']), async (req, res, next) => {
    try {
        const { mode } = req.body; // "test_only" or "all"
        
        if (mode === 'all') {
            // 全消去
            await GuestSlot.destroy({ where: {}, truncate: true, cascade: true });
            await Student.destroy({ where: {}, truncate: true, cascade: true });
            res.json({ message: 'データベースの全データを消去し、リセットしました。' });
        } else {
            // テストデータのみ削除
            const allStudents = await Student.findAll();
            const testStudents = allStudents.filter(s => s.name && s.name.startsWith('テスト生徒'));
            const testEmails = testStudents.map(s => s.email);
            
            if (testEmails.length > 0) {
                await GuestSlot.destroy({ where: { student_email: { [Op.in]: testEmails.map(e => encryptDeterministic(e)) } } });
                await Student.destroy({ where: { email: { [Op.in]: testEmails.map(e => encryptDeterministic(e)) } } });
            }
            
            res.json({ message: 'テストデータを消去しました。' });
        }
    } catch (error) { next(error); }
});

// 固定OTPモードの切り替え
app.post('/api/admin/test/toggle-otp', authenticateToken, authorizeRole(['admin']), async (req, res, next) => {
    try {
        const { enabled } = req.body;
        isFixedOtpMode = !!enabled;
        res.json({ 
            enabled: isFixedOtpMode, 
            message: isFixedOtpMode ? "テストモードを有効にしました。全生徒が「123456」でログイン可能です。" : "テストモードを無効にしました（通常運用）。"
        });
    } catch (error) { next(error); }
});

// モード状態の取得
app.get('/api/admin/test/status', authenticateToken, authorizeRole(['admin']), async (req, res, next) => {
    res.json({ isFixedOtpMode });
});

// (旧システムの /api/reservation-status は廃止: Reservationモデルが存在せず常に500を返していた)

// ルート定義 (重複を解消)
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'server/public/guest/index.html'));
});

app.get('/admin', (req, res) => {
    res.sendFile(path.join(__dirname, 'server/public/admin/index.html'));
});

app.get('/guest/verify', (req, res) => {
    res.sendFile(path.join(__dirname, 'server/public/guest/verify.html'));
});

app.get('/student', (req, res) => {
    res.sendFile(path.join(__dirname, 'server/public/student/index.html'));
});

// ===== 生徒本人確認 (OTP) =====

const ALLOWED_DOMAIN = '@biblos.ac.jp';
const STUDENT_JWT_SECRET = process.env.JWT_SECRET + '_student';

// テスト用アカウント(test_student_*)は本番では一切認証させない
// （固定OTPのテストデータがDBに残っていた場合にバックドア化するのを防ぐ）
const isBlockedTestEmail = (email) => IS_PRODUCTION && email.startsWith('test_student_');

// 学校配布アドレスのローカル部は必ず英字で始まる（生徒: g/r/b + 数字、職員: m_fujii 等）。
// 接頭辞の英字を付け忘れて数字だけ（例: 2026330@biblos.ac.jp）になっていると
// 実在しないアドレスとなり、OTPメールが配信失敗(バウンス)する。送信前に弾く。
const INVALID_LOCAL_PART_MSG = '学校メールアドレスの形式が正しくありません。先頭にアルファベット（学年の記号）が付きます（例: b2026123@biblos.ac.jp）。番号だけになっていないか確認してください。';
const hasValidSchoolLocalPart = (email) => /^[a-z]/.test(email);

// ログイン用OTP送信（既存アカウント、メールのみ）
app.post('/api/student/login-otp', otpLimiter, [
    body('email').isEmail().withMessage('有効なメールアドレスを入力してください')
], async (req, res, next) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ message: errors.array()[0].msg });
        }

        const normalizedEmail = req.body.email.trim().toLowerCase();

        if (!normalizedEmail.endsWith(ALLOWED_DOMAIN) || isBlockedTestEmail(normalizedEmail)) {
            return res.status(403).json({ message: `学校配布のメールアドレス（${ALLOWED_DOMAIN}）のみ使用できます。` });
        }

        if (!hasValidSchoolLocalPart(normalizedEmail)) {
            return res.status(400).json({ message: INVALID_LOCAL_PART_MSG });
        }

        const student = await Student.findOne({ where: { email: encryptDeterministic(normalizedEmail) } });
        if (!student) {
            return res.status(404).json({ message: 'このメールアドレスで登録されたアカウントが見つかりません。初回は「新規登録」から登録してください。' });
        }

        const otp = Math.floor(100000 + Math.random() * 900000).toString();
        const otpExpiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

        await Student.upsertOtp(normalizedEmail, student.name, otp, otpExpiresAt);

        const isTestAccount = !IS_PRODUCTION && normalizedEmail.startsWith('test_student_');
        const skipEmail = !IS_PRODUCTION && (isFixedOtpMode || isTestAccount);

        if (skipEmail) {
            console.log(`[TEST MODE] Skip sending login OTP email to: ${normalizedEmail}. Use code: ${otp}`);
        } else {
            const mailOptions = {
                to: normalizedEmail,
                subject: `${await getConfig('systemName', { fresh: true })} ログイン認証コード`,
                html: `
                    <p>${escapeHtml(student.name)} さん</p>
                    <p>以下の認証コードを入力してください。</p>
                    <p style="font-size: 2rem; font-weight: bold; letter-spacing: 0.3em;">${otp}</p>
                    <p>このコードは<strong>10分間</strong>有効です。</p>
                    <p>このメールに心当たりがない場合は無視してください。</p>
                `
            };
            try {
                await sendEmailWithFailover(mailOptions);
            } catch (emailError) {
                console.error('ログインOTPメール送信エラー:', emailError.message);
                return res.status(500).json({ message: 'メールの送信に失敗しました。しばらくしてから再度お試しください。' });
            }
        }

        const successMsg = skipEmail 
            ? '【テストモード】認証コード 123456 でログインしてください。' 
            : 'OTPを送信しました。メールをご確認ください。';
        res.json({ message: successMsg, name: student.name });
    } catch (error) {
        next(error);
    }
});

// OTP送信
app.post('/api/student/request-otp', otpLimiter, [
    body('email').isEmail().withMessage('有効なメールアドレスを入力してください'),
    body('name').isString().trim().notEmpty().withMessage('名前は必須です'),
    body('grade_class').isString().trim().notEmpty().withMessage('学年クラスは必須です')
], async (req, res, next) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ message: errors.array()[0].msg });
        }

        const { email, name, grade_class } = req.body;
        const normalizedEmail = email.trim().toLowerCase();

        // ドメイン制限
        if (!normalizedEmail.endsWith(ALLOWED_DOMAIN) || isBlockedTestEmail(normalizedEmail)) {
            return res.status(403).json({ message: `学校配布のメールアドレス（${ALLOWED_DOMAIN}）のみ使用できます。` });
        }

        // ローカル部の形式チェック（接頭辞の英字付け忘れによる存在しないアドレスへの誤送信を防止）
        if (!hasValidSchoolLocalPart(normalizedEmail)) {
            return res.status(400).json({ message: INVALID_LOCAL_PART_MSG });
        }

        // OTP生成 (6桁)
        const otp = Math.floor(100000 + Math.random() * 900000).toString();
        const otpExpiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString(); // 10分後

        await Student.upsertOtp(normalizedEmail, escapeHtml(name.trim()), otp, otpExpiresAt, escapeHtml(grade_class.trim()));

        const isTestAccount = !IS_PRODUCTION && normalizedEmail.startsWith('test_student_');
        const skipEmail = !IS_PRODUCTION && (isFixedOtpMode || isTestAccount);

        if (skipEmail) {
            console.log(`[TEST MODE] Skip sending Student Registration OTP email to: ${normalizedEmail}. Use code: ${otp}`);
        } else {
            // メール送信
            const mailOptions = {
                to: normalizedEmail,
                subject: `${await getConfig('systemName', { fresh: true })} 生徒認証コード`,
                html: `
                    <p>${escapeHtml(name.trim())} さん</p>
                    <p>以下の認証コードを入力してください。</p>
                    <p style="font-size: 2rem; font-weight: bold; letter-spacing: 0.3em;">${otp}</p>
                    <p>このコードは<strong>10分間</strong>有効です。</p>
                    <p>このメールに心当たりがない場合は無視してください。</p>
                `
            };

            try {
                await sendEmailWithFailover(mailOptions);
            } catch (emailError) {
                console.error('OTPメール送信エラー:', emailError.message);
                return res.status(500).json({ message: 'メールの送信に失敗しました。しばらくしてから再度お試しください。' });
            }
        }

        const successMsg = skipEmail 
            ? '【テストモード】認証コード 123456 で認証してください。' 
            : 'OTPを送信しました。メールをご確認ください。';
        res.json({ message: successMsg });
    } catch (error) {
        next(error);
    }
});

// OTP検証・JWT発行
app.post('/api/student/verify-otp', loginLimiter, [
    body('email').isEmail(),
    body('otp').isString().isLength({ min: 6, max: 6 }).withMessage('OTPは6桁の数字です')
], async (req, res, next) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ message: errors.array()[0].msg });
        }

        const { email, otp } = req.body;
        const normalizedEmail = email.trim().toLowerCase();

        if (isBlockedTestEmail(normalizedEmail)) {
            return res.status(401).json({ message: '認証コードが正しくありません。' });
        }

        // テストモード（全体）またはテスト用アカウントの判定（本番では無効）
        const isTestAccount = !IS_PRODUCTION && normalizedEmail.startsWith('test_student_');
        const effectiveOtp = (!IS_PRODUCTION && (isFixedOtpMode || isTestAccount)) ? TEST_FIXED_OTP : null;

        const student = await Student.findOne({ where: { email: encryptDeterministic(normalizedEmail) } });

        // OTP検証 (テストモード中は固定値、それ以外はDBの値)
        const isValid = effectiveOtp ? (otp.trim() === effectiveOtp) : (student && student.otp === otp.trim());

        if (!student || !isValid) {
            await operations.signal('otp_failure');
            return res.status(401).json({ message: '認証コードが正しくありません。' });
        }

        // 期限チェック (テストモード・テストアカウントは期限無視)
        if (!effectiveOtp && new Date() > new Date(student.otp_expires_at)) {
            return res.status(401).json({ message: '認証コードが期限切れです。再度送信してください。' });
        }

        // OTPを無効化 (テストモード・テストアカウント以外)
        if (!effectiveOtp) {
            await Student.update(
                { otp: null, otp_expires_at: null },
                { where: { email: encryptDeterministic(normalizedEmail) } }
            );
        }

        const token = jwt.sign(
            { id: student.id, email: student.email, name: student.name, grade_class: student.grade_class || null, role: 'student' },
            STUDENT_JWT_SECRET,
            { expiresIn: '4h' }
        );

        res.json({ success: true, token, name: student.name, grade_class: student.grade_class || null });
    } catch (error) {
        next(error);
    }
});

// 生徒JWT検証ミドルウェア
const authenticateStudent = (req, res, next) => {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return res.sendStatus(401);
    jwt.verify(token, STUDENT_JWT_SECRET, (err, student) => {
        if (err) return res.sendStatus(403);
        req.student = student;
        next();
    });
};

// ダッシュボード: 自分のスロット一覧（個人情報なし）
app.get('/api/student/dashboard', authenticateStudent, async (req, res, next) => {
    try {
        const student = await Student.findOne({ where: { email: encryptDeterministic(req.student.email) } });
        const defaultMaxSlots = parseInt(await getConfig('guestSlotsPerStudent'), 10);
        const maxSlots = student && student.max_guest_slots !== null ? student.max_guest_slots : defaultMaxSlots;

        const [slotsRaw] = await sequelize.query(
            `SELECT "id", "token", "guest_name", "used", "createdAt", "transfer_code", "transfer_expires_at" FROM "GuestSlots" WHERE "student_email" = :email`,
            { replacements: { email: encryptDeterministic(req.student.email) } }
        );
        const safeSlots = slotsRaw.map(s => ({
            id: s.id,
            token: s.token,
            guest_name: decrypt(s.guest_name),
            used: s.used,
            createdAt: s.createdAt,
            transfer_code: s.transfer_code || null,
            transfer_expires_at: s.transfer_expires_at || null
        }));
        res.json({
            name: req.student.name,
            grade_class: student ? student.grade_class || null : null,
            message_template: student ? student.message_template || null : null,
            slots: safeSlots,
            maxSlots: maxSlots
        });
    } catch (error) {

        next(error);
    }
});

// 招待メッセージテンプレートの更新
app.put('/api/student/message-template', authenticateStudent, [
    body('message_template').isString().withMessage('テンプレートは文字列で指定してください')
], async (req, res, next) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) return res.status(400).json({ message: errors.array()[0].msg });

        const { message_template } = req.body;
        await Student.update(
            { message_template },
            { where: { email: encryptDeterministic(req.student.email) } }
        );
        res.json({ message: 'メッセージテンプレートを更新しました。' });
    } catch (error) {
        next(error);
    }
});

// 招待リンク生成（ゲスト名を生徒が入力）
app.post('/api/student/generate-links', authenticateStudent, [
    body('guest_name').isString().trim().notEmpty().withMessage('ゲストの名前は必須です').isLength({ max: 50 }).withMessage('ゲストの名前は50文字以内で入力してください')
], async (req, res, next) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ message: errors.array()[0].msg });
        }

        // 既存スロット数と上限チェック
        // 同時リクエストで上限を超えないよう、生徒行をロックした上でcount→createを行う
        const token = crypto.randomBytes(24).toString('hex');
        // ロック保持時間を短くするためトランザクション前にデフォルト枠数を取得
        const defaultMaxSlots = parseInt(await getConfig('guestSlotsPerStudent'), 10);
        let slot;
        try {
            slot = await sequelize.transaction(async (t) => {
                const student = await Student.findOne({
                    where: { email: encryptDeterministic(req.student.email) },
                    transaction: t,
                    lock: t.LOCK.UPDATE
                });
                const maxSlots = student && student.max_guest_slots !== null ? student.max_guest_slots : defaultMaxSlots;

                const existingCount = await GuestSlot.count({
                    where: { student_email: encryptDeterministic(req.student.email) },
                    transaction: t
                });
                if (existingCount >= maxSlots) {
                    const limitError = new Error(`招待枠の上限（${maxSlots}枠）に達しています。`);
                    limitError.isSlotLimit = true;
                    throw limitError;
                }

                return GuestSlot.create({
                    id: crypto.randomBytes(8).toString('hex'),
                    token,
                    student_email: req.student.email,
                    student_name: req.student.name,
                    guest_name: escapeHtml(req.body.guest_name.trim()),
                    used: false
                }, { transaction: t });
            });
        } catch (txError) {
            if (txError.isSlotLimit) {
                return res.status(400).json({ message: txError.message });
            }
            throw txError;
        }

        const baseUrl = process.env.FRONTEND_URL || `http://localhost:${port}`;
        const inviteUrl = `${baseUrl}/?token=${token}`;

        res.json({
            id: slot.id,
            token: slot.token,
            guest_name: slot.guest_name,
            used: slot.used,
            invite_url: inviteUrl
        });
    } catch (error) {
        next(error);
    }
});

// 招待リンクの名前変更
app.put('/api/student/guest-slots/:id', authenticateStudent, async (req, res, next) => {
    try {
        const { id } = req.params;
        const { guest_name } = req.body;

        if (!guest_name || guest_name.trim() === '') {
            return res.status(400).json({ message: '名前を入力してください。' });
        }
        if (guest_name.trim().length > 50) {
            return res.status(400).json({ message: 'ゲストの名前は50文字以内で入力してください。' });
        }

        // 当日判定 (DB設定→環境変数→デフォルトでカンマ区切りの日付指定を対応)
        const festivalDatesStr = await getConfig('festivalDates', { fresh: true });
        const festivalDates = festivalDatesStr.split(',').map(d => d.trim());
        
        // 日本時間での今日の日付を取得(YYYY-MM-DD形式にするためフォーマット調整)
        const todayStr = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()).replace(/\//g, '-');
        
        if (festivalDates.includes(todayStr)) {
            return res.status(403).json({ message: '当日は名前の変更ができません。' });
        }

        const slot = await GuestSlot.findOne({ where: { id, student_email: encryptDeterministic(req.student.email) } });
        
        if (!slot) {
            return res.status(404).json({ message: '指定された招待枠が見つかりません。' });
        }

        if (slot.used) {
            return res.status(400).json({ message: '既に使用済みの招待枠は変更できません。' });
        }

        await GuestSlot.update({ guest_name: escapeHtml(guest_name.trim()) }, { where: { id } });

        res.json({ message: '名前を更新しました。' });
    } catch (error) {
        next(error);
    }
});

// ===== 招待枠 譲渡 =====

// 譲渡コード発行
app.post('/api/student/guest-slots/:id/transfer', authenticateStudent, async (req, res, next) => {
    try {
        const slot = await GuestSlot.findOne({ where: { id: req.params.id, student_email: encryptDeterministic(req.student.email) } });
        if (!slot) return res.status(404).json({ message: '招待枠が見つかりません。' });
        if (slot.used) return res.status(400).json({ message: '使用済みの枠は譲渡できません。' });

        const transfer_code = crypto.randomBytes(4).toString('hex').toUpperCase();
        const transfer_expires_at = new Date(Date.now() + 24 * 60 * 60 * 1000);
        await sequelize.query(
            `UPDATE "GuestSlots" SET "transfer_code" = :code, "transfer_expires_at" = :exp WHERE "id" = :id`,
            { replacements: { code: transfer_code, exp: transfer_expires_at, id: req.params.id } }
        );
        res.json({ transfer_code, expires_at: transfer_expires_at });
    } catch (error) { next(error); }
});

// 譲渡コードキャンセル
app.delete('/api/student/guest-slots/:id/transfer', authenticateStudent, async (req, res, next) => {
    try {
        const slot = await GuestSlot.findOne({ where: { id: req.params.id, student_email: encryptDeterministic(req.student.email) } });
        if (!slot) return res.status(404).json({ message: '招待枠が見つかりません。' });
        await sequelize.query(
            `UPDATE "GuestSlots" SET "transfer_code" = NULL, "transfer_expires_at" = NULL WHERE "id" = :id`,
            { replacements: { id: req.params.id } }
        );
        res.json({ message: '譲渡をキャンセルしました。' });
    } catch (error) { next(error); }
});

// 譲渡コードで枠を受け取る
app.post('/api/student/claim-slot', authenticateStudent, [
    body('transfer_code').isString().trim().notEmpty().withMessage('譲渡コードを入力してください')
], async (req, res, next) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) return res.status(400).json({ message: errors.array()[0].msg });

        const code = req.body.transfer_code.trim().toUpperCase();
        const [rows] = await sequelize.query(
            `SELECT * FROM "GuestSlots" WHERE "transfer_code" = :code LIMIT 1`,
            { replacements: { code } }
        );
        const row = rows[0];

        if (!row) return res.status(404).json({ message: '譲渡コードが見つかりません。' });
        if (row.used) return res.status(400).json({ message: 'この枠は既に使用済みです。' });
        if (!row.transfer_expires_at || new Date() > new Date(row.transfer_expires_at)) {
            return res.status(400).json({ message: '譲渡コードの有効期限が切れています。' });
        }
        if (decryptDeterministic(row.student_email) === req.student.email) {
            return res.status(400).json({ message: '自分の枠は受け取れません。' });
        }

        const newToken = crypto.randomBytes(24).toString('hex');
        const originalOwnerEmail = row.student_email;
        const defaultSlots = parseInt(await getConfig('guestSlotsPerStudent'), 10);
        // transfer_code がまだ有効な行だけを更新し、同じコードの同時受け取りを防ぐ
        // トランザクションで枠の再割り当てと譲渡者の上限デクリメントを原子的に実行
        let claimed = false;
        await sequelize.transaction(async (t) => {
            const [claimedRows] = await sequelize.query(
                `UPDATE "GuestSlots" SET "student_email" = :email, "student_name" = :name, "guest_name" = :gname, "token" = :token, "transfer_code" = NULL, "transfer_expires_at" = NULL WHERE "id" = :id AND "transfer_code" = :code AND "used" = false RETURNING "id"`,
                { replacements: {
                    email: encryptDeterministic(req.student.email),
                    name: encrypt(req.student.name),
                    gname: encrypt('（名前未設定）'),
                    token: newToken,
                    id: row.id,
                    code
                }, transaction: t }
            );
            if (!claimedRows || claimedRows.length === 0) return;
            claimed = true;
            // 譲渡者の招待枠上限を1減らす（譲渡→新規作成の無限ループを防ぐ）
            await sequelize.query(
                `UPDATE "Students" SET "max_guest_slots" = COALESCE("max_guest_slots", :default) - 1 WHERE "email" = :originalEmail`,
                { replacements: { default: defaultSlots, originalEmail: originalOwnerEmail }, transaction: t }
            );
            // 受け取った側の招待枠上限を1増やす（譲渡分は受け手の自作枠を消費しない＝送り手の -1 と対称）。
            // 受け取った枠は所有枠としてカウントされるため、+1しないと自分の枠を作れなくなる。
            await sequelize.query(
                `UPDATE "Students" SET "max_guest_slots" = COALESCE("max_guest_slots", :default) + 1 WHERE "email" = :recipientEmail`,
                { replacements: { default: defaultSlots, recipientEmail: encryptDeterministic(req.student.email) }, transaction: t }
            );
        });
        if (!claimed) {
            return res.status(409).json({ message: 'この譲渡コードは既に使用されました。' });
        }

        const baseUrl = process.env.FRONTEND_URL || `http://localhost:${port}`;
        res.json({
            message: '招待枠を受け取りました。ゲストの名前を設定してください。',
            id: row.id,
            token: newToken,
            guest_name: '（名前未設定）',
            used: false,
            invite_url: `${baseUrl}/?token=${newToken}`
        });
    } catch (error) { next(error); }
});

// ===== ゲスト入場QR =====

// トークン検証 → QRデータ返却（ゲスト側の入力なし）
app.get('/api/guest-entry/:token', async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    try {
        const { token } = req.params;

        if (!token || token.length < 10) {
            return res.status(400).json({ message: '無効なトークンです。' });
        }

        const slot = await GuestSlot.findOne({ where: { token } });

        if (!slot) {
            return res.status(404).json({ message: 'この招待リンクは無効です。' });
        }

        if (slot.used) {
            return res.status(410).json({ message: 'この招待リンクは既に使用済みです。' });
        }

        // QRデータ生成
        const baseUrl = process.env.FRONTEND_URL || `http://localhost:${port}`;
        const qrPayload = `${baseUrl}/guest/verify?token=${token}`;
        const [qrCodeDataURL, festivalSettings] = await Promise.all([
            generateQRCodeDataURL(qrPayload),
            readConfigs(festivalSettingKeys).catch(error => {
                console.error('festival settings read error:', error.message);
                return null;
            })
        ]);

        res.json({
            valid: true,
            festivalSettings,
            guest_name: slot.guest_name,
            student_name: slot.student_name,
            qr_code: qrCodeDataURL,
            qr_payload: qrPayload
        });
    } catch (error) {
        next(error);
    }
});

// ===== 実験・テスト支援機能 (管理者) =====
// (status / toggle-otp / clear はファイル前半の定義を使用。重複定義は削除済み)

// テストデータ生成 (クラス指定対応)
app.post('/api/admin/test/generate', authenticateToken, authorizeRole(['admin']), async (req, res, next) => {
    try {
        const { count, classes } = req.body; // classes: [{ gradeClass: '1-1', count: 40 }, ...]
        let generatedTotal = 0;
        
        const studentsToInsert = [];
        const slotsToInsert = [];
        const fixedOtp = '123456';
        const farFuture = new Date('2099-12-31').toISOString();
        
        if (classes && Array.isArray(classes)) {
            // クラス指定がある場合
            for (const item of classes) {
                for (let i = 1; i <= item.count; i++) {
                    const studentIndex = generatedTotal + i;
                    const email = `test_student_${studentIndex}@biblos.ac.jp`;
                    const name = `テスト生徒 ${studentIndex}`;
                    const gradeClass = item.gradeClass;
                    const studentId = require('crypto').randomBytes(8).toString('hex');

                    studentsToInsert.push({
                        id: studentId,
                        email,
                        name,
                        grade_class: gradeClass,
                        otp: fixedOtp,
                        otp_expires_at: farFuture,
                        max_guest_slots: 3
                    });

                    const slotId = require('crypto').randomBytes(8).toString('hex');
                    const token = require('crypto').randomBytes(16).toString('hex');
                    slotsToInsert.push({
                        id: slotId,
                        token,
                        student_email: email,
                        student_name: name,
                        guest_name: `${name} (本人テスト用)`,
                        used: false
                    });
                }
                generatedTotal += item.count;
            }
        } else {
            // 単純な人数指定の場合
            const totalToGen = parseInt(count) || 100;
            const defaultClasses = ['1-1', '1-2', '1-3', '1-4', '1-5', '2-1', '2-2', '2-3', '2-4', '2-5', '3-1', '3-2', '3-3', '3-4', '3-5'];
            for (let i = 1; i <= totalToGen; i++) {
                const email = `test_student_${i}@biblos.ac.jp`;
                const name = `テスト生徒 ${i}`;
                const gradeClass = defaultClasses[i % defaultClasses.length];
                const studentId = require('crypto').randomBytes(8).toString('hex');

                studentsToInsert.push({
                    id: studentId,
                    email,
                    name,
                    grade_class: gradeClass,
                    otp: fixedOtp,
                    otp_expires_at: farFuture,
                    max_guest_slots: 3
                });

                const slotId = require('crypto').randomBytes(8).toString('hex');
                const token = require('crypto').randomBytes(16).toString('hex');
                slotsToInsert.push({
                    id: slotId,
                    token,
                    student_email: email,
                    student_name: name,
                    guest_name: `${name} (本人テスト用)`,
                    used: false
                });
            }
            generatedTotal = totalToGen;
        }

        await sequelize.transaction(async (t) => {
            // Postgresで Upsert を実現するために updateOnDuplicate を使用 (emailがUNIQUEキーである前提)
            await Student.bulkCreate(studentsToInsert, { 
                transaction: t, 
                updateOnDuplicate: ['name', 'grade_class', 'otp', 'otp_expires_at', 'max_guest_slots'] 
            });
            await GuestSlot.bulkCreate(slotsToInsert, { 
                transaction: t, 
                ignoreDuplicates: true 
            });
        });

        res.json({ success: true, message: `${generatedTotal}名のテストデータを生成しました。認証コードは「${fixedOtp}」で固定されています。` });
    } catch (error) { next(error); }
});

// 配布用名簿データ取得
app.get('/api/admin/student-distribution-data', authenticateToken, authorizeRole(['admin']), async (req, res, next) => {
    try {
        const studentsRaw = await Student.findAll({ raw: true });
        
        const decryptedStudents = studentsRaw.map(s => ({
            name: decrypt(s.name),
            email: decryptDeterministic(s.email),
            grade_class: decrypt(s.grade_class) || '未設定'
        })).sort((a, b) => {
            const gcComp = a.grade_class.localeCompare(b.grade_class);
            if (gcComp !== 0) return gcComp;
            return a.name.localeCompare(b.name);
        });

        // クラスごとにグループ化
        const grouped = {};
        decryptedStudents.forEach(s => {
            if (!grouped[s.grade_class]) grouped[s.grade_class] = [];
            grouped[s.grade_class].push({
                name: s.name,
                email: s.email,
                otp: '123456' // テスト用固定
            });
        });

        const systemName = await getConfig('systemName', { fresh: true });
        res.json({ groups: grouped, systemName, baseUrl: process.env.FRONTEND_URL || `http://localhost:${port}` });
    } catch (error) {
        next(error);
    }
});

// 共通エラーハンドリングミドルウェア (すべてのルート定義の後に配置)
app.use(async (err, req, res, next) => {
    console.error(`[${new Date().toISOString()}] Unhandled Error:`, err.stack || err.message);
    if (res.headersSent) {
        return next(err);
    }
    if (!req.path.startsWith('/api/ops/') && req.path !== '/api/admin/operations') await operations.signal('server_error');
    res.status(500).json({ message: 'サーバー内部エラーが発生しました。' });
});

// サーバー起動 (ローカル実行時のみ)
if (require.main === module) {
    app.listen(port, () => {
        console.log(`Server started on http://localhost:${port}/`);
    });
}

// Vercel等のサーバーレス環境用にアプリをエクスポート
module.exports = app;

