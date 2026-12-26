const APP_URL = 'https://vs-dk.github.io/MyCalendar/';
const DIGESTS = [
    // hours: how long it is still worth delivering
    { type: 'morning', time: '07:30', hours: 12 }, // today's summary
    { type: 'pickup', time: '14:30', hours: 2 },   // school pickup, custody school days only
    { type: 'evening', time: '20:00', hours: 4 },  // tomorrow's summary
];
const DIGEST_WINDOW = 2 * 3600e3;    // how long a failed send keeps retrying
const REMINDER_HOURS = 12;
const RESEND_MINUTES = [2, 5, 10, 20, 30, 60]; // waits between unconfirmed sends; the last one repeats
const MARKER_TYPES = ['custody', 'school', 'work'];
const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

// ---- Dates ----

const madridFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Madrid', dateStyle: 'short', timeStyle: 'short' });
/** "YYYY-MM-DD HH:MM" in Madrid; strings compare chronologically */
const madrid = (ms) => madridFormat.format(ms);

const addDays = (date, n) => new Date(Date.parse(date) + n * 864e5).toISOString().slice(0, 10);
const isWeekend = (date) => [0, 6].includes(new Date(date).getUTCDay());

function occursOn(ev, date) {
    if (ev.kind === 'oo') return ev.date === date;
    const [y, m, d] = date.split('-').map(Number);
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return Math.min(ev.day, lastDay) === d && date >= (ev.created_at || '');
}

const doneDate = (ev, date) => (ev.kind === 'oo' ? '' : date);

// ---- API ----

async function getData(db) {
    const [markers, events, done] = (await db.batch([
        db.prepare('SELECT date, type FROM markers ORDER BY date'),
        db.prepare('SELECT * FROM events ORDER BY rowid'),
        db.prepare('SELECT event_id, date FROM done ORDER BY date'),
    ])).map((r) => r.results);

    const out = { markers: {}, oneoff: [], recurring: [] };
    for (const m of markers) (out.markers[m.date] ||= []).push(m.type);
    const doneById = {};
    for (const d of done) (doneById[d.event_id] ||= []).push(d.date);
    for (const ev of events) {
        const base = { id: ev.id, text: ev.text, time: ev.time };
        if (ev.kind === 'oo') out.oneoff.push({ ...base, date: ev.date, completed: !!doneById[ev.id] });
        else out.recurring.push({ ...base, day: ev.day, completed: doneById[ev.id] || [], createdAt: ev.created_at || undefined });
    }
    return out;
}

/** Every op is idempotent, so the app can safely resend. Invalid ops are skipped. */
function opStatements(db, op, now) {
    if (op.t === 'marker' && DATE_RE.test(op.date) && MARKER_TYPES.includes(op.type)) {
        return [db.prepare(op.on ? 'INSERT OR IGNORE INTO markers VALUES (?, ?)' : 'DELETE FROM markers WHERE date = ? AND type = ?').bind(op.date, op.type)];
    }
    if (typeof op.id !== 'string' || !op.id) return [];
    // Any change to an event means the user has seen it
    const stopResend = db.prepare('UPDATE pushes SET next_at = NULL WHERE event_id = ?').bind(op.id);
    if (op.t === 'event') {
        const oo = op.kind === 'oo';
        const valid = oo ? DATE_RE.test(op.date) : op.kind === 'rec' && Number.isInteger(op.day) && op.day >= 1 && op.day <= 31;
        if (!valid || (op.time && !TIME_RE.test(op.time))) return [];
        const date = oo ? op.date : null;
        const day = oo ? null : op.day;
        const time = op.time || null;
        return [
            stopResend,
            // A new schedule replaces any snooze
            db.prepare('DELETE FROM snoozes WHERE event_id = ?1 AND EXISTS (SELECT 1 FROM events WHERE id = ?1 AND (date IS NOT ?2 OR day IS NOT ?3 OR time IS NOT ?4))').bind(op.id, date, day, time),
            db.prepare(`INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET
                set_at = CASE WHEN date IS NOT excluded.date OR day IS NOT excluded.day OR time IS NOT excluded.time THEN excluded.set_at ELSE set_at END,
                date = excluded.date, day = excluded.day, time = excluded.time, text = excluded.text`)
                .bind(op.id, op.kind, date, day, time, String(op.text || '').slice(0, 500), op.createdAt || null, madrid(now)),
        ];
    }
    if (op.t === 'delete') {
        return [
            stopResend,
            db.prepare('DELETE FROM events WHERE id = ?').bind(op.id),
            db.prepare('DELETE FROM done WHERE event_id = ?').bind(op.id),
            db.prepare('DELETE FROM snoozes WHERE event_id = ?').bind(op.id),
        ];
    }
    if (op.t === 'done' && (op.date === '' || DATE_RE.test(op.date))) {
        return [
            stopResend,
            db.prepare(op.on ? 'INSERT OR IGNORE INTO done VALUES (?, ?)' : 'DELETE FROM done WHERE event_id = ? AND date = ?').bind(op.id, op.date),
            db.prepare('DELETE FROM snoozes WHERE event_id = ? AND (date = ? OR ? = \'\')').bind(op.id, op.date, op.date),
        ];
    }
    if (op.t === 'snooze' && DATE_RE.test(op.date) && Number.isInteger(op.due)) {
        return [stopResend, db.prepare('INSERT OR REPLACE INTO snoozes VALUES (?, ?, ?)').bind(op.id, op.date, op.due)];
    }
    return [];
}

