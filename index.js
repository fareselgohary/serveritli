// server/index.js
import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import axios from 'axios';
import nodemailer from 'nodemailer';
import jwt from 'jsonwebtoken'; // Import jsonwebtoken
import { supabase } from './supabase.js';

const app = express();
const PORT = process.env.PORT || 3001;

// TODO: Move this to a .env file
const JWT_SECRET = process.env.JWT_SECRET || 'your-super-secret-key';

// ====================== Middleware ======================
app.use(cors({
    // توسيع النطاقات المسموح بها لتشمل عناوين مختلفة قد تستخدمها أثناء التطوير
    origin: [
        'http://localhost:3000',
        'http://127.0.0.1:3000',
        `http://${process.env.HOST_IP || 'localhost'}:3000` // يسمح بالوصول من الشبكة المحلية
    ],
    credentials: true,
}));
app.use(express.json({ limit: '10mb' }));

// لوج بسيط عشان نشوف كل طلب داخل
app.use((req, res, next) => {
    console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
    next();
});

// ====================== Authentication Middleware ======================
const authenticateJWT = async (req, res, next) => {
    const authHeader = req.headers.authorization;

    if (authHeader && authHeader.startsWith('Bearer ')) {
        const token = authHeader.split(' ')[1];

        try {
            const decoded = jwt.verify(token, JWT_SECRET);

            // If it's a virtual user from Moodle, we can't look them up in the DB
            if (decoded.isVirtual) {
                req.user = {
                    id: decoded.id,
                    role: decoded.role,
                    name: decoded.name // Assuming name is stored in token
                };
                return next();
            }

            const { data: user, error } = await supabase
                .from('users')
                .select('*')
                .eq('id', decoded.id)
                .single();

            if (error || !user) {
                return res.sendStatus(404); // Not Found
            }

            req.user = user;
            next();
        } catch (err) {
            return res.sendStatus(403); // Forbidden
        }
    } else {
        res.sendStatus(401); // Unauthorized
    }
};

// ====================== Allowed Moodle Functions ======================
const ALLOWED_FUNCTIONS = new Set([
    'core_user_get_users',
    'core_enrol_get_users_courses',
    'core_course_get_contents',
    'gradereport_user_get_grades_table',
    'gradereport_user_get_grade_items',
    'core_user_create_users',
    'core_completion_get_activities_completion_status',
    'mod_assign_get_assignments',
    'mod_assign_get_participant',
    'mod_assign_get_submission_status',
    'mod_assign_get_submissions',
    'mod_assign_list_participants',
    'mod_quiz_get_quizzes_by_courses',
    'mod_quiz_get_user_attempts',
    'mod_quiz_get_attempt_data',
]);

// ====================== Moodle API Caller (التصليح الرئيسي هنا) ======================
const callMoodleApi = async (functionName, params = {}, userToken = null) => {
    const token = userToken || process.env.MOODLE_TOKEN; // Use userToken if provided, otherwise fallback to env token
    const base = process.env.MOODLE_BASE_URL?.replace(/\/+$/, '');

    if (!token || !base) {
        throw new Error('Moodle config missing: MOODLE_TOKEN or MOODLE_BASE_URL in .env');
    }

    const url = `${base}/webservice/rest/server.php`;

    const data = new URLSearchParams({
        wstoken: token,
        wsfunction: functionName,
        moodlewsrestformat: 'json',
        ...Object.fromEntries(
            Object.entries(params).map(([k, v]) => [k, String(v)])
        )
    });

    // التعديل الأساسي: POST مش GET
    const res = await axios.post(url, data, {
        timeout: 30000,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    });

    if (res.data.exception) {
        console.error('Moodle Exception:', res.data);
        throw new Error(res.data.message || res.data.debuginfo || 'Unknown Moodle error');
    }

    return res.data;
};

