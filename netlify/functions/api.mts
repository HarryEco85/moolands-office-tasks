import { getStore } from "@netlify/blobs";
import { getUser, admin } from "@netlify/identity";
import type { Config, Context } from "@netlify/functions";

const ADMIN_EMAIL = (Netlify.env.get("ADMIN_EMAIL") || "").toLowerCase();
const DIGEST_KEY = Netlify.env.get("DIGEST_KEY") || "";
const PAL = ["#2f5bd3", "#e0569b", "#0f7b6c", "#b7791f", "#8e3b8e", "#3d8b37", "#c8371e", "#4a5568"];
const REP = ["daily", "weekdays", "weekly", "fortnightly", "monthly"];

type Task = Record<string, any>;
type Board = { tasks: Record<string, Task>; people: { name: string; color: string }[]; alerts: any[] };

const store = () => getStore({ name: "office", consistency: "strong" });
const json = (d: unknown, s = 200) => Response.json(d, { status: s });
const str = (v: unknown, max = 500) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

async function readBoard(): Promise<{ board: Board; etag?: string }> {
  const e = await store().getWithMetadata("board", { type: "json" });
  if (!e || !e.data) return { board: { tasks: {}, people: [], alerts: [] } };
  const b = e.data as Board;
  b.tasks ||= {}; b.people ||= []; b.alerts ||= [];
  return { board: b, etag: e.etag };
}

async function mutate(fn: (b: Board) => void): Promise<Board> {
  for (let i = 0; i < 6; i++) {
    const { board, etag } = await readBoard();
    fn(board);
    board.alerts = board.alerts.slice(-300);
    const r = etag
      ? await store().setJSON("board", board, { onlyIfMatch: etag })
      : await store().setJSON("board", board, { onlyIfNew: true });
    if (r.modified) return board;
    await new Promise((res) => setTimeout(res, 80 + Math.random() * 200));
  }
  throw new Error("busy");
}