// ---- Notifications ----

async function sign(env, id, date) {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', enc.encode(env.API_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = await crypto.subtle.sign('HMAC', key, enc.encode(`${id}|${date}`));
    return [...new Uint8Array(mac)].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---- Web Push (RFC 8291 encryption + VAPID auth) ----

const utf8 = (s) => new TextEncoder().encode(s);
const concat = (...parts) => new Uint8Array(parts.flatMap((p) => [...p]));
const toB64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function hkdf(salt, ikm, info, length) {
    const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
    return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

async function encryptPush(sub, text) {
    const curve = { name: 'ECDH', namedCurve: 'P-256' };
    const clientPublic = fromB64url(sub.p256dh);
    const pair = await crypto.subtle.generateKey(curve, true, ['deriveBits']);
    const serverPublic = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    const clientKey = await crypto.subtle.importKey('raw', clientPublic, curve, false, []);
    const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: clientKey }, pair.privateKey, 256));

    const ikm = await hkdf(fromB64url(sub.auth), shared, concat(utf8('WebPush: info\0'), clientPublic, serverPublic), 32);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const key = await crypto.subtle.importKey('raw', await hkdf(salt, ikm, utf8('Content-Encoding: aes128gcm\0'), 16), 'AES-GCM', false, ['encrypt']);
    const iv = await hkdf(salt, ikm, utf8('Content-Encoding: nonce\0'), 12);
    const body = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, concat(utf8(text), [2]));
    return concat(salt, [0, 0, 16, 0], [serverPublic.length], serverPublic, new Uint8Array(body));
}

async function vapidHeader(env, endpoint) {
    const { kty, crv, x, y, d } = JSON.parse(env.VAPID_JWK);
    const alg = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
    const key = await crypto.subtle.importKey('jwk', { kty, crv, x, y, d }, alg, false, ['sign']);
    const part = (o) => toB64url(utf8(JSON.stringify(o)));
    const claims = { aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: APP_URL };
    const unsigned = `${part({ typ: 'JWT', alg: 'ES256' })}.${part(claims)}`;
    const signature = new Uint8Array(await crypto.subtle.sign(alg, key, utf8(unsigned)));
    return `vapid t=${unsigned}.${toB64url(signature)}, k=${toB64url(concat([4], fromB64url(x), fromB64url(y)))}`;
}

