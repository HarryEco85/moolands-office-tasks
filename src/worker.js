import { DurableObject } from "cloudflare:workers";
import { makeVapidKeys, sendPush } from "./push.js";

const PAL = ["#2f5bd3", "#e0569b", "#0f7b6c", "#b7791f", "#8e3b8e", "#3d8b37", "#c8371e", "#4a5568"];
const REP = ["daily", "weekdays", "weekly", "fortnightly", "monthly"];
const SESSION_DAYS = 30;
const hrs = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.min(Math.round(n * 4) / 4, 720) : 0; };
const PBKDF2_ITER = 10000; // kept low to fit the Workers free-plan CPU limit; logins are rate-limited below

const json = (d, s = 200, h = {}) => new Response(JSON.stringify(d), { status: s, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...h } });
const str = (v, max = 500) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const randToken = (n = 32) => b64(crypto.getRandomValues(new Uint8Array(n))).replace(/[+/=]/g, (c) => ({ "+": "-", "/": "_", "=": "" }[c]));

async function hashPw(password, saltB64) {
  const salt = saltB64 ? Uint8Array.from(atob(saltB64), (c) => c.charCodeAt(0)) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITER }, key, 256);
  return { salt: b64(salt), hash: b64(bits) };
}
function safeEq(a, b) { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; }

const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Europe/London" });
const fmt = (d) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
function nextDue(due, rep) {
  const td = today();
  const [y, m, dd] = (due || td).split("-").map(Number);
  let d = new Date(y, m - 1, dd);
  const day0 = dd;
  const step = () => {
    if (rep === "daily") d.setDate(d.getDate() + 1);
    else if (rep === "weekdays") { do d.setDate(d.getDate() + 1); while (d.getDay() === 0 || d.getDay() === 6); }
    else if (rep === "weekly") d.setDate(d.getDate() + 7);
    else if (rep === "fortnightly") d.setDate(d.getDate() + 14);
    else { const n = new Date(d.getFullYear(), d.getMonth() + 1, 1); n.setDate(Math.min(day0, new Date(n.getFullYear(), n.getMonth() + 1, 0).getDate())); d = n; }
  };
  step(); let g = 0; while (fmt(d) <= td && g++ < 1000) step();
  return fmt(d);
}

// UTC ms for a given London date (YYYY-MM-DD) at a given hour, DST-aware
function londonAt(dateStr, hour) {
  const [y, m, d] = dateStr.split("-").map(Number);
  let t = Date.UTC(y, m - 1, d, hour);
  const h = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "numeric", hourCycle: "h23" }).format(new Date(t)));
  return t - ((h - hour + 24) % 24) * 3600e3;
}
const WORKDAY_START = 8; // a repeating task's time limit counts from 8am on the day it's due