const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Europe/London" });
const fmt = (d: Date) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
function nextDue(due: string, rep: string) {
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

const isAdmin = (u: any) => !!u?.email && u.email.toLowerCase() === ADMIN_EMAIL;
const nameOf = (u: any) => str(u?.name || u?.userMetadata?.full_name || "", 40) || (u?.email || "").split("@")[0];
const userOut = (u: any) => ({ id: u.id, email: u.email, name: nameOf(u), admin: isAdmin(u), createdAt: u.createdAt });

export default async (req: Request, context: Context) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api\/?/, "");
  const method = req.method;

  try {
    // ---- public endpoints ----
    if (path === "setup-status" && method === "GET") {
      const users = await admin.listUsers();
      return json({ needsSetup: users.length === 0, adminEmail: ADMIN_EMAIL });
    }
    if (path === "setup" && method === "POST") {
      const users = await admin.listUsers();
      if (users.length) return json({ error: "Setup already done." }, 403);
      const body = await req.json().catch(() => ({}));
      const password = typeof body.password === "string" ? body.password : "";
      if (password.length < 8) return json({ error: "Password must be at least 8 characters." }, 400);
      const name = str(body.name, 40) || "Harry";
      await admin.createUser({ email: ADMIN_EMAIL, password, data: { user_metadata: { full_name: name } } });
      return json({ ok: true });
    }
    if (path === "digest" && method === "GET") {
      if (!DIGEST_KEY || url.searchParams.get("key") !== DIGEST_KEY) return json({ error: "Forbidden" }, 403);
      const since = Number(url.searchParams.get("since") || Date.now() - 3600_000);
      const { board } = await readBoard();
      const done = board.alerts.filter((a) => a.type === "done" && a.at > since)
        .map((a) => ({ title: a.title, completedBy: a.name, assignedTo: a.assignee, note: a.note || "", at: new Date(a.at).toISOString() }));
      return json({ since: new Date(since).toISOString(), now: new Date().toISOString(), count: done.length, completed: done });
    }

    // ---- signed-in endpoints ----
    const me = await getUser();
    if (!me) return json({ error: "Not signed in" }, 401);
    const myName = nameOf(me);

    if (path === "state" && method === "GET") {
      const { board } = await readBoard();
      return json({ tasks: Object.values(board.tasks), people: board.people, alerts: isAdmin(me) ? board.alerts.slice(-80).reverse() : [], me: userOut(me) });
    }

    if (path === "op" && method === "POST") {
      const b = await req.json().catch(() => ({}));
      const op = b.op;
      const now = Date.now();
      let err = "";
      const board = await mutate((B) => {
        const alert = (type: string, t: Task, extra: object = {}) => B.alerts.push({ type, title: t.title, assignee: t.assignee || "", by: me.id, name: myName, at: now, ...extra });
        const t: Task | undefined = b.id ? B.tasks[b.id] : undefined;
        if (op === "add") {
          const title = str(b.title, 200); if (!title) { err = "Task needs a title."; return; }
          const n: Task = { id: uid(), title, assignee: str(b.assignee, 40), due: /^\d{4}-\d\d-\d\d$/.test(b.due) ? b.due : "", urgent: !!b.urgent, repeat: REP.includes(b.repeat) ? b.repeat : "", status: "open", notes: [], createdAt: now, createdBy: myName };
          B.tasks[n.id] = n; alert("added", n);
        } else if (op === "people") {
          if (!Array.isArray(b.people)) { err = "Bad list."; return; }
          B.people = b.people.slice(0, 40).map((p: any, i: number) => ({ name: str(p?.name, 40), color: /^#[0-9a-f]{6}$/i.test(p?.color) ? p.color : PAL[i % PAL.length] })).filter((p: any) => p.name);
        } else {
          if (!t) { err = "That task no longer exists."; return; }
          if (op === "update") {
            if ("assignee" in b) t.assignee = str(b.assignee, 40);
            if ("urgent" in b) t.urgent = !!b.urgent;
            if ("repeat" in b) t.repeat = REP.includes(b.repeat) ? b.repeat : "";
            if ("due" in b) t.due = /^\d{4}-\d\d-\d\d$/.test(b.due) ? b.due : "";
          } else if (op === "move") {
            const to = b.to;
            if (to === "progress") { t.status = "progress"; t.startedAt = now; t.startedBy = myName; Object.assign(t, { doneAt: 0, doneName: "", doneNote: "" }); alert("started", t); }
            else if (to === "open") { const was = t.status; t.status = "open"; Object.assign(t, { doneAt: 0, doneName: "", doneNote: "" }); if (was === "done") alert("reopened", t); }
          } else if (op === "complete") {
            const name = str(b.name, 40) || myName, note = str(b.note, 1000);
            t.status = "done"; t.doneAt = now; t.doneName = name; t.doneNote = note; t.doneBy = myName;
            alert("done", t, { name, note });
            if (REP.includes(t.repeat)) {
              const n: Task = { id: uid(), title: t.title, assignee: t.assignee || "", due: nextDue(t.due, t.repeat), urgent: !!t.urgent, repeat: t.repeat, status: "open", notes: [], createdAt: now, createdBy: t.createdBy || "" };
              B.tasks[n.id] = n;
            }
          } else if (op === "note") {
            const text = str(b.text, 1000); if (!text) { err = "Write the note first."; return; }
            const name = str(b.name, 40) || myName;
            t.notes = [...(Array.isArray(t.notes) ? t.notes : []), { name, text, at: now }].slice(-50);
            alert("note", t, { name, note: text });
          } else if (op === "delete") {
            delete B.tasks[t.id]; alert("deleted", t);
          } else err = "Unknown action.";
        }
      });
      if (err) return json({ error: err }, 400);
      return json({ tasks: Object.values(board.tasks), people: board.people, alerts: isAdmin(me) ? board.alerts.slice(-80).reverse() : [], me: userOut(me) });
    }

    // ---- admin: user management ----
    if (path.startsWith("users")) {
      if (!isAdmin(me)) return json({ error: "Only Harry can manage logins." }, 403);
      const id = path.split("/")[1];
      if (method === "GET" && !id) return json({ users: (await admin.listUsers()).map(userOut) });
      if (method === "POST" && !id) {
        const b = await req.json().catch(() => ({}));
        const email = str(b.email, 120).toLowerCase(), name = str(b.name, 40), password = typeof b.password === "string" ? b.password : "";
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: "Enter a valid email." }, 400);
        if (!name) return json({ error: "Enter their name." }, 400);
        if (password.length < 8) return json({ error: "Temporary password must be at least 8 characters." }, 400);
        const u = await admin.createUser({ email, password, data: { user_metadata: { full_name: name } } });
        await mutate((B) => { if (!B.people.some((p) => p.name.toLowerCase() === name.toLowerCase())) B.people.push({ name, color: PAL[B.people.length % PAL.length] }); });
        return json({ user: userOut(u) });
      }
      if (method === "POST" && id && path.endsWith("/password")) {
        const b = await req.json().catch(() => ({}));
        if (typeof b.password !== "string" || b.password.length < 8) return json({ error: "Password must be at least 8 characters." }, 400);
        await admin.updateUser(id, { password: b.password });
        return json({ ok: true });
      }
      if (method === "DELETE" && id) {
        if (id === me.id) return json({ error: "You can't remove your own login." }, 400);
        await admin.deleteUser(id);
        return json({ ok: true });
      }
    }

    return json({ error: "Not found" }, 404);
  } catch (e: any) {
    const msg = String(e?.message || e);
    if (msg === "busy") return json({ error: "Someone else was saving at the same time. Try again." }, 409);
    if (/already/i.test(msg)) return json({ error: "That email already has a login." }, 400);
    if (/identity/i.test(msg) && /not|missing|configured/i.test(msg)) return json({ error: "Netlify Identity isn't switched on for this site yet.", code: "no-identity" }, 503);
    console.error(e);
    return json({ error: "Something went wrong. Try again." }, 500);
  }
};

export const config: Config = { path: "/api/*" };