/** Send and log a notification. Unconfirmed ones are resent by resendUnconfirmed. */
async function notify(env, message, { key, now, hours, eventId = null }) {
    const payload = JSON.stringify({ ...message, ack: `${env.BASE_URL}/ack?i=${encodeURIComponent(key)}&k=${await sign(env, 'ack', key)}` });
    const canConfirm = await env.DB.prepare('SELECT 1 FROM subscriptions WHERE acks = 1').first();
    const nextAt = canConfirm ? now + RESEND_MINUTES[0] * 60e3 : null;
    // Logged before sending: the confirmation can arrive within milliseconds
    await env.DB.prepare('INSERT OR REPLACE INTO pushes (key, event_id, payload, sent_at, next_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(key, eventId, payload, now, nextAt, now + hours * 3600e3).run();
    try {
        await deliver(env, payload, key, hours * 3600);
    } catch (e) {
        await env.DB.prepare('DELETE FROM pushes WHERE key = ?').bind(key).run();
        throw e;
    }
}

async function resendUnconfirmed(env, now) {
    const rows = (await env.DB.prepare('SELECT * FROM pushes WHERE received_at IS NULL AND next_at <= ? AND expires_at > ?').bind(now, now).all()).results;
    for (const p of rows) {
        try {
            await deliver(env, p.payload, p.key, Math.floor((p.expires_at - now) / 1000));
            const wait = RESEND_MINUTES[Math.min(p.tries, RESEND_MINUTES.length - 1)];
            await env.DB.prepare('UPDATE pushes SET tries = tries + 1, next_at = ? WHERE key = ? AND next_at IS NOT NULL').bind(now + wait * 60e3, p.key).run();
        } catch (e) {
            console.error('resend', p.key, e.message);
        }
    }
}

async function handleAck(env, url) {
    const key = url.searchParams.get('i') || '';
    if (url.searchParams.get('k') !== await sign(env, 'ack', key)) return new Response('Forbidden', { status: 403 });
    await env.DB.prepare('UPDATE pushes SET received_at = ? WHERE key = ? AND received_at IS NULL').bind(Date.now(), key).run();
    return new Response('ok');
}

/** Push to every registered device. Succeeds if at least one accepts it. */
async function deliver(env, payload, key, ttl) {
    const subs = (await env.DB.prepare('SELECT * FROM subscriptions').all()).results;
    // Same topic: a resend replaces the copy still waiting for an offline phone
    const topic = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(key)))).slice(0, 32);
    const errors = [];
    let delivered = 0;
    for (const sub of subs) {
        try {
            const res = await fetch(sub.endpoint, {
                method: 'POST',
                headers: {
                    'Authorization': await vapidHeader(env, sub.endpoint),
                    'Content-Encoding': 'aes128gcm',
                    'Content-Type': 'application/octet-stream',
                    'TTL': String(ttl),
                    'Topic': topic,
                    'Urgency': 'high',
                },
                body: await encryptPush(sub, payload),
            });
            if (res.ok) delivered++;
            else errors.push(`push ${res.status}: ${(await res.text()).slice(0, 200)}`);
            // The device unsubscribed or uninstalled the app
            if (res.status === 404 || res.status === 410) await env.DB.prepare('DELETE FROM subscriptions WHERE endpoint = ?').bind(sub.endpoint).run();
        } catch (e) {
            errors.push(e.message);
        }
    }
    if (!delivered) throw new Error(errors.join('; ') || 'no devices registered');
    if (errors.length) console.error('partial delivery:', errors.join('; '));
}

const shorten = (s, max) => (s.length > max ? s.slice(0, max - 1) + '…' : s);

async function sendReminder(env, ev, date, key, now) {
    await notify(env, {
        // The title is a single line on Android; long text goes in full in the body
        title: shorten(ev.text || 'Reminder', 40),
        body: ev.text.length > 40 ? `${ev.time} ${ev.text}` : ev.time || '',
        tag: `${ev.id}|${date}`,
        id: ev.id,
        date,
        url: `${env.BASE_URL}/done?e=${encodeURIComponent(ev.id)}&d=${date}&k=${await sign(env, ev.id, date)}`,
    }, { key, now, hours: REMINDER_HOURS, eventId: ev.id });
}

async function digestMessage(db, type, today) {
    const date = type === 'evening' ? addDays(today, 1) : today;
    const { markers, oneoff, recurring } = await getData(db);
    const has = (t) => (markers[date] || []).includes(t);
    const weekend = isWeekend(date);

    if (type === 'pickup') {
        return !weekend && has('custody') && !has('school') ? 'Ella: pick up from school 🔥🔥🔥' : null;
    }

    const light = (on) => (on ? '🟢' : '🔴');
    const events = [
        ...oneoff.filter((e) => e.date === date && !e.completed).map((e) => ({ ...e, icon: '🟡' })),
        ...recurring.filter((e) => occursOn({ kind: 'rec', day: e.day, created_at: e.createdAt }, date) && !e.completed.includes(date)).map((e) => ({ ...e, icon: '🟠' })),
    ].sort((a, b) => (a.time || '').localeCompare(b.time || ''));
    const summary = `Ella: ${light(has('custody'))} | S: ${light(!weekend && !has('school'))} | W: ${light(!weekend && !has('work'))}`;
    return [summary + (events.length ? ' | Events: 🟡' : ''), ...events.map((e) => `${e.icon} ${e.time ? e.time + ' ' : ''}${shorten(e.text, 80)}`)].join('\n').slice(0, 1200); // push limit is 4 KB
}