// ====================== Moodle Proxy Route ======================
app.post('/api/moodle-proxy', async (req, res) => {
    const { functionName, params, userToken } = req.body; // Extract userToken from body

    if (!functionName || !ALLOWED_FUNCTIONS.has(functionName)) {
        return res.status(403).json({ error: 'Forbidden function', requested: functionName });
    }

    try {
        const result = await callMoodleApi(functionName, params, userToken); // Pass userToken
        res.json(result);
    } catch (err) {
        console.error('Proxy error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ====================== Create Moodle User ======================
app.post('/api/moodle-create-user', async (req, res) => {
    const { firstname, lastname, email, regNumber } = req.body;

    if (!firstname || !lastname || !email || !regNumber) {
        return res.status(400).json({ error: 'جميع الحقول مطلوبة' });
    }

    const capitalizeFirstLetter = (string) => {
        return string.charAt(0).toUpperCase() + string.slice(1).toLowerCase();
    };

    const capitalizedFirstname = capitalizeFirstLetter(firstname.trim());
    const capitalizedLastname = capitalizeFirstLetter(lastname.trim());
    const processedRegNumber = regNumber.trim();

    const username = `${capitalizedFirstname.toLowerCase()}${processedRegNumber}`;
    const generateRandomFourDigits = () => {
        return Math.floor(1000 + Math.random() * 9000).toString();
    };
    const password = `${capitalizedFirstname}#${generateRandomFourDigits()}`; // Example password generation

    try {
        await callMoodleApi('core_user_create_users', {
            'users[0][username]': username,
            'users[0][password]': password,
            'users[0][firstname]': capitalizedFirstname,
            'users[0][lastname]': capitalizedLastname,
            'users[0][email]': email.toLowerCase().trim(),
            'users[0][auth]': 'manual',
            'users[0][idnumber]': processedRegNumber, // Set Moodle's idnumber field
            'users[0][customfields][0][type]': 'reg1', // Assuming 'registrationnumber' is the shortname of the custom profile field
            'users[0][customfields][0][value]': processedRegNumber,
        });

        console.log(`Moodle user created: ${username}`);

        // Now, create the user in the local Supabase 'users' table
        const { data: newUser, error: supabaseError } = await supabase
            .from('users')
            .insert({
                name: username,
                password: password, // Storing the generated Moodle password
                role: 'student', // Default role for new registrations
                email: email.toLowerCase().trim()
            })
            .select()
            .single();

        if (supabaseError) throw supabaseError;

        console.log(`Supabase user created with ID: ${newUser.id}`);
        res.json({ success: true, user: newUser }); // Return the full user object to enable auto-login
    } catch (err) {
        console.error('Moodle/Supabase user creation error:', err.message);
        res.status(500).json({ error: `فشل في إنشاء المستخدم: ${err.message}` });
    }
});

// ====================== Send Moodle Credentials Email ======================
app.post('/send-moodle-credentials', async (req, res) => {
    const { recipientEmail, username, password } = req.body;

    if (!recipientEmail || !username || !password) {
        return res.status(400).json({ error: 'Missing required fields' });
    }

    try {
        const transporter = nodemailer.createTransport({
            service: 'gmail',
            auth: {
                user: process.env.EMAIL_USER,
                pass: process.env.EMAIL_PASS, // أو App Password لو 2FA مفعل
            },
        });

        const mailOptions = {
            from: `"ITLI Institute" <${process.env.EMAIL_USER}>`,
            to: recipientEmail,
            subject: 'بيانات حسابك على منصة Moodle',
            html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; padding: 20px; border: 1px solid #ddd; border-radius: 10px; background: #f9f9f9;">
          <h2 style="color: #1e40af;">مرحباً بك في منصة Moodle!</h2>
          <p>تم إنشاء حسابك بنجاح. إليك بيانات تسجيل الدخول:</p>
          <div style="background: #1e40af; color: white; padding: 15px; border-radius: 8px; text-align: center; margin: 20px 0;">
            <p><strong>اسم المستخدم:</strong> <span style="font-size: 1.2em;">${username}</span></p>
            <p><strong>كلمة المرور:</strong> <span style="font-size: 1.2em;">${password}</span></p>
          </div>
          <p>تسجيل الدخول من هنا: 
            <a href="https://itli.alex.aast.edu" target="_blank" style="color: #1e40af; font-weight: bold;">https://itli.alex.aast.edu</a>
          </p>
          <hr>
          <p style="color: #666; font-size: 0.9em;">ITLI Institute - Arab Academy for Science, Technology & Maritime Transport</p>
        </div>
      `,
        };

        await transporter.sendMail(mailOptions);
        console.log(`تم إرسال الإيميل بنجاح إلى: ${recipientEmail}`);
        res.json({ message: 'تم إرسال الإيميل بنجاح!' });

    } catch (error) {
        console.error('خطأ في إرسال الإيميل:', error.message);
        res.status(500).json({ error: 'فشل إرسال الإيميل', details: error.message });
    }
});

// ====================== Supabase Proxy Routes ======================

// Get Schedules (Complex Query)
app.get('/api/schedules', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('schedules')
            .select(`
                *,
                programcourses(*, courses(*), coordinators(*)),
                instructors(*),
                groups(*),
                terms(*)
            `);

        if (error) throw error;
        res.json(data);
    } catch (err) {
        console.error('Error fetching schedules:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// Get Terms
app.get('/api/terms', async (req, res) => {
    try {
        const { data, error } = await supabase.from('terms').select('*').order('id', { ascending: false });
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Get Coordinators
app.get('/api/coordinators', async (req, res) => {
    try {
        const { data, error } = await supabase.from('coordinators').select('*').order('name');
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Get Instructors
app.get('/api/instructors', async (req, res) => {
    try {
        const { data, error } = await supabase.from('instructors').select('*').order('fullname');
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Get Groups
app.get('/api/groups', async (req, res) => {
    try {
        const { data, error } = await supabase.from('groups').select('*').order('name');
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Update Schedule
app.put('/api/schedules/:id', async (req, res) => {
    const { id } = req.params;
    const updates = req.body;
    try {
        const { data, error } = await supabase.from('schedules').update(updates).eq('id', id).select();
        if (error) throw error;
        res.json(data);
    } catch (err) {
        console.error('Error updating schedule:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// Login
app.post('/api/login', async (req, res) => {
    const { username, password } = req.body;
    try {
        const { data: user, error } = await supabase
            .from('users')
            .select('*')
            .eq('name', username)
            .eq('password', password)
            .single();

        if (error || !user) {
            return res.status(401).json({ error: 'Invalid credentials' });
        }

        // Create a JWT
        const token = jwt.sign({ id: user.id, role: user.role, name: user.name }, JWT_SECRET, { expiresIn: '1h' });

        res.json({ user, token });

    } catch (err) {
        console.error('Login error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ====================== Moodle Login (Direct Token Auth) ======================
app.post('/api/moodle-login', async (req, res) => {
    const { username, password } = req.body;

    if (!username || !password) {
        return res.status(400).json({ error: 'اسم المستخدم وكلمة المرور مطلوبان' });
    }

    const moodleBaseUrl = process.env.MOODLE_BASE_URL?.replace(/\/+$/, '');
    const loginUrl = `${moodleBaseUrl}/login/token.php`;

    console.log(`Attempting Moodle login for user: ${username} to URL: ${loginUrl}`);

    try {
        const moodleResponse = await axios.post(loginUrl, new URLSearchParams({
            username: username,
            password: password,
            service: 'moodle_mobile_app'
        }), {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
        });

        if (moodleResponse.data.error) {
            console.warn(`Moodle login failed for ${username}: ${moodleResponse.data.error}`);
            return res.status(401).json({ error: `بيانات اعتماد Moodle غير صحيحة: ${moodleResponse.data.error}` });
        }

        if (moodleResponse.data.token) {
            const userMoodleToken = moodleResponse.data.token;
            console.log(`Moodle authentication successful for user: ${username}`);

            const moodleUserDetails = await callMoodleApi('core_user_get_users', {
                'criteria[0][key]': 'username',
                'criteria[0][value]': username
            });

            if (!moodleUserDetails.users || moodleUserDetails.users.length === 0) {
                throw new Error('Could not fetch Moodle user details after successful login.');
            }
            const moodleUser = moodleUserDetails.users[0];

            const virtualUser = {
                id: moodleUser.id,
                name: moodleUser.fullname,
                email: moodleUser.email,
                role: 'moodle_student',
                created_at: new Date().toISOString(),
                moodleToken: userMoodleToken,
            };

            const token = jwt.sign({ id: virtualUser.id, role: virtualUser.role, name: virtualUser.name, isVirtual: true }, JWT_SECRET, { expiresIn: '1h' });

            console.log(`Returning virtual user object for Moodle user: ${virtualUser.name}`);
            res.json({ user: virtualUser, token });
        }
    } catch (err) {
        if (axios.isAxiosError(err) && err.response) {
            console.error('Moodle login Axios error response:', err.response.status, err.response.data);
            res.status(err.response.status).json({ error: `خطأ من Moodle: ${err.response.data.error || err.response.statusText}` });
        } else {
            console.error('Moodle login process error:', err.message);
            res.status(500).json({ error: `حدث خطأ أثناء محاولة تسجيل الدخول عبر Moodle: ${err.message}` });
        }
    }
});

// Get Notifications
app.get('/api/notifications', async (req, res) => {
    const { user_id } = req.query;
    try {
        const { data, error } = await supabase
            .from('notifications')
            .select('*')
            .eq('user_id', user_id)
            .order('created_at', { ascending: false });

        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Mark Notification Read
app.post('/api/notifications/mark-read', async (req, res) => {
    const { id } = req.body;

    // Add validation to ensure 'id' is provided.
    if (!id) {
        return res.status(400).json({ error: 'Notification ID is required.' });
    }

    try {
        const { error } = await supabase.from('notifications').update({ is_read: true }).eq('id', id);
        if (error) throw error;
        res.json({ success: true });
    } catch (err) {
        console.error('Error marking notification as read:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// Record Announcement Read
app.post('/api/announcement-reads', async (req, res) => {
    const { user_id, announcement_id } = req.body;

    // Diagnostic log to see what the frontend is sending
    console.log(`[DIAGNOSTIC] Received request to mark announcement as read. User ID: ${user_id}, Announcement ID: ${announcement_id}`);

    // التحقق من وجود البيانات المطلوبة وعدم كونها null أو undefined
    if (user_id === undefined || user_id === null || announcement_id === undefined || announcement_id === null) {
        return res.status(400).json({ error: 'user_id and announcement_id are required and cannot be null or undefined' });
    }

    try {
        const parsedUserId = Number(user_id);
        const parsedAnnouncementId = Number(announcement_id);

        // التحقق من أن القيم المحولة هي أرقام صحيحة وموجبة
        if (isNaN(parsedUserId) || parsedUserId <= 0 || isNaN(parsedAnnouncementId) || parsedAnnouncementId <= 0) {
            return res.status(400).json({ error: 'Invalid user_id or announcement_id. Must be positive numbers.' });
        }

        const record = {
            user_id: parsedUserId,
            announcement_id: parsedAnnouncementId
        };

        const { error } = await supabase.from('announcement_reads').insert(record);
        if (error) {
            console.error('Supabase insert error for announcement read:', error);
            // رمز الخطأ 23503 في PostgreSQL يشير إلى انتهاك قيد المفتاح الخارجي
            if (error.code === '23503') {
                return res.status(400).json({ error: 'فشل تسجيل قراءة الإعلان: معرف المستخدم أو الإعلان غير موجود.', details: error.message });
            }
            throw error; // إعادة رمي الخطأ للتعامل العام مع الأخطاء 500
        }
        res.json({ success: true });
    } catch (err) {
        console.error('Error recording announcement read:', err.message);
        res.status(500).json({ error: 'حدث خطأ داخلي في الخادم', details: err.message });
    }
});

// Create Notification (single)
app.post('/api/notifications', async (req, res) => {
    const notification = req.body; // Expecting a single notification object
    // Map 'body' to 'message'
    const mappedNotification = {
        ...notification,
        message: notification.body,
    };
    try {
        const { error } = await supabase.from('notifications').insert(mappedNotification);
        if (error) throw error;
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Get Admins
app.get('/api/users/admins', async (req, res) => {
    try {
        const { data, error } = await supabase.from('users').select('id').eq('role', 'admin');
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Get all users excluding admins
app.get('/api/users/non-admins', async (req, res) => {
    try {
        const { data, error } = await supabase.from('users').select('*').neq('role', 'admin');
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Get all user IDs
app.get('/api/users/ids', async (req, res) => {
    try {
        const { data, error } = await supabase.from('users').select('id');
        if (error) throw error;
        const userIds = data.map(user => user.id); // Extract just the IDs
        res.json(userIds);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Get users excluding a specific ID
app.get('/api/users/exclude/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { data, error } = await supabase.from('users').select('*').neq('id', id).order('name');
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- USERS ---
app.get('/api/users', async (req, res) => {
    try {
        const { data, error } = await supabase.from('users').select('*').order('name');
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/users', async (req, res) => {
    try {
        const { data, error } = await supabase.from('users').insert(req.body).select().single();
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/users/:id', async (req, res) => {
    try {
        const { error } = await supabase.from('users').update(req.body).eq('id', req.params.id);
        if (error) throw error;
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/users/:id', async (req, res) => {
    try {
        const { error } = await supabase.from('users').delete().eq('id', req.params.id);
        if (error) throw error;
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- COORDINATORS ---
app.post('/api/coordinators', async (req, res) => {
    try {
        const { data, error } = await supabase.from('coordinators').insert(req.body).select().single();
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Get Groups by Coordinator Name
app.get('/api/groups/by-coordinator/:name', async (req, res) => {
    try {
        const { name } = req.params;
        const { data, error } = await supabase
            .from('groups')
            .select('*')
            .eq('coordinator_name', name);
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Get Schedules by Coordinator ID
app.get('/api/schedules/by-coordinator/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { data, error } = await supabase
            .from('schedules')
            .select(`
                *,
                programcourses (
                    courses (
                        name
                    )
                ),
                groups (
                    name
                ),
                instructors (
                    fullname
                )
            `)
            .eq('coordinator_id', id);
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- GROUPS ---
app.post('/api/groups', async (req, res) => {
    try {
        const { data, error } = await supabase.from('groups').insert(req.body).select().single();
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// POST /api/notifications/batch
// POST /api/notifications/batch ← نسخة مضمونة 100% شغالة مع جدولك
app.post('/api/notifications/batch', async (req, res) => {
    try {
        const { notifications } = req.body;

        if (!notifications || !Array.isArray(notifications) || notifications.length === 0) {
            return res.status(400).json({ error: 'لا توجد إشعارات للإرسال' });
        }

        // تحويل دقيق للأعمدة الموجودة فعليًا في جدول notifications
        const formattedNotifications = notifications.map(n => ({
            user_id: Number(n.user_id),
            message: String(n.body || n.content || n.message || ''), // Keep message here
            // created_at و id بيتعملوا تلقائيًا في Supabase
        }));

        const { data, error } = await supabase
            .from('notifications')
            .insert(formattedNotifications)
            .select(); // optional

        if (error) {
            console.error('Supabase Insert Error:', error);
            return res.status(500).json({
                error: 'فشل في حفظ الإشعارات',
                details: error.message
            });
        }

        console.log(`تم إنشاء ${formattedNotifications.length} إشعار بنجاح`);
        res.json({ success: true, count: formattedNotifications.length });

    } catch (err) {
        console.error('خطأ غير متوقع في batch notifications:', err);
        res.status(500).json({ error: 'خطأ داخلي في السيرفر' });
    }
});

// --- TERMS ---
app.post('/api/terms', async (req, res) => {
    try {
        const { data, error } = await supabase.from('terms').insert(req.body).select().single();
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- PROGRAM ---
app.get('/api/program', async (req, res) => {
    try {
        const { data, error } = await supabase.from('program').select('*').order('name');
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/program', async (req, res) => {
    try {
        const { data, error } = await supabase.from('program').insert(req.body).select().single();
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/program/max-id', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('program')
            .select('id')
            .order('id', { ascending: false })
            .limit(1)
            .single(); // Use single() to get a single record directly, or null if not found
        if (error) throw error;
        // Return only the ID, or null if no programs exist
        res.json(data ? data.id : null);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- COURSES ---
app.get('/api/courses', async (req, res) => {
    try {
        const { data, error } = await supabase.from('courses').select('*').order('name');
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/courses', async (req, res) => {
    try {
        const { data, error } = await supabase.from('courses').insert(req.body).select().single();
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- PROGRAM COURSES ---
app.get('/api/program-courses', async (req, res) => {
    try {
        const { data, error } = await supabase.from('programcourses').select('*, courses(*), coordinators(*)');
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- SCHEDULES ---
app.post('/api/schedules', async (req, res) => {
    try {
        const { data, error } = await supabase.from('schedules').insert(req.body).select().single();
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/schedules/:id', async (req, res) => {
    try {
        const { error } = await supabase.from('schedules').delete().eq('id', req.params.id);
        if (error) throw error;
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Get Max Schedule ID
app.get('/api/schedules/max-id', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('schedules')
            .select('id')
            .order('id', { ascending: false })
            .limit(1)
            .maybeSingle(); // Use maybeSingle() to handle empty tables correctly
        if (error) throw error;
        res.json(data ? data.id : 0); // Return the ID or 0 if no schedules exist
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- MODIFICATION REQUESTS ---
app.get('/api/modification-requests', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('modification_requests')
            .select('*, coordinator:coordinator_id(name)')
            .order('created_at', { ascending: false });
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/modification-requests', async (req, res) => {
    try {
        const { data, error } = await supabase.from('modification_requests').insert(req.body).select().single();
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/modification-requests/:id/status', async (req, res) => {
    try {
        const { status, reviewed_by, reviewed_at } = req.body;
        const { error } = await supabase
            .from('modification_requests')
            .update({ status, reviewed_by, reviewed_at })
            .eq('id', req.params.id);
        if (error) throw error;
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/modification-requests/:id', async (req, res) => {
    try {
        const { error } = await supabase.from('modification_requests').delete().eq('id', req.params.id);
        if (error) throw error;
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- REGISTRATION REQUESTS ---
app.get('/api/registration-requests', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('registration_requests')
            .select('*, program(name)')
            .order('submissiondate', { ascending: false });
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- NOTIFICATIONS ---
// Delete Notification by ID
app.delete('/api/notifications/:notificationId', async (req, res) => {
    try {
        const { notificationId } = req.params;
        const { error } = await supabase.from('notifications').delete().eq('id', notificationId);
        if (error) throw error;
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Delete Notifications by Request ID
app.delete('/api/notifications/by-request/:requestId', async (req, res) => {
    try {
        const { requestId } = req.params;
        const { error } = await supabase.from('notifications').delete().eq('request_id', requestId);
        if (error) throw error;
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- ANNOUNCEMENTS ---
app.get('/api/announcements', async (req, res) => {
    try {
        const { data, error } = await supabase.from('announcements').select('*').order('created_at', { ascending: false });
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/announcements', async (req, res) => {
    try {
        const { data, error } = await supabase.from('announcements').insert(req.body).select().single();
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/announcement-reads', async (req, res) => {
    try {
        const { announcement_id, user_id, id } = req.query;

        let query = supabase.from('announcement_reads').select('*');

        if (announcement_id) {
            query = query.eq('announcement_id', announcement_id);
        }
        // Allow fetching by user_id from query param
        else if (user_id) {
            query = query.eq('user_id', user_id);
        }
        // Allow fetching by a generic 'id' which we can interpret as user_id
        else if (id) {
            query = query.eq('user_id', id);
        } else {
            return res.status(400).json({ error: 'An announcement_id or user_id must be provided' });
        }

        const { data, error } = await query;
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- STUDENTS ---
app.get('/api/students/max-id', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('students')
            .select('id')
            .order('id', { ascending: false })
            .limit(1)
            .maybeSingle();
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/students', async (req, res) => {
    try {
        const { data, error } = await supabase.from('students').insert(req.body).select().single();
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- BACKUP ---
app.get('/api/backup/:table', async (req, res) => {
    try {
        const { table } = req.params;
        // Basic validation to prevent SQL injection or unauthorized access to system tables
        const allowedTables = [
            'users', 'terms', 'program', 'courses', 'instructors', 'coordinators',
            'groups', 'programcourses', 'registration_requests', 'students',
            'studentcourses', 'schedules', 'modification_requests', 'notifications',
            'announcements', 'announcement_reads'
        ];

        if (!allowedTables.includes(table)) {
            return res.status(400).json({ error: 'Invalid table name' });
        }

        const { data, error } = await supabase.from(table).select('*');
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// ====================== Get Current User (للـ Dashboard) ======================
app.get('/api/me', authenticateJWT, (req, res) => {
    // The user object is attached to the request by the authenticateJWT middleware
    res.json({ user: req.user });
});
// ====================== Health Check ======================
app.get('/health', (req, res) => {
    res.json({ status: 'OK', time: new Date().toISOString(), message: 'Backend شغال زي الفل!' });
});

// ====================== Start Server ======================
app.listen(PORT, '0.0.0.0', () => {
    console.log(`Backend شغال بنجاح على http://localhost:${PORT}`);
    // console.log(`Server started with body-to-message mapping enabled.`); // Confirmation log
    console.log(`Health Check: http://localhost:${PORT}/health`);
    console.log(`Moodle Proxy: POST http://localhost:${PORT}/api/moodle-proxy`);
    console.log(`Create User: POST http://localhost:${PORT}/api/moodle-create-user`);
    console.log(`Send Email: POST http://localhost:${PORT}/send-moodle-credentials`);
});