export class Board extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.env = env;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)");
      this.sql.exec("CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE, name TEXT, salt TEXT, hash TEXT, admin INTEGER, created INTEGER)");
      this.sql.exec("CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, uid TEXT, exp INTEGER)");
      this.sql.exec("CREATE TABLE IF NOT EXISTS fails (email TEXT PRIMARY KEY, n INTEGER, until INTEGER)");
      this.sql.exec("CREATE TABLE IF NOT EXISTS subs (endpoint TEXT PRIMARY KEY, uid TEXT, p256dh TEXT, auth TEXT, created INTEGER)");
      try { this.sql.exec("ALTER TABLE subs ADD COLUMN mobile INTEGER") } catch (e) { }
      this.sql.exec("DELETE FROM subs WHERE mobile IS NULL OR mobile = 1"); // PCs only
      this.sql.exec("CREATE TABLE IF NOT EXISTS pushq (id INTEGER PRIMARY KEY AUTOINCREMENT, endpoint TEXT, payload TEXT, tries INTEGER DEFAULT 0)");
      if (!this.sql.exec("SELECT 1 FROM kv WHERE k = 'mig_overdue'").toArray().length) {
        const r = this.sql.exec("SELECT v FROM kv WHERE k = 'board'").toArray()[0];
        if (r) { const b = JSON.parse(r.v); for (const t of Object.values(b.tasks || {})) if (t.deadline && t.deadline < Date.now()) t.overdueSent = true; this.sql.exec("UPDATE kv SET v = ? WHERE k = 'board'", JSON.stringify(b)); }
        this.sql.exec("INSERT INTO kv (k, v) VALUES ('mig_overdue', '1')");
      }
      if (!this.sql.exec("SELECT 1 FROM kv WHERE k = 'mig_gw_people'").toArray().length) {
        const g = this.board("gw"), old = Object.fromEntries(g.people.map((p) => [p.name.toLowerCase(), p.color]));
        g.people = [["Chris", "#2f5bd3"], ["Daniel", "#b7791f"], ["Shelby", "#8e3b8e"], ["Naomi", "#e0569b"]].map(([name, color]) => ({ name, color: old[name.toLowerCase()] || color }));
        this.save(g, "gw");
        this.sql.exec("INSERT INTO kv (k, v) VALUES ('mig_gw_people', '1')");
      }
    });
  }

  // Two sides share logins: "reactive" (original board, key 'board') and "gw" (Groundworks/CCTV, key 'board_gw')
  board(side = "reactive") {
    const key = side === "gw" ? "board_gw" : "board";
    const r = this.sql.exec("SELECT v FROM kv WHERE k = ?", key).toArray()[0];
    let b = r ? JSON.parse(r.v) : null;
    if (!b && side === "gw") { b = { tasks: {}, people: this.board("reactive").people.map((p) => ({ ...p })), alerts: [] }; }
    b ||= {};
    b.tasks ||= {}; b.people ||= []; b.alerts ||= [];
    return b;
  }
  save(b, side = "reactive") { b.alerts = b.alerts.slice(-300); this.sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)", side === "gw" ? "board_gw" : "board", JSON.stringify(b)); }
  digestKey() {
    const r = this.sql.exec("SELECT v FROM kv WHERE k = 'digestKey'").toArray()[0];
    if (r) return r.v;
    const k = randToken(18);
    this.sql.exec("INSERT INTO kv (k, v) VALUES ('digestKey', ?)", k);
    return k;
  }
  async vapid() {
    const r = this.sql.exec("SELECT v FROM kv WHERE k = 'vapid'").toArray()[0];
    if (r) return JSON.parse(r.v);
    const v = await makeVapidKeys();
    this.sql.exec("INSERT INTO kv (k, v) VALUES ('vapid', ?)", JSON.stringify(v));
    return v;
  }
  uidsForName(name) {
    if (!name) return [];
    return this.sql.exec("SELECT id FROM users WHERE lower(name) = lower(?)", name).toArray().map((u) => u.id);
  }
  // Queue a push for everyone except `byUid` and anyone in `skip`; sent from alarm() so it gets its own CPU budget
  queuePush(byUid, payload, skip = []) {
    const subs = this.sql.exec("SELECT endpoint, uid FROM subs WHERE uid != ? AND mobile = 0", byUid).toArray().filter((x) => !skip.includes(x.uid));
    for (const s of subs) this.sql.exec("INSERT INTO pushq (endpoint, payload) VALUES (?, ?)", s.endpoint, JSON.stringify(payload));
    if (subs.length) this.ctx.storage.setAlarm(Date.now() + 200);
  }
  // Queue a push only to the given users (never to `byUid`)
  queuePushTo(uids, byUid, payload) {
    const want = uids.filter((u) => u && u !== byUid);
    if (!want.length) return;
    const subs = this.sql.exec("SELECT endpoint, uid FROM subs WHERE mobile = 0").toArray().filter((x) => want.includes(x.uid));
    for (const s of subs) this.sql.exec("INSERT INTO pushq (endpoint, payload) VALUES (?, ?)", s.endpoint, JSON.stringify(payload));
    if (subs.length) this.ctx.storage.setAlarm(Date.now() + 200);
  }
  adminIds() { return this.sql.exec("SELECT id FROM users WHERE admin = 1").toArray().map((u) => u.id); }
  // Wake up for the next deadline (to send overdue pop-ups) unless a push is already queued sooner
  async scheduleNext() {
    if (this.sql.exec("SELECT COUNT(*) AS n FROM pushq").toArray()[0].n) { await this.ctx.storage.setAlarm(Date.now() + 300); return; }
    const now = Date.now();
    const next = [...Object.values(this.board().tasks), ...Object.values(this.board("gw").tasks)].filter((t) => t.status !== "done" && t.deadline && !t.overdueSent).map((t) => t.deadline).reduce((m, d) => Math.min(m, d), Infinity);
    if (next !== Infinity) await this.ctx.storage.setAlarm(Math.max(next + 5000, now + 1000));
  }
  // Copy the board into D1 so scheduled jobs can read it with a plain SQL query
  async writeSnapshot() {
    if (!this.env.SNAP) return;
    const B = this.board(), now = Date.now(), td = today();
    const endToday = londonAt(td, 23) + 59 * 60e3;
    const fmtD = (d) => d.split("-").reverse().join("/");
    const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
    const keep = Object.values(B.tasks).filter((t) => t.status !== "done" || (t.doneAt && t.doneAt > now - 14 * 864e5));
    const stmts = [this.env.SNAP.prepare("DELETE FROM tasks")];
    for (const t of keep) {
      const createdDay = new Date(t.createdAt || now).toLocaleDateString("en-CA", { timeZone: "Europe/London" });
      const open = t.status !== "done";
      const over = !open ? false : (t.due && t.due > td) ? false : t.deadline ? t.deadline < now : ((t.due && t.due < td) || (!t.due && createdDay < td));
      const lastNote = Array.isArray(t.notes) && t.notes.length ? t.notes[t.notes.length - 1] : null;
      let timing = "";
      if (!open) timing = "done";
      else if (t.due && t.due > td) timing = "due " + fmtD(t.due);
      else if (t.deadline) { const m = Math.round(Math.abs(t.deadline - now) / 60000); const txt = m >= 60 ? Math.floor(m / 60) + "h " + (m % 60) + "m" : m + "m"; timing = t.deadline < now ? "overdue by " + txt : txt + " left"; }
      else if (t.due) timing = t.due < td ? "overdue (was due " + fmtD(t.due) + ")" : "due today";
      if (!timing && over) timing = "carried over from " + fmtD(createdDay);
      const status = !open ? "Done" : t.status === "progress" ? "In progress" : "To do";
      const todayish = open && (t.status === "progress" || !t.due || t.due <= td || (t.deadline && t.deadline <= endToday));
      const onTime = !open && t.deadline ? (t.doneAt <= t.deadline ? "on time" : "late") : null;
      const sort = (over ? 0 : 100) + (t.urgent ? 0 : 10) + (status === "In progress" ? 0 : 1) + (todayish ? 0 : 1000) + (open ? 0 : 5000);
      stmts.push(this.env.SNAP.prepare("INSERT INTO tasks (id, title, assigned_to, status, urgent, overdue, time_text, due, hours, created_at, created_by, done_at, done_by, done_note, on_time, last_note, sort_key, snapshot_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .bind(t.id, t.title, t.assignee || "Unassigned", todayish || !open ? status : "Not due yet", t.urgent ? 1 : 0, over ? 1 : 0, timing, t.due || null, t.hours || null, iso(t.createdAt), t.createdBy || "", iso(t.doneAt), t.doneName || null, t.doneNote || null, onTime, lastNote ? `${lastNote.name}: ${lastNote.text}` : null, sort, new Date(now).toISOString()));
    }
    try { await this.env.SNAP.batch(stmts); } catch (e) { console.error("snapshot", e); }
  }
  checkOverdue() { this.checkOverdueSide("reactive"); this.checkOverdueSide("gw"); }
  checkOverdueSide(side) {
    const b = this.board(side), now = Date.now(), pre = side === "gw" ? "GW/CCTV · " : "";
    let changed = false;
    for (const t of Object.values(b.tasks)) {
      if (t.status === "done" || !t.deadline || t.overdueSent || t.deadline > now || (t.due && t.due > today())) continue;
      t.overdueSent = true; changed = true;
      const payload = { title: pre + (t.urgent ? "⚑ " : "") + "⏱ Overdue: " + t.title, body: (t.assignee ? `Assigned to ${t.assignee}` : "Unassigned — can someone pick this up?") + ` · ${t.hours < 1 ? Math.round(t.hours * 60) + " mins" : t.hours + "h"} limit passed`, tag: "over-" + t.id };
      const owner = this.uidsForName(t.assignee);
      // Assigned to someone with a login: just them. Unassigned (or no matching login): everyone.
      if (owner.length) this.queuePushTo(owner, "", payload); else this.queuePush("", payload);
    }
    if (changed) this.save(b, side);
  }
  async alarm() {
    this.checkOverdue();
    const vapid = await this.vapid();
    const batch = this.sql.exec("SELECT q.id, q.endpoint, q.payload, q.tries, s.p256dh, s.auth FROM pushq q LEFT JOIN subs s ON s.endpoint = q.endpoint ORDER BY q.id LIMIT 3").toArray();
    for (const j of batch) {
      if (!j.p256dh) { this.sql.exec("DELETE FROM pushq WHERE id = ?", j.id); continue; }
      let status = 0;
      try { status = await sendPush({ endpoint: j.endpoint, p256dh: j.p256dh, auth: j.auth }, JSON.parse(j.payload), vapid, "mailto:" + (this.env.ADMIN_EMAIL || "admin@example.com")); } catch (e) { console.error("push", e); }
      if (status === 404 || status === 410) { this.sql.exec("DELETE FROM subs WHERE endpoint = ?", j.endpoint); this.sql.exec("DELETE FROM pushq WHERE id = ?", j.id); }
      else if ((status >= 200 && status < 300) || j.tries >= 3) this.sql.exec("DELETE FROM pushq WHERE id = ?", j.id);
      else this.sql.exec("UPDATE pushq SET tries = tries + 1 WHERE id = ?", j.id);
    }
    await this.scheduleNext();
  }
  chat(side = "reactive") {
    const r = this.sql.exec("SELECT v FROM kv WHERE k = ?", side === "gw" ? "chat_gw" : "chat").toArray()[0];
    return r ? JSON.parse(r.v) : [];
  }
  saveChat(list, side = "reactive") { this.sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)", side === "gw" ? "chat_gw" : "chat", JSON.stringify(list.slice(-500))); }
  users() { return this.sql.exec("SELECT id, email, name, admin, created FROM users ORDER BY created").toArray(); }
  userOut(u) { return { id: u.id, email: u.email, name: u.name, admin: !!u.admin, createdAt: u.created }; }

  getMe(req) {
    const m = (req.headers.get("Cookie") || "").match(/(?:^|;\s*)mt_session=([^;]+)/);
    if (!m) return null;
    const now = Date.now();
    const s = this.sql.exec("SELECT uid, exp FROM sessions WHERE token = ?", m[1]).toArray()[0];
    if (!s || s.exp < now) return null;
    return this.sql.exec("SELECT id, email, name, admin, created FROM users WHERE id = ?", s.uid).toArray()[0] || null;
  }
  newSession(userId) {
    const token = randToken();
    this.sql.exec("DELETE FROM sessions WHERE exp < ?", Date.now());
    this.sql.exec("INSERT INTO sessions (token, uid, exp) VALUES (?, ?, ?)", token, userId, Date.now() + SESSION_DAYS * 864e5);
    return `mt_session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`;
  }
  stateFor(me, side = "reactive") {
    const b = this.board(side);
    let fixed = false;
    const td = today();
    for (const t of Object.values(b.tasks)) {
      if (t.status !== "done" && t.hours && t.due && t.due > td) {
        const want = londonAt(t.due, WORKDAY_START) + t.hours * 3600e3;
        if (t.deadline !== want) { t.deadline = want; t.overdueSent = false; fixed = true; }
      }
    }
    if (fixed) this.save(b, side);
    const other = this.board(side === "gw" ? "reactive" : "gw"), od = Object.values(other.tasks).filter((t) => t.status !== "done");
    return { side, tasks: Object.values(b.tasks), people: b.people, alerts: b.alerts.slice(-80).reverse(), chat: this.chat(side).slice(-80), me: this.userOut(me), otherOpen: od.length };
  }

  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/api\/?/, "");
    const method = req.method;
    const side = (req.headers.get("X-Side") || url.searchParams.get("side")) === "gw" ? "gw" : "reactive";
    const pre = side === "gw" ? "GW/CCTV · " : "";
    const body = method === "POST" ? await req.json().catch(() => ({})) : {};
    const ADMIN_EMAIL = (this.env.ADMIN_EMAIL || "").toLowerCase();

    try {
      // ---------- public ----------
      if (path === "_snapshot" && req.headers.get("X-Internal") === "cron") { await this.writeSnapshot(); return json({ ok: true }); }
      if (path === "setup-status" && method === "GET") return json({ needsSetup: this.users().length === 0, adminEmail: ADMIN_EMAIL });

      if (path === "setup" && method === "POST") {
        if (this.users().length) return json({ error: "Setup has already been done." }, 403);
        const pw = typeof body.password === "string" ? body.password : "";
        if (pw.length < 8) return json({ error: "Use at least 8 characters." }, 400);
        const name = str(body.name, 40) || "Harry";
        const { salt, hash } = await hashPw(pw);
        const id = uid();
        this.sql.exec("INSERT INTO users (id, email, name, salt, hash, admin, created) VALUES (?, ?, ?, ?, ?, 1, ?)", id, ADMIN_EMAIL, name, salt, hash, Date.now());
        const b = this.board();
        if (!b.people.some((p) => p.name.toLowerCase() === name.toLowerCase())) { b.people.unshift({ name, color: PAL[0] }); this.save(b); }
        return json({ ok: true }, 200, { "Set-Cookie": this.newSession(id) });
      }

      if (path === "login" && method === "POST") {
        const email = str(body.email, 120).toLowerCase(), pw = typeof body.password === "string" ? body.password : "";
        const now = Date.now();
        const f = this.sql.exec("SELECT n, until FROM fails WHERE email = ?", email).toArray()[0];
        if (f && f.until > now) return json({ error: "Too many wrong attempts. Try again in 10 minutes." }, 429);
        const u = this.sql.exec("SELECT * FROM users WHERE email = ?", email).toArray()[0];
        let ok = u && safeEq((await hashPw(pw, u.salt)).hash, u.hash);
        if (u && !ok && pw.trim() !== pw) ok = safeEq((await hashPw(pw.trim(), u.salt)).hash, u.hash); // forgive copy-paste spaces
        if (!ok) {
          const n = (f ? f.n : 0) + 1;
          this.sql.exec("INSERT OR REPLACE INTO fails (email, n, until) VALUES (?, ?, ?)", email, n >= 5 ? 0 : n, n >= 5 ? now + 600_000 : 0);
          return json({ error: "Wrong email or password." }, 401);
        }
        this.sql.exec("DELETE FROM fails WHERE email = ?", email);
        return json({ ok: true }, 200, { "Set-Cookie": this.newSession(u.id) });
      }

      if (path === "admin-reset" && method === "POST") {
        const code = String(this.env.RESET_CODE || "");
        const given = typeof body.code === "string" ? body.code.trim() : "";
        const now = Date.now();
        const f = this.sql.exec("SELECT n, until FROM fails WHERE email = '#reset'").toArray()[0];
        if (f && f.until > now) return json({ error: "Too many wrong attempts. Try again in 10 minutes." }, 429);
        if (code.length < 6) return json({ error: "No reset code is set up in Cloudflare yet." }, 400);
        if (!safeEq(given, code)) {
          const n = (f ? f.n : 0) + 1;
          this.sql.exec("INSERT OR REPLACE INTO fails (email, n, until) VALUES ('#reset', ?, ?)", n >= 5 ? 0 : n, n >= 5 ? now + 600_000 : 0);
          return json({ error: "That reset code doesn't match." }, 401);
        }
        const pw = typeof body.password === "string" ? body.password : "";
        if (pw.length < 8) return json({ error: "Use at least 8 characters." }, 400);
        const adminU = this.sql.exec("SELECT id FROM users WHERE admin = 1 ORDER BY created LIMIT 1").toArray()[0];
        if (!adminU) return json({ error: "No admin login exists yet — use first-time setup." }, 400);
        const { salt, hash } = await hashPw(pw);
        this.sql.exec("UPDATE users SET salt = ?, hash = ?, email = ? WHERE id = ?", salt, hash, ADMIN_EMAIL, adminU.id);
        this.sql.exec("DELETE FROM sessions WHERE uid = ?", adminU.id);
        this.sql.exec("DELETE FROM fails");
        return json({ ok: true }, 200, { "Set-Cookie": this.newSession(adminU.id) });
      }

      if (path === "logout" && method === "POST") {
        const m = (req.headers.get("Cookie") || "").match(/(?:^|;\s*)mt_session=([^;]+)/);
        if (m) this.sql.exec("DELETE FROM sessions WHERE token = ?", m[1]);
        return json({ ok: true }, 200, { "Set-Cookie": "mt_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0" });
      }

      if (path === "digest" && method === "GET") {
        const given = url.searchParams.get("key") || "";
        if (!this.users().length || !safeEq(given, this.digestKey())) return json({ error: "Forbidden" }, 403);
        if (url.searchParams.get("outstanding")) {
          const B = this.board(), now = Date.now(), td = today();
          const endToday = londonAt(td, 23) + 59 * 60e3;
          const fmtD = (d) => d.split("-").reverse().join("/");
          const list = Object.values(B.tasks)
            .filter((t) => t.status !== "done" && (t.status === "progress" || !t.due || t.due <= td || (t.deadline && t.deadline <= endToday)))
            .map((t) => {
              const createdDay = new Date(t.createdAt || now).toLocaleDateString("en-CA", { timeZone: "Europe/London" });
              const over = (t.due && t.due > td) ? false : t.deadline ? t.deadline < now : ((t.due && t.due < td) || (!t.due && createdDay < td));
              const lastNote = Array.isArray(t.notes) && t.notes.length ? t.notes[t.notes.length - 1] : null;
              let timing = "";
              if (t.deadline) { const m = Math.round(Math.abs(t.deadline - now) / 60000); const txt = m >= 60 ? Math.floor(m / 60) + "h " + (m % 60) + "m" : m + "m"; timing = t.deadline < now ? "overdue by " + txt : txt + " left"; }
              else if (t.due) timing = t.due < td ? "overdue (was due " + fmtD(t.due) + ")" : "due today";
              if (!timing && over) timing = "carried over from " + fmtD(createdDay);
              return { title: t.title, assignedTo: t.assignee || "Unassigned", status: t.status === "progress" ? "In progress" : "To do", urgent: !!t.urgent, overdue: !!over, timing, addedBy: t.createdBy || "", lastNote: lastNote ? `${lastNote.name}: ${lastNote.text}` : "" };
            })
            .sort((a, b) => (b.overdue - a.overdue) || (b.urgent - a.urgent) || a.assignedTo.localeCompare(b.assignedTo));
          if (url.searchParams.get("format") === "text") {
            const per = 5, pages = Math.max(1, Math.ceil(list.length / per)), pg = Math.min(pages, Math.max(1, Number(url.searchParams.get("page") || 1)));
            const clean = (v) => String(v || "").replace(/[\r\n|]+/g, " ").trim().slice(0, 160);
            // Short lines (under ~100 chars) so the page reader will copy them word for word
            const cut = (v, n) => { v = clean(v); return v.length > n ? v.slice(0, n - 1) + "…" : v; };
            const lines = list.slice((pg - 1) * per, pg * per).flatMap((t, i) => {
              const n = (pg - 1) * per + i + 1;
              return [
                `TASK ${n}: ${t.urgent ? "URGENT " : ""}${cut(t.title, 80)}`,
                `TASK ${n} WHO: ${cut(t.assignedTo, 30)} | ${t.status} | ${t.overdue ? "OVERDUE " : ""}${cut(t.timing, 30) || "-"}`,
                `TASK ${n} NOTE: ${cut(t.lastNote, 80) || "-"}`,
              ];
            });
            const head = `OUTSTANDING TASKS ${td} | TOTAL ${list.length} | OVERDUE ${list.filter((t) => t.overdue).length} | PAGE ${pg} OF ${pages}`;
            return new Response([head, ...lines, "END OF PAGE"].join("\n") + "\n", { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
          }
          return json({ date: td, count: list.length, overdueCount: list.filter((t) => t.overdue).length, outstanding: list });
        }
        if (url.searchParams.get("weekly")) {
          const B = this.board(), now = Date.now(), from = now - 7 * 864e5;
          const done = Object.values(B.tasks).filter((t) => t.status === "done" && t.doneAt >= from);
          const per = {};
          for (const t of done) {
            const k = t.doneName || "Unknown"; per[k] ||= { completed: 0, onTime: 0, late: 0, noLimit: 0 };
            per[k].completed++;
            if (!t.deadline) per[k].noLimit++; else if (t.doneAt <= t.deadline) per[k].onTime++; else per[k].late++;
          }
          const open = Object.values(B.tasks).filter((t) => t.status !== "done");
          const overdue = open.filter((t) => (t.due && t.due > today()) ? false : t.deadline ? t.deadline < now : (t.due && t.due < today())).map((t) => ({ title: t.title, assignedTo: t.assignee || "Unassigned", status: t.status === "progress" ? "In progress" : "To do", addedBy: t.createdBy, added: new Date(t.createdAt).toISOString() }));
          const olderThanWeek = open.filter((t) => t.createdAt < from && !(t.due && t.due > today())).map((t) => ({ title: t.title, assignedTo: t.assignee || "Unassigned", added: new Date(t.createdAt).toISOString() }));
          const timed = done.filter((t) => t.deadline);
          return json({ period: { from: new Date(from).toISOString(), to: new Date(now).toISOString() }, totalCompleted: done.length, onTimeRate: timed.length ? Math.round(100 * timed.filter((t) => t.doneAt <= t.deadline).length / timed.length) : null, perPerson: per, stillOpen: open.length, overdueNow: overdue, openForOverAWeek: olderThanWeek });
        }
        const since = Number(url.searchParams.get("since") || Date.now() - 3600_000);
        const done = this.board().alerts.filter((a) => a.type === "done" && a.at > since)
          .map((a) => ({ title: a.title, completedBy: a.name, assignedTo: a.assignee, note: a.note || "", at: new Date(a.at).toISOString() }));
        return json({ since: new Date(since).toISOString(), now: new Date().toISOString(), count: done.length, completed: done });
      }

      // ---------- signed in ----------
      const me = this.getMe(req);
      if (!me) return json({ error: "Not signed in" }, 401);

      if (path === "state" && method === "GET") return json(this.stateFor(me, side));
      if (path === "chat" && method === "POST") {
        const text = str(body.text, 1000);
        if (!text) return json({ error: "Write a message first." }, 400);
        const list = this.chat(side);
        const names = [...new Set([...this.board(side).people.map((p) => p.name), ...this.users().map((u) => u.name)].filter(Boolean))].sort((x, y) => y.length - x.length);
        const low = text.toLowerCase(), mentions = [];
        for (const n of names) {
          const k = "@" + n.toLowerCase();
          let i = low.indexOf(k);
          while (i >= 0) { const nx = low[i + k.length]; if (!nx || !/[a-z0-9]/.test(nx)) { if (!mentions.some((m) => m.toLowerCase() === n.toLowerCase())) mentions.push(n); break; } i = low.indexOf(k, i + 1); }
        }
        const msg = { id: uid(), by: me.id, name: me.name, text, at: Date.now(), mentions };
        list.push(msg); this.saveChat(list, side);
        const tagged = [...new Set(mentions.flatMap((n) => this.uidsForName(n)))].filter((u) => u !== me.id);
        if (tagged.length) this.queuePushTo(tagged, me.id, { title: pre + "💬 " + me.name + " mentioned you", body: text.slice(0, 140), tag: "chat-at-" + msg.id });
        this.queuePush(me.id, { title: pre + "💬 " + me.name, body: text.slice(0, 140), tag: "chat" }, tagged);
        return json(this.stateFor(me, side));
      }
      if (path === "chat-delete" && method === "POST") {
        const list = this.chat(side), m = list.find((x) => x.id === body.id);
        if (!m) return json(this.stateFor(me, side));
        if (m.by !== me.id && !me.admin) return json({ error: "You can only delete your own messages." }, 403);
        this.saveChat(list.filter((x) => x.id !== body.id), side);
        return json(this.stateFor(me, side));
      }
      if (path === "push-key" && method === "GET") return json({ key: (await this.vapid()).publicKey });
      if (path === "push-subscribe" && method === "POST") {
        const ep = str(body.endpoint, 1000), p = str(body.keys?.p256dh, 200), a = str(body.keys?.auth, 100);
        if (!/^https:\/\//.test(ep) || !p || !a) return json({ error: "Bad subscription." }, 400);
        const ua = req.headers.get("User-Agent") || "";
        if (/Android|iPhone|iPad|iPod|Mobi/i.test(ua) || req.headers.get("Sec-CH-UA-Mobile") === "?1") { this.sql.exec("DELETE FROM subs WHERE endpoint = ?", ep); return json({ error: "Notifications are for PCs only." }, 400); }
        this.sql.exec("INSERT OR REPLACE INTO subs (endpoint, uid, p256dh, auth, created, mobile) VALUES (?, ?, ?, ?, ?, 0)", ep, me.id, p, a, Date.now());
        return json({ ok: true });
      }
      if (path === "push-unsubscribe" && method === "POST") { this.sql.exec("DELETE FROM subs WHERE endpoint = ? AND uid = ?", str(body.endpoint, 1000), me.id); return json({ ok: true }); }
      if (path === "push-test" && method === "POST") {
        const mine = this.sql.exec("SELECT endpoint FROM subs WHERE uid = ?", me.id).toArray();
        for (const s of mine) this.sql.exec("INSERT INTO pushq (endpoint, payload) VALUES (?, ?)", s.endpoint, JSON.stringify({ title: "Notifications are on", body: "You'll get a pop-up when tasks are added or completed.", tag: "test" }));
        if (mine.length) this.ctx.storage.setAlarm(Date.now() + 200);
        return json({ ok: true, devices: mine.length });
      }
      if (path === "digest-key" && method === "GET") return me.admin ? json({ key: this.digestKey() }) : json({ error: "Admin only" }, 403);

      if (path === "password" && method === "POST") {
        const pw = typeof body.password === "string" ? body.password : "";
        if (pw.length < 8) return json({ error: "Use at least 8 characters." }, 400);
        const { salt, hash } = await hashPw(pw);
        this.sql.exec("UPDATE users SET salt = ?, hash = ? WHERE id = ?", salt, hash, me.id);
        return json({ ok: true });
      }

      if (path === "op" && method === "POST") {
        const B = this.board(side), now = Date.now(), op = body.op;
        const alert = (type, t, extra = {}) => B.alerts.push({ type, title: t.title, assignee: t.assignee || "", by: me.id, name: me.name, at: now, ...extra });
        const t = body.id ? B.tasks[body.id] : undefined;
        if (op === "add") {
          const title = str(body.title, 200); if (!title) return json({ error: "Task needs a title." }, 400);
          const n = { id: uid(), title, assignee: str(body.assignee, 40), due: /^\d{4}-\d\d-\d\d$/.test(body.due) ? body.due : "", urgent: !!body.urgent, repeat: REP.includes(body.repeat) ? body.repeat : "", status: "open", notes: [], createdAt: now, createdBy: me.name };
          n.hours = hrs(body.hours); n.deadline = !n.hours ? 0 : (n.due && n.due > today()) ? londonAt(n.due, WORKDAY_START) + n.hours * 3600e3 : now + n.hours * 3600e3;
          B.tasks[n.id] = n; alert("added", n);
          const extra = (n.hours ? ` · ${n.hours < 1 ? Math.round(n.hours * 60) + " mins" : n.hours + "h"} to complete` : "") + (n.due ? ` · due ${n.due.split("-").reverse().join("/")}` : "");
          const mine = this.uidsForName(n.assignee);
          this.queuePushTo(mine, me.id, { title: pre + (n.urgent ? "⚑ Urgent — " : "") + `${me.name} gave you a task`, body: n.title + extra, tag: "add-" + n.id });
          this.queuePush(me.id, { title: pre + (n.urgent ? "⚑ Urgent task: " : "New task: ") + n.title, body: `Added by ${me.name}` + (n.assignee ? ` · for ${n.assignee}` : "") + extra, tag: "add-" + n.id }, mine);
        } else if (op === "people") {
          if (!Array.isArray(body.people)) return json({ error: "Bad list." }, 400);
          B.people = body.people.slice(0, 40).map((p, i) => ({ name: str(p?.name, 40), color: /^#[0-9a-f]{6}$/i.test(p?.color) ? p.color : PAL[i % PAL.length] })).filter((p) => p.name);
        } else {
          if (!t) return json({ error: "That task no longer exists." }, 400);
          if (op === "update" || op === "edit") {
            const before = t.assignee || "";
            if ("title" in body) { const ti = str(body.title, 200); if (!ti) return json({ error: "Task needs a title." }, 400); t.title = ti; }
            if ("assignee" in body) t.assignee = str(body.assignee, 40);
            if ("urgent" in body) t.urgent = !!body.urgent;
            if ("repeat" in body) t.repeat = REP.includes(body.repeat) ? body.repeat : "";
            if ("due" in body) t.due = /^\d{4}-\d\d-\d\d$/.test(body.due) ? body.due : "";
            if ("hours" in body || "due" in body || "repeat" in body) {
              if ("hours" in body) t.hours = hrs(body.hours);
              const td = today();
              t.deadline = !t.hours ? 0 : (t.due && t.due > td) ? londonAt(t.due, WORKDAY_START) + t.hours * 3600e3 : (t.createdAt || now) + t.hours * 3600e3;
              t.overdueSent = !!t.deadline && t.deadline <= now; // don't fire an overdue pop-up just because of an edit
            }
            if ((t.assignee || "") !== before && t.assignee && t.status !== "done") {
              this.queuePushTo(this.uidsForName(t.assignee), me.id, { title: pre + (t.urgent ? "⚑ Urgent — " : "") + `${me.name} gave you a task`, body: t.title, tag: "assign-" + t.id });
            }
          } else if (op === "move") {
            if (body.to === "progress") { t.status = "progress"; t.startedAt = now; t.startedBy = me.name; Object.assign(t, { doneAt: 0, doneName: "", doneNote: "" }); alert("started", t); }
            else if (body.to === "open") { const was = t.status; t.status = "open"; if (t.deadline && t.deadline > now) t.overdueSent = false; Object.assign(t, { doneAt: 0, doneName: "", doneNote: "" }); if (was === "done") alert("reopened", t); }
          } else if (op === "complete") {
            const name = str(body.name, 40) || me.name, note = str(body.note, 1000);
            t.status = "done"; t.doneAt = now; t.doneName = name; t.doneNote = note; t.doneBy = me.name;
            alert("done", t, { name, note });
            this.queuePush(me.id, { title: pre + "✓ Completed: " + t.title, body: `By ${name}` + (note ? ` — ${note}` : ""), tag: "done-" + t.id });
            if (REP.includes(t.repeat)) {
              const n = { id: uid(), title: t.title, assignee: t.assignee || "", due: nextDue(t.due, t.repeat), urgent: !!t.urgent, repeat: t.repeat, status: "open", notes: [], createdAt: now, createdBy: t.createdBy || "" };
              n.hours = hrs(t.hours); n.deadline = n.hours ? londonAt(n.due, WORKDAY_START) + n.hours * 3600e3 : 0;
              B.tasks[n.id] = n;
            }
          } else if (op === "note") {
            const text = str(body.text, 1000); if (!text) return json({ error: "Write the note first." }, 400);
            const name = str(body.name, 40) || me.name;
            t.notes = [...(Array.isArray(t.notes) ? t.notes : []), { name, text, at: now }].slice(-50);
            alert("note", t, { name, note: text });
          } else if (op === "delete") {
            if (!me.admin && (t.createdBy || "").toLowerCase() !== (me.name || "").toLowerCase()) return json({ error: "Only Harry or the person who added a task can delete it." }, 403);
            delete B.tasks[t.id]; alert("deleted", t);
          }
          else return json({ error: "Unknown action." }, 400);
        }
        this.save(B, side);
        await this.scheduleNext();
        await this.writeSnapshot();
        return json(this.stateFor(me, side));
      }

      // ---------- admin: staff logins ----------
      if (path.startsWith("users")) {
        if (!me.admin) return json({ error: "Only Harry can manage logins." }, 403);
        const parts = path.split("/"), id = parts[1];
        if (method === "GET" && !id) return json({ users: this.users().map((u) => this.userOut(u)) });
        if (method === "POST" && !id) {
          const email = str(body.email, 120).toLowerCase(), name = str(body.name, 40), pw = typeof body.password === "string" ? body.password : "";
          if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: "Enter a valid email." }, 400);
          if (!name) return json({ error: "Enter their name." }, 400);
          if (pw.length < 8) return json({ error: "Temporary password must be at least 8 characters." }, 400);
          if (this.sql.exec("SELECT 1 FROM users WHERE email = ?", email).toArray().length) return json({ error: "That email already has a login." }, 400);
          const { salt, hash } = await hashPw(pw);
          const nid = uid();
          this.sql.exec("INSERT INTO users (id, email, name, salt, hash, admin, created) VALUES (?, ?, ?, ?, ?, 0, ?)", nid, email, name, salt, hash, Date.now());
          // New logins join the Reactive team, unless they're already on the Groundworks/CCTV team
          const onGw = this.board("gw").people.some((p) => p.name.toLowerCase() === name.toLowerCase());
          const b = this.board();
          if (!onGw && !b.people.some((p) => p.name.toLowerCase() === name.toLowerCase())) { b.people.push({ name, color: PAL[b.people.length % PAL.length] }); this.save(b); }
          return json({ ok: true });
        }
        if (method === "POST" && id && parts[2] === "password") {
          const pw = typeof body.password === "string" ? body.password : "";
          if (pw.length < 8) return json({ error: "Password must be at least 8 characters." }, 400);
          const { salt, hash } = await hashPw(pw);
          this.sql.exec("UPDATE users SET salt = ?, hash = ? WHERE id = ?", salt, hash, id);
          this.sql.exec("DELETE FROM sessions WHERE uid = ?", id);
          const tu = this.sql.exec("SELECT email FROM users WHERE id = ?", id).toArray()[0];
          if (tu) this.sql.exec("DELETE FROM fails WHERE email = ?", tu.email);
          return json({ ok: true });
        }
        if (method === "DELETE" && id) {
          if (id === me.id) return json({ error: "You can't remove your own login." }, 400);
          this.sql.exec("DELETE FROM users WHERE id = ?", id);
          this.sql.exec("DELETE FROM subs WHERE uid = ?", id);
          this.sql.exec("DELETE FROM sessions WHERE uid = ?", id);
          return json({ ok: true });
        }
      }
      return json({ error: "Not found" }, 404);
    } catch (e) {
      console.error(e);
      return json({ error: "Something went wrong. Try again." }, 500);
    }
  }
}

export default {
  async scheduled(event, env, ctx) {
    const stub = env.BOARD.get(env.BOARD.idFromName("main"));
    ctx.waitUntil(stub.fetch(new Request("https://internal/api/_snapshot", { headers: { "X-Internal": "cron" } })));
  },
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/api/_snapshot") return json({ error: "Not found" }, 404);
    if (url.pathname.startsWith("/api/")) {
      if (req.method === "POST") {
        const origin = req.headers.get("Origin");
        if (origin && new URL(origin).host !== url.host) return json({ error: "Bad origin" }, 403);
      }
      return env.BOARD.get(env.BOARD.idFromName("main")).fetch(req);
    }
    return env.ASSETS.fetch(req);
  },
};