async function runMinute(env, now) {
    const db = env.DB;
    const nowStr = madrid(now);
    const today = nowStr.slice(0, 10);
    const sent = new Set((await db.prepare('SELECT key FROM sent WHERE at > ?').bind(now - 3 * 864e5).all()).results.map((r) => r.key));
    const markSent = (key) => db.prepare('INSERT OR IGNORE INTO sent VALUES (?, ?)').bind(key, now).run();
    // Marked only after a successful send: a failure is retried the next minute
    const attempt = async (label, fn) => {
        try { await fn(); } catch (e) { console.error(label, e.message); }
    };

    for (const { type, time, hours } of DIGESTS) {
        const key = `digest:${type}:${today}`;
        const due = `${today} ${time}`;
        if (due > nowStr || due < madrid(now - DIGEST_WINDOW) || sent.has(key)) continue;
        await attempt(key, async () => {
            const message = await digestMessage(db, type, today);
            if (message) await notify(env, { title: 'MyCalendar', body: message, tag: key }, { key, now, hours });
            await markSent(key);
            if (type === 'morning') {
                await db.prepare('DELETE FROM sent WHERE at < ?').bind(now - 30 * 864e5).run();
                await db.prepare('DELETE FROM pushes WHERE sent_at < ?').bind(now - 30 * 864e5).run();
            }
        });
    }

    await attempt('resend', () => resendUnconfirmed(env, now));

    const timed = (await db.prepare(`SELECT * FROM events WHERE time IS NOT NULL AND (kind = 'rec' OR date >= ?)`).bind(addDays(today, -1)).all()).results;
    const snoozes = (await db.prepare('SELECT e.*, s.date AS sdate, s.due AS sdue FROM snoozes s JOIN events e ON e.id = s.event_id WHERE s.due <= ?').bind(now).all()).results;
    if (!timed.length && !snoozes.length) return;
    const done = new Set((await db.prepare('SELECT event_id, date FROM done WHERE date = \'\' OR date >= ?').bind(addDays(today, -7)).all()).results.map((r) => `${r.event_id}|${r.date}`));

    const oldest = madrid(now - REMINDER_HOURS * 3600e3);
    for (const ev of timed) {
        for (const date of [addDays(today, -1), today]) {
            const due = `${date} ${ev.time}`;
            const key = `event:${ev.id}:${due}`;
            if (!occursOn(ev, date) || due > nowStr || due < oldest || due < ev.set_at) continue;
            if (sent.has(key) || done.has(`${ev.id}|${doneDate(ev, date)}`)) continue;
            await attempt(key, async () => {
                await sendReminder(env, ev, date, key, now);
                await markSent(key);
            });
        }
    }

    for (const ev of snoozes) {
        await attempt(`snooze:${ev.id}`, async () => {
            if (!done.has(`${ev.id}|${doneDate(ev, ev.sdate)}`)) await sendReminder(env, ev, ev.sdate, `snooze:${ev.id}:${ev.sdue}`, now);
            await db.prepare('DELETE FROM snoozes WHERE event_id = ? AND date = ? AND due <= ?').bind(ev.id, ev.sdate, now).run();
        });
    }
}

// ---- Done button (signed link, called by the service worker) ----

async function handleDone(env, url) {
    const id = url.searchParams.get('e') || '';
    const date = url.searchParams.get('d') || '';
    if (url.searchParams.get('k') !== await sign(env, id, date)) return new Response('Forbidden', { status: 403 });
    const ev = await env.DB.prepare('SELECT kind FROM events WHERE id = ?').bind(id).first();
    if (ev) await env.DB.batch(opStatements(env.DB, { t: 'done', id, date: doneDate(ev, date), on: true }, Date.now()));
    return new Response('ok');
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
        if (url.pathname === '/done' && request.method === 'POST') return handleDone(env, url);
        if (url.pathname === '/ack' && request.method === 'POST') return handleAck(env, url);

        const json = (body, status = 200) => Response.json(body, { status, headers: { ...CORS, 'Cache-Control': 'no-store' } });
        if (!env.API_KEY || request.headers.get('Authorization') !== `Bearer ${env.API_KEY}`) return json({ error: 'unauthorized' }, 401);

        if (url.pathname === '/data' && request.method === 'GET') return json(await getData(env.DB));
        if (url.pathname === '/ops' && request.method === 'POST') {
            const { ops } = await request.json();
            const statements = ops.flatMap((op) => opStatements(env.DB, op, Date.now()));
            if (statements.length) await env.DB.batch(statements);
            return json({ ok: true });
        }
        if (url.pathname === '/push' && request.method === 'POST') {
            const { endpoint, keys, acks, test } = await request.json();
            await env.DB.prepare('INSERT OR REPLACE INTO subscriptions (endpoint, p256dh, auth, acks) VALUES (?, ?, ?, ?)').bind(endpoint, keys.p256dh, keys.auth, acks ? 1 : 0).run();
            if (test) await notify(env, { title: 'MyCalendar', body: 'Alerts enabled ✓', tag: 'test' }, { key: `test:${Date.now()}`, now: Date.now(), hours: 0.25 });
            return json({ ok: true });
        }
        return json({ error: 'not found' }, 404);
    },

    async scheduled(controller, env) {
        await runMinute(env, controller.scheduledTime);
    },
};
