const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const PAL = ['#2f5bd3', '#e0569b', '#0f7b6c', '#b7791f', '#8e3b8e', '#3d8b37', '#c8371e', '#4a5568'];
const REP = { daily: 'Daily', weekdays: 'Weekdays', weekly: 'Weekly', fortnightly: 'Fortnightly', monthly: 'Monthly' };
let expanded = null;
let side = (() => { const q = new URLSearchParams(location.search).get('side'); if (q === 'gw' || q === 'reactive') return q; try { return localStorage.getItem('mt-side') === 'gw' ? 'gw' : 'reactive' } catch (e) { return 'reactive' } })();
const SK = k => side === 'gw' ? k + '-gw' : k;
let view = (() => { try { return localStorage.getItem('mt-view') || 'today' } catch (e) { return 'today' } })();
let chat = [], chatSince = null;
let toastSince = null, tasks = [], people = [], alerts = [], me = null, filter = null, urgent = false, showAllDone = false, loaded = false, lastJson = '', pollT = null;

const today = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') };
const ago = t => { if (!t) return ''; const s = (Date.now() - t) / 1000; if (s < 60) return 'just now'; if (s < 3600) return Math.floor(s / 60) + 'm ago'; if (s < 86400) return Math.floor(s / 3600) + 'h ago'; return new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) };
const dueLabel = (d, td) => { if (d === td) return 'Due today'; const tm = new Date(); tm.setDate(tm.getDate() + 1); const tms = tm.getFullYear() + '-' + String(tm.getMonth() + 1).padStart(2, '0') + '-' + String(tm.getDate()).padStart(2, '0'); if (d === tms) return 'Due tomorrow'; return (d < td ? 'Overdue · ' : 'Due ') + dueTxt(d) };
const dueTxt = d => { if (!d) return ''; const [y, m, dd] = d.split('-').map(Number); return new Date(y, m - 1, dd).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }) };
const colorOf = n => (people.find(p => p.name === n) || {}).color || '#9a948b';
const note = t => { $('note').hidden = !t; $('note').textContent = t || '' };
const getSeen = () => { try { return +localStorage.getItem(SK('mt-seen')) || 0 } catch (e) { return 0 } };
const setSeen = v => { try { localStorage.setItem(SK('mt-seen'), String(v)) } catch (e) { } };
const dur = ms => { const m = Math.max(1, Math.round(Math.abs(ms) / 60000)); if (m < 60) return m + 'm'; const h = Math.floor(m / 60), mm = m % 60; if (h < 48) return h + 'h' + (mm ? ' ' + mm + 'm' : ''); return Math.round(h / 24) + ' days' };
const hl = h => h < 1 ? Math.round(h * 60) + 'm' : h + 'h';
const dueAt = t => { const v = Math.min(t.deadline || Infinity, t.due ? new Date(t.due + 'T23:59:59').getTime() : Infinity); return v === Infinity ? new Date(today() + 'T23:59:59').getTime() : v };
const isOver = t => {
  if (t.status === 'done') return false;
  const td = today();
  if (t.due && t.due > td) return false; // dated for a future day: never overdue
  if (t.deadline) return t.deadline < Date.now(); // otherwise a time limit decides
  if (t.due && t.due < td) return true;
  if (!t.due && !t.deadline && t.createdAt) { const c = new Date(t.createdAt); const cs = c.getFullYear() + '-' + String(c.getMonth() + 1).padStart(2, '0') + '-' + String(c.getDate()).padStart(2, '0'); return cs < td }
  return false;
};
const st = t => t.status === 'done' ? 'done' : t.status === 'progress' ? 'progress' : 'open';

/* ---------- API ---------- */
async function api(path, opts = {}) {
  const r = await fetch('/api/' + path, { method: opts.method || 'GET', headers: opts.body ? { 'Content-Type': 'application/json', 'X-Side': side } : { 'X-Side': side }, body: opts.body ? JSON.stringify(opts.body) : undefined, credentials: 'same-origin' });
  let d = {}; try { d = await r.json() } catch (e) { }
  if (r.status === 401 && !opts.noRedirect) { showAuth('login'); throw new Error('signed-out') }
  if (!r.ok) throw new Error(d.error || 'Something went wrong. Try again.');
  return d;
}
function apply(d) {
  if (d && d.side && d.side !== side) return;
  if (d && typeof d.otherOpen === 'number') { const o = $('sideOther'); o.textContent = d.otherOpen; o.hidden = !d.otherOpen }
  const j = JSON.stringify([d.tasks, d.people, d.alerts, d.chat]);
  me = d.me; loaded = true;
  if (j === lastJson) return; lastJson = j;
  tasks = d.tasks || []; people = d.people || []; alerts = d.alerts || []; chat = d.chat || [];
  chatNew();
  toastNew();
  render();
}
function paintSide() {
  document.querySelectorAll('[data-side]').forEach(b => { const on = b.dataset.side === side; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on) });
  const other = document.querySelector(`.sides [data-side="${side === 'gw' ? 'reactive' : 'gw'}"]`); other.appendChild($('sideOther'));
  $('boardName').textContent = side === 'gw' ? 'Groundworks / CCTV' : 'Reactive helpdesk';
  document.title = (side === 'gw' ? 'GW/CCTV' : 'Reactive') + ' · Office tasks';
}
function pickFilter() {
  let saved = null; try { saved = localStorage.getItem(SK('mt-filter')) } catch (e) { }
  const mine = (people.find(p => p.name.toLowerCase() === ((me && me.name) || '').toLowerCase()) || {}).name;
  filter = saved !== null && (saved === 'all' || saved === '' || people.some(p => p.name === saved)) ? saved : (mine || 'all');
}
async function switchSide(s) {
  if (s === side) return;
  side = s; try { localStorage.setItem('mt-side', s) } catch (e) { }
  history.replaceState(null, '', s === 'gw' ? '?side=gw' : location.pathname);
  tasks = []; alerts = []; chat = []; lastJson = ''; toastSince = null; chatSince = null; expanded = null;
  document.querySelectorAll('.drawer.on').forEach(d => d.classList.remove('on'));
  paintSide(); render(); await refresh(); pickFilter(); render();
}
document.querySelector('.sides').addEventListener('click', e => { const b = e.target.closest('[data-side]'); if (b) switchSide(b.dataset.side) });
paintSide();
async function refresh() { try { apply(await api('state')); note('') } catch (e) { console.error('refresh', e && e.stack || e); if (e.message !== 'signed-out') note("Can't reach the board right now — retrying.") } }
async function op(body) { try { apply(await api('op', { method: 'POST', body })); note('') } catch (e) { if (e.message !== 'signed-out') note(e.message) } }
let tick = null;
function startPolling() { clearInterval(pollT); pollT = setInterval(() => { if (!document.hidden) refresh() }, 8000); clearInterval(tick); tick = setInterval(() => { if (!document.hidden && loaded && $('ov').hidden && $('edOv').hidden) render() }, 60000) }
document.addEventListener('visibilitychange', () => { if (!document.hidden && me) refresh() });

/* ---------- auth screens ---------- */
let authMode = 'login', authToken = null;
function showAuth(mode, token) {
  authMode = mode; authToken = token || null; clearInterval(pollT); me = null;
  $('app').hidden = true; $('auth').hidden = false; $('aErr').textContent = ''; $('aErr').className = 'err';
  const M = {
    login: ['Sign in', 'Office tasks for the Moolands team.', 'Sign in', 'Password'],
    setup: ['First-time setup', 'Create the admin login. You can add staff once you\'re in.', 'Create admin login', 'Choose a password'],
    forgot: ['Forgot password', 'Staff: you don\'t need anything on this page — ask Harry and he\'ll send you a new temporary password. This page is only for Harry\'s own admin login.', 'Reset admin password', 'New admin password'],
  }[mode];
  $('aT').textContent = M[0]; $('aP').textContent = M[1]; $('aGo').textContent = M[2]; $('aPassL').textContent = M[3];
  $('fName').hidden = mode !== 'setup';
  $('fEmail').hidden = mode === 'forgot';
  $('fCode').hidden = mode !== 'forgot';
  $('aEmail').readOnly = mode === 'setup';
  $('fPass2').hidden = mode !== 'setup' && mode !== 'forgot';
  $('aPass').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  $('aForgot').hidden = mode !== 'login' && mode !== 'forgot';
  $('aForgot').textContent = mode === 'forgot' ? 'Back to sign in' : 'Forgot password?';
  $('aCode').value = '';
  $('aPass').value = ''; $('aPass2').value = '';
}
$('aForgot').onclick = () => showAuth(authMode === 'forgot' ? 'login' : 'forgot');
$('authForm').addEventListener('submit', async e => {
  e.preventDefault();
  const err = t => { $('aErr').className = 'err'; $('aErr').textContent = t };
  const email = $('aEmail').value.trim(), pass = $('aPass').value, pass2 = $('aPass2').value;
  if (!$('fEmail').hidden && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return err('Enter your email address.');
  if (!$('fPass').hidden && !pass) return err('Enter your password.');
  if (!$('fPass2').hidden) { if (pass.length < 8) return err('Use at least 8 characters.'); if (pass !== pass2) return err("Passwords don't match."); }
  if (authMode === 'setup' && !$('aName').value.trim()) return err('Enter your name.');
  if (authMode === 'forgot' && !$('aCode').value.trim()) return err('Enter the reset code.');
  $('aGo').disabled = true;
  try {
    if (authMode === 'forgot') await api('admin-reset', { method: 'POST', body: { code: $('aCode').value.trim(), password: pass }, noRedirect: true });
    else if (authMode === 'login') await api('login', { method: 'POST', body: { email, password: pass }, noRedirect: true });
    else if (authMode === 'setup') await api('setup', { method: 'POST', body: { password: pass, name: $('aName').value.trim() }, noRedirect: true });
    await enterApp();
  } catch (x) {
    err(x.message || 'That didn\'t work. Try again.');
  } finally { $('aGo').disabled = false }
});
async function enterApp() {
  $('auth').hidden = true; $('app').hidden = false; lastJson = '';
  await refresh(); if (!me) return;
  $('bellBtn').hidden = false; setupPush();
  if (filter === null) {
    let saved = null; try { saved = localStorage.getItem(SK('mt-filter')) } catch (e) { }
    const mine = (people.find(p => p.name.toLowerCase() === (me.name || '').toLowerCase()) || {}).name;
    filter = saved !== null && (saved === 'all' || saved === '' || people.some(p => p.name === saved)) ? saved : (mine || 'all');
    render();
  } $('acctBtn').textContent = me.name || 'Account';
  $('adminSec').hidden = !me.admin;
  $('acctWho').innerHTML = `${esc(me.name)}<small>${esc(me.email)}${me.admin ? ' · admin' : ''}</small>`;
  if (me.admin) api('digest-key').then(d => { $('dKey').textContent = d.key }).catch(() => { });
  startPolling();
}

/* ---------- render ---------- */
const isToday = t => {
  const td = today(), endToday = new Date(td + 'T23:59:59').getTime();
  if (st(t) === 'done') return !!t.doneAt && new Date(t.doneAt).toDateString() === new Date().toDateString();
  if (st(t) === 'progress') return true;
  if (t.deadline && t.deadline <= endToday) return true;
  return !t.due || t.due <= td;
};
function render() {
  const live = x => st(x) !== 'done';
  $('vToday').textContent = tasks.filter(x => live(x) && isToday(x)).length; $('vAll').textContent = tasks.filter(live).length;
  document.querySelectorAll('[data-view]').forEach(b => b.setAttribute('aria-pressed', b.dataset.view === view));
  const doneToday = x => st(x) === 'done' && !!x.doneAt && new Date(x.doneAt).toDateString() === new Date().toDateString();
  $('vDone').textContent = tasks.filter(x => st(x) === 'done').length;
  const vis = view === 'today' ? tasks.filter(isToday) : view === 'all' ? tasks.filter(x => st(x) !== 'done' || doneToday(x)) : tasks.filter(x => st(x) === 'done');
  const todo = vis.filter(t => st(t) === 'open'), prog = vis.filter(t => st(t) === 'progress'), done = vis.filter(t => st(t) === 'done'), active = [...todo, ...prog];
  const td = today();
  $('sOpen').textContent = loaded ? todo.length : '–';
  $('sProg').textContent = loaded ? prog.length : '–';
  $('sUrg').textContent = loaded ? active.filter(t => t.urgent).length : '–';
  $('sToday').textContent = loaded ? done.filter(t => t.doneAt && new Date(t.doneAt).toDateString() === new Date().toDateString()).length : '–';
  const sel = $('tWho'), cur = sel.value;
  sel.innerHTML = '<option value="">Unassigned</option>' + people.map(p => `<option>${esc(p.name)}</option>`).join('');
  sel.value = people.some(p => p.name === cur) ? cur : (filter !== 'all' && filter !== '' ? filter : '');
  fillPick();
  const cnt = n => active.filter(t => (t.assignee || '') === n).length;
  $('flags').innerHTML = `<button class="chip" data-f="all" aria-pressed="${filter === 'all'}">Everyone <small>${active.length}</small></button>` +
    people.map(p => `<button class="chip" data-f="${esc(p.name)}" aria-pressed="${filter === p.name}"><span class="dot" style="background:${esc(p.color)}"></span>${esc(p.name)} <small>${cnt(p.name)}</small></button>`).join('') +
    (active.some(t => !t.assignee) ? `<button class="chip" data-f="" aria-pressed="${filter === ''}">Unassigned <small>${cnt('')}</small></button>` : '') +
    `<button class="chip team" id="teamBtn">Edit team</button>`;
  const f = t => filter === null || filter === 'all' || (t.assignee || '') === filter;
  const srt = (a, b) => (isOver(b) ? 1 : 0) - (isOver(a) ? 1 : 0) || (b.urgent ? 1 : 0) - (a.urgent ? 1 : 0) || (dueAt(a) - dueAt(b) || 0) || (b.createdAt || 0) - (a.createdAt || 0);
  $('dSearch').hidden = view !== 'done';
  const q = view === 'done' ? $('dSearch').value.trim().toLowerCase() : '';
  const match = t => !q || [t.title, t.assignee, t.doneName, t.doneNote, t.createdBy, ...(Array.isArray(t.notes) ? t.notes.map(n => n.text + ' ' + n.name) : [])].join(' ').toLowerCase().includes(q);
  const o = todo.filter(f).sort(srt), p = prog.filter(f).sort(srt), d = done.filter(f).filter(match).sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0));
  const opts = a => '<option value="">Unassigned</option>' + people.map(q => `<option${q.name === a ? ' selected' : ''}>${esc(q.name)}</option>`).join('');
  const whoTag = a => a ? `<span class="who"><span class="dot" style="background:${esc(colorOf(a))}"></span>${esc(a)}</span>` : '<span>Unassigned</span>';
  const notes = t => {
    const l = (Array.isArray(t.notes) ? t.notes : []).map(n => `<li>${esc(n.text)}<small>${esc(n.name)} · ${esc(ago(n.at))}</small></li>`);
    if (st(t) === 'done' && t.doneNote) l.push(`<li class="cn">${esc(t.doneNote)}<small>Completion note · ${esc(t.doneName || '')}</small></li>`);
    return l.length ? `<ul class="notes">${l.join('')}</ul>` : ''
  };
  const timeTxt = t => {
    if (st(t) === 'done') return t.doneAt ? 'done ' + ago(t.doneAt) + (t.doneName ? ' by ' + t.doneName : '') : 'done';
    if (t.deadline && !(t.due && t.due > td)) { const left = t.deadline - Date.now(); return left < 0 ? dur(left) + ' over' : dur(left) + ' left' }
    if (t.due) return t.due === td ? 'due today' : dueLabel(t.due, td).replace('Due ', 'due ');
    if (isOver(t)) return 'from ' + new Date(t.createdAt).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
    return '';
  };
  const canDel = t => me && (me.admin || (t.createdBy || '').toLowerCase() === (me.name || '').toLowerCase());
  const row = t => {
    const s = st(t), dn = s === 'done';
    const meta = dn ? `${whoTag(t.assignee)}<span class="cb">✓ Completed by ${esc(t.doneName || '')}</span>${t.deadline && t.doneAt ? (t.doneAt <= t.deadline ? `<span class="ok">On time (${hl(t.hours)})</span>` : `<span class="late">Late by ${dur(t.doneAt - t.deadline)}</span>`) : ''}<span>${esc(ago(t.doneAt))}</span>`
      : `${whoTag(t.assignee)}${t.urgent ? '<span class="uf">⚑ Urgent</span>' : ''}${t.deadline && t.due && t.due > td ? `<span class="tl">⏱ ${hl(t.hours)} limit</span>` : t.deadline ? (() => { const left = t.deadline - Date.now(); return `<span class="tl ${left < 0 ? 'over' : left < 3600e3 ? 'soon' : ''}">⏱ ${left < 0 ? 'Overdue by ' + dur(left) : dur(left) + ' left'} <small style="font-weight:400">(of ${hl(t.hours)})</small></span>` })() : ''}${REP[t.repeat] ? `<span class="rp">↻ ${REP[t.repeat]}</span>` : ''}${t.due ? (t.deadline ? `<span>Dated ${esc(dueTxt(t.due))}</span>` : `<span class="${t.due < td ? 'late' : ''}">${esc(dueLabel(t.due, td))}</span>`) : ''}<span>${s === 'progress' && t.startedAt ? 'Started by ' + esc(t.startedBy || '') + ' · ' + esc(ago(t.startedAt)) : 'Added by ' + esc(t.createdBy || 'someone') + ' · ' + esc(ago(t.createdAt))}</span>`;
    const del = canDel(t) ? `<button class="x" data-a="del" aria-label="Delete" title="Delete">✕</button>` : '';
    const acts = dn ? `<button class="mv" data-a="reopen">↺ Reopen</button>${del}`
      : `${s === 'open' ? '<button class="mv" data-a="start">Start ▸</button>' : '<button class="mv" data-a="back">◂ To do</button>'}<button class="mv" data-a="note">+ Note</button><button class="mv" data-a="edit">✎ Edit</button><select data-a="who" aria-label="Reassign">${opts(t.assignee)}</select><button class="x" data-a="flag" aria-label="Toggle urgent" title="Toggle urgent">⚑</button>${del}`;
    const ov = !dn && isOver(t);
    const open = expanded === t.id;
    const nn = (Array.isArray(t.notes) ? t.notes.length : 0) + (dn && t.doneNote ? 1 : 0);
    const who = t.assignee ? `<span class="dot" style="background:${esc(colorOf(t.assignee))}"></span>${esc(t.assignee)}` : 'Unassigned';
    const tt = timeTxt(t);
    return `<div class="li${dn ? ' done' : ''}${ov ? ' ovd' : ''}${open ? ' open' : ''}" data-id="${esc(t.id)}" draggable="true">
    <button class="tick" data-a="${dn ? 'reopen' : 'done'}" aria-label="${dn ? 'Reopen' : 'Mark complete'}"></button>
    <button class="lm" data-a="toggle" aria-expanded="${open}"><span class="l1">${ov ? '<span class="odb">OVERDUE</span>' : ''}${!dn && t.urgent ? '<span class="uf">⚑</span>' : ''}${s === 'progress' && ov ? '<span class="ip">In progress</span>' : ''}<span class="tt">${esc(t.title)}</span></span><span class="l2"><span class="who">${who}</span>${tt ? `<span class="${ov ? 'late' : ''}">${esc(tt)}</span>` : ''}${REP[t.repeat] ? '<span>↻</span>' : ''}${nn ? `<span>💬 ${nn}</span>` : ''}</span></button>
    ${open ? `<div class="ld"><div class="meta">${meta}</div>${notes(t)}<div class="acts">${acts}</div></div>` : ''}</div>`
  };
  document.querySelector('.board').classList.toggle('donly', view === 'done');
  $('cOpen').textContent = o.length; $('cProg').textContent = p.length; $('cDone').textContent = d.length;
  const L = '<div class="empty">Loading…</div>';
  $('openList').innerHTML = !loaded ? L : o.length ? o.map(row).join('') : `<div class="empty">${view === 'today' ? 'Nothing due today. Nice.' : 'Nothing to do here. Nice.'}</div>`;
  $('progList').innerHTML = !loaded ? L : p.length ? p.map(row).join('') : '<div class="empty">Tap a task, then Start, to move it here.</div>';
  const lim = view === 'done' ? 50 : 15, dl = showAllDone ? d : d.slice(0, lim);
  $('doneList').innerHTML = !loaded ? L : d.length ? dl.map(row).join('') + (d.length > lim ? `<button class="more" id="moreDone">${showAllDone ? 'Show fewer' : 'Show all ' + d.length}</button>` : '') : `<div class="empty">${view === 'done' ? 'No completed tasks yet.' : 'Tasks completed today land here. They move to All completed tomorrow.'}</div>`;
  const seen = getSeen(), mine = a => me && a.by === me.id, unread = alerts.filter(a => a.at > seen && !mine(a)).length;
  $('bellN').hidden = !unread; $('bellN').textContent = unread;
  const verb = { added: 'added', done: 'completed', reopened: 'reopened', deleted: 'deleted', started: 'started', note: 'added a note to' };
  $('alertList').innerHTML = alerts.length ? alerts.map(a => `<div class="al${a.at > seen && !mine(a) ? ' new' : ''}">${esc(a.name || 'Someone')} ${esc(verb[a.type] || a.type)} “${esc(a.title)}”${a.assignee ? ` <span class="dot" style="display:inline-block;background:${esc(colorOf(a.assignee))}"></span> ${esc(a.assignee)}` : ''}${a.note ? `<small>“${esc(String(a.note).slice(0, 160))}”</small>` : ''}<small>${esc(ago(a.at))}</small></div>`).join('') : '<div class="empty">No alerts yet.</div>';
  $('teamList').innerHTML = people.length ? people.map((q, i) => `<div class="pp" data-i="${i}"><input type="color" value="${esc(q.color)}" aria-label="Flag colour for ${esc(q.name)}"><span>${esc(q.name)}</span><button class="x" data-rm="${i}">Remove</button></div>`).join('') : '<div class="empty">Add the office team so tasks can be flagged to them.</div>';
}

/* ---------- complete / note dialog ---------- */
let mdMode = null, mdTask = null, dragId = null;
function fillPick() { const v = $('mdName').value.trim().toLowerCase(); $('mdPick').innerHTML = people.map(p => `<button type="button" data-pick="${esc(p.name)}" aria-pressed="${p.name.toLowerCase() === v}"><span class="dot" style="background:${esc(p.color)}"></span>${esc(p.name)}</button>`).join('') }
$('mdPick').addEventListener('click', e => { const b = e.target.closest('[data-pick]'); if (!b) return; $('mdName').value = b.dataset.pick; $('mdErr').textContent = ''; fillPick(); $('mdNote').focus() });
function openModal(mode, t) {
  mdMode = mode; mdTask = t; const c = mode === 'done';
  $('mdT').textContent = c ? 'Complete task' : 'Add a note'; $('mdTask').textContent = t.title;
  $('mdNameL').textContent = c ? 'Completed by' : 'Your name'; $('mdNoteL').textContent = c ? 'Completion note (optional)' : 'Note';
  $('mdNote').placeholder = c ? 'Anything worth knowing — what was done, PO number, etc.' : 'Where you got to and why you stopped';
  $('mdGo').textContent = c ? 'Mark complete' : 'Save note';
  const mine = me ? (people.find(p => p.name.toLowerCase() === (me.name || '').toLowerCase()) || {}).name || me.name : '';
  $('mdName').value = mine || ''; fillPick(); $('mdNote').value = ''; $('mdErr').textContent = '';
  $('ov').hidden = false; setTimeout(() => $('mdNote').focus(), 30)
}
const closeModal = () => { $('ov').hidden = true; mdMode = mdTask = null };
$('mdCancel').onclick = closeModal;
$('ov').addEventListener('click', e => { if (e.target === $('ov')) closeModal() });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('ov').hidden) closeModal() });
$('mdName').addEventListener('input', () => { $('mdErr').textContent = ''; fillPick() });
$('mdNote').addEventListener('input', () => $('mdErr').textContent = '');
$('md').addEventListener('submit', e => {
  e.preventDefault(); const name = $('mdName').value.trim(), text = $('mdNote').value.trim(), t = mdTask, mode = mdMode; if (!t) return;
  if (!name) { $('mdErr').textContent = 'Enter who ' + (mode === 'done' ? 'completed it' : 'is adding the note') + '.'; return $('mdName').focus() }
  if (mode === 'note' && !text) { $('mdErr').textContent = 'Write the note first.'; return $('mdNote').focus() }
  closeModal();
  if (mode === 'done') op({ op: 'complete', id: t.id, name, note: text }); else op({ op: 'note', id: t.id, name, text });
});

let edTask = null;
function openEdit(t) {
  edTask = t;
  $('eTitle').value = t.title; $('eDue').value = t.due || ''; $('eRep').value = t.repeat || ''; $('eUrg').checked = !!t.urgent;
  $('eWho').innerHTML = '<option value="">Unassigned</option>' + people.map(p => `<option>${esc(p.name)}</option>`).join(''); $('eWho').value = t.assignee || '';
  const h = String(t.hours || ''); $('eHrs').value = [...$('eHrs').options].some(o => o.value === h) ? h : '';
  $('edErr').textContent = ''; $('edOv').hidden = false; setTimeout(() => $('eTitle').focus(), 30);
}
const closeEdit = () => { $('edOv').hidden = true; edTask = null };
$('edCancel').onclick = closeEdit;
$('edOv').addEventListener('click', e => { if (e.target === $('edOv')) closeEdit() });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('edOv').hidden) closeEdit() });
$('ed').addEventListener('submit', e => {
  e.preventDefault(); if (!edTask) return;
  const title = $('eTitle').value.trim(); if (!title) { $('edErr').textContent = 'The task needs a title.'; return $('eTitle').focus() }
  const body = { op: 'edit', id: edTask.id, title, assignee: $('eWho').value, due: $('eDue').value || '', hours: Number($('eHrs').value) || 0, repeat: $('eRep').value, urgent: $('eUrg').checked };
  closeEdit(); op(body);
});
$('dSearch').addEventListener('input', () => render());
function moveTo(t, col) {
  const s = st(t); if (s === col) return;
  if (col === 'done') return openModal('done', t);
  op({ op: 'move', id: t.id, to: col });
}

/* ---------- board events ---------- */
$('tUrg').onclick = () => { urgent = !urgent; $('tUrg').setAttribute('aria-pressed', urgent) };
$('addForm').addEventListener('submit', e => {
  e.preventDefault(); const title = $('tTitle').value.trim(); if (!title) return $('tTitle').focus();
  const body = { op: 'add', title, assignee: $('tWho').value, due: $('tDue').value || '', urgent, repeat: $('tRep').value, hours: Number($('tHrs').value) || 0 };
  $('tTitle').value = ''; $('tDue').value = ''; $('tRep').value = ''; $('tHrs').value = ''; urgent = false; $('tUrg').setAttribute('aria-pressed', 'false');
  op(body).then(() => { if (view === 'today' && body.due && body.due > today()) note('Added — it\'s due ' + dueTxt(body.due) + ', so it\'s under All tasks until then.') });
});
const savePeople = list => op({ op: 'people', people: list });
document.addEventListener('click', e => {
  const fb = e.target.closest('[data-f]'); if (fb) { filter = fb.dataset.f; try { localStorage.setItem(SK('mt-filter'), filter) } catch (x) { } render(); return }
  const vb = e.target.closest('[data-view]'); if (vb) { view = vb.dataset.view; try { localStorage.setItem('mt-view', view) } catch (x) { } render(); return }
  if (e.target.closest('#teamBtn')) { $('teamDrawer').classList.add('on'); return }
  if (e.target.closest('#acctBtn')) { $('acctDrawer').classList.add('on'); if (me && me.admin) loadUsers(); return }
  if (e.target.closest('#chatBtn')) { $('chatDrawer').classList.add('on'); setChatSeen(); renderChat(true); setTimeout(() => $('chatText').focus(), 250); return }
  const cd = e.target.closest('[data-cdel]'); if (cd) { if (!cd.classList.contains('sure')) { cd.classList.add('sure'); cd.textContent = 'Delete?'; setTimeout(() => { cd.classList.remove('sure'); cd.textContent = '✕' }, 3000); return } api('chat-delete', { method: 'POST', body: { id: cd.dataset.cdel } }).then(apply).catch(x => note(x.message)); return }
  if (e.target.closest('#bellBtn')) { $('alertDrawer').classList.add('on'); render(); setTimeout(() => { setSeen(Date.now()) }, 50); return }
  if (e.target.closest('[data-close]')) { e.target.closest('.drawer').classList.remove('on'); render(); return }
  if (e.target.closest('#moreDone')) { showAllDone = !showAllDone; render(); return }
  const rm = e.target.closest('[data-rm]'); if (rm) { const l = people.slice(); l.splice(+rm.dataset.rm, 1); savePeople(l); return }
  const b = e.target.closest('[data-a]'); if (!b || b.tagName === 'SELECT' || !b.closest('[data-id]')) return;
  const id = b.closest('[data-id]').dataset.id, t = tasks.find(x => x.id === id); if (!t) return; const a = b.dataset.a;
  if (a === 'toggle') { expanded = expanded === id ? null : id; render(); return }
  if (a === 'done') openModal('done', t);
  if (a === 'note') openModal('note', t);
  if (a === 'edit') openEdit(t);
  if (a === 'start') moveTo(t, 'progress');
  if (a === 'back' || a === 'reopen') moveTo(t, 'open');
  if (a === 'flag') op({ op: 'update', id, urgent: !t.urgent });
  if (a === 'del') {
    if (!b.classList.contains('sure')) { b.classList.add('sure'); b.textContent = 'Delete?'; setTimeout(() => { b.classList.remove('sure'); b.textContent = '✕' }, 3000); return }
    op({ op: 'delete', id })
  }
});
document.addEventListener('change', e => {
  const s = e.target.closest('select[data-a=who]'); if (s) { op({ op: 'update', id: s.closest('[data-id]').dataset.id, assignee: s.value }); return }
  const c = e.target.closest('.pp input[type=color]'); if (c) { const l = people.map(p => ({ ...p })); l[+c.closest('.pp').dataset.i].color = c.value; savePeople(l) }
});
$('addPerson').addEventListener('submit', e => {
  e.preventDefault(); const n = $('pName').value.trim(); if (!n || people.some(p => p.name.toLowerCase() === n.toLowerCase())) return;
  $('pName').value = ''; savePeople([...people.map(p => ({ ...p })), { name: n, color: PAL[people.length % PAL.length] }])
});
document.addEventListener('dragstart', e => { const r = e.target.closest && e.target.closest('[data-id][draggable]'); if (!r) return; dragId = r.dataset.id; r.classList.add('dragging'); try { e.dataTransfer.setData('text/plain', dragId); e.dataTransfer.effectAllowed = 'move' } catch (_) { } });
document.addEventListener('dragend', () => { dragId = null; document.querySelectorAll('.dragging,.over').forEach(x => x.classList.remove('dragging', 'over')) });
document.addEventListener('dragover', e => { const c = e.target.closest && e.target.closest('.col[data-col]'); if (!c || !dragId) return; e.preventDefault(); document.querySelectorAll('.col.over').forEach(x => x !== c && x.classList.remove('over')); c.classList.add('over') });
document.addEventListener('drop', e => { const c = e.target.closest && e.target.closest('.col[data-col]'); if (!c || !dragId) return; e.preventDefault(); c.classList.remove('over'); const t = tasks.find(x => x.id === dragId); dragId = null; if (t) moveTo(t, c.dataset.col) });

/* ---------- account + staff logins ---------- */
const msg = (id, t, good) => { $(id).textContent = t || ''; $(id).className = 'msg ' + (good ? 'good' : 'bad') };
$('pwForm').addEventListener('submit', async e => {
  e.preventDefault(); const p = $('pwNew').value; if (p.length < 8) return msg('pwMsg', 'Use at least 8 characters.');
  try { await api('password', { method: 'POST', body: { password: p } }); $('pwNew').value = ''; msg('pwMsg', 'Password updated.', true) } catch (x) { msg('pwMsg', x.message) }
});
$('signOut').onclick = async () => { try { await api('logout', { method: 'POST', noRedirect: true }) } catch (e) { } $('acctDrawer').classList.remove('on'); showAuth('login') };
$('dCopy').onclick = async () => { try { await navigator.clipboard.writeText($('dKey').textContent); $('dCopy').textContent = 'Copied' } catch (e) { } };
async function loadUsers() {
  try {
    const d = await api('users');
    $('userList').innerHTML = d.users.length ? d.users.map(u => `<div class="us" data-uid="${esc(u.id)}"><div><b>${esc(u.name)}${u.admin ? ' · admin' : ''}</b><small>${esc(u.email)}</small></div>${u.admin ? '' : `<button class="mv" data-ureset>Reset password</button><button class="x" data-udel>Remove</button>`}</div>`).join('') : '<div class="empty">No logins yet.</div>';
  } catch (x) { $('userList').innerHTML = `<div class="empty">${esc(x.message)}</div>` }
}
const genPw = () => { const w = ['Green', 'Drain', 'Valve', 'Pipe', 'Moo', 'Flow', 'Kent', 'Medway']; const a = new Uint32Array(3); crypto.getRandomValues(a); return w[a[0] % 8] + w[a[1] % 8] + (1000 + a[2] % 9000) };
$('uGen').onclick = () => { $('uPass').value = genPw() };
$('addUser').addEventListener('submit', async e => {
  e.preventDefault(); const name = $('uName').value.trim(), email = $('uEmail').value.trim(), password = $('uPass').value.trim();
  try {
    await api('users', { method: 'POST', body: { name, email, password } });
    msg('uMsg', `Login created for ${name}. Email: ${email}   Password: ${password}`, true);
    $('uName').value = ''; $('uEmail').value = ''; $('uPass').value = ''; loadUsers(); refresh();
  } catch (x) { msg('uMsg', x.message) }
});
$('userList').addEventListener('click', async e => {
  const row = e.target.closest('[data-uid]'); if (!row) return; const id = row.dataset.uid, nm = row.querySelector('b').textContent;
  const b = e.target.closest('button'); if (!b) return;
  if (b.hasAttribute('data-udel')) {
    if (!b.classList.contains('sure')) { b.classList.add('sure'); b.textContent = 'Sure?'; setTimeout(() => { b.classList.remove('sure'); b.textContent = 'Remove' }, 3000); return }
    try { await api('users/' + id, { method: 'DELETE' }); loadUsers() } catch (x) { msg('uMsg', x.message) }
  }
  if (b.hasAttribute('data-ureset')) {
    const p = genPw();
    try { await api('users/' + id + '/password', { method: 'POST', body: { password: p } }); msg('uMsg', `New temporary password for ${nm}: ${p}`, true) } catch (x) { msg('uMsg', x.message) }
  }
});

/* ---------- pop-ups ---------- */
function toast(a) {
  const el = document.createElement('div'); el.className = 'toast ' + (a.type === 'done' ? 'dn' : 'ad'); if (a.type === 'chat') el.onclick = () => { el.remove(); $('chatBtn').click() };
  const head = a.type === 'chat' ? `💬 ${a.name || 'Someone'}` : a.type === 'done' ? `✓ ${a.name || 'Someone'} completed a task` : `${a.name || 'Someone'} added a task${a.assignee ? ' for ' + a.assignee : ''}`;
  el.innerHTML = `<small>${esc(head)}</small><b>${esc(a.title)}</b>${a.note ? `<small>${esc(String(a.note).slice(0, 120))}</small>` : ''}`;
  if (!el.onclick) el.onclick = () => el.remove(); $('toasts').appendChild(el); setTimeout(() => el.remove(), 12000);
}
const getChatSeen = () => { try { return +localStorage.getItem(SK('mt-chat-seen')) || 0 } catch (e) { return 0 } };
const setChatSeen = () => { const mx = chat.reduce((m, c) => Math.max(m, c.at), Date.now()); try { localStorage.setItem(SK('mt-chat-seen'), String(mx)) } catch (e) { } renderChatBadge() };
function renderChatBadge() { const seen = getChatSeen(), n = chat.filter(c => c.at > seen && (!me || c.by !== me.id)).length; $('chatN').hidden = !n; $('chatN').textContent = n }
function renderChat(scroll) {
  const box = $('chatList'), atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  let last = '';
  box.innerHTML = chat.length ? chat.map(c => {
    const d = new Date(c.at), day = d.toDateString(), mine = me && c.by === me.id;
    const head = day !== last ? `<div class="day">${day === new Date().toDateString() ? 'Today' : d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })}</div>` : ''; last = day;
    const atMe = !mine && me && (c.mentions || []).some(n => n.toLowerCase() === (me.name || '').toLowerCase());
    return head + `<div class="msg${mine ? ' me' : ''}${atMe ? ' atme' : ''}"><small><b>${esc(mine ? 'You' : c.name)}</b>${esc(d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }))}${mine || (me && me.admin) ? `<button class="del" data-cdel="${esc(c.id)}" aria-label="Delete message">✕</button>` : ''}</small>${atHtml(c)}</div>`
  }).join('') : '<div class="empty">No messages yet. Say hello.</div>';
  if (scroll || atBottom) box.scrollTop = box.scrollHeight;
}
const reEsc = x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function atHtml(c) {
  let h = esc(c.text); const ns = (c.mentions || []).slice().sort((a, b) => b.length - a.length);
  for (const n of ns) h = h.replace(new RegExp('@' + reEsc(esc(n)) + '(?![A-Za-z0-9])', 'gi'), m => `<span class="at">${m}</span>`);
  return h;
}
const atNames = () => { const seen = new Set(), out = []; for (const p of people) { const k = p.name.toLowerCase(); if (!seen.has(k) && (!me || k !== (me.name || '').toLowerCase())) { seen.add(k); out.push(p) } } return out };
let atSel = 0, atMatch = null;
function atUpdate() {
  const t = $('chatText'), pos = t.selectionStart, before = t.value.slice(0, pos), i = before.lastIndexOf('@');
  atMatch = null;
  if (i >= 0 && (i === 0 || /\s/.test(before[i - 1])) && !/\n/.test(before.slice(i))) {
    const q = before.slice(i + 1).toLowerCase();
    if (q.length <= 25) { const list = atNames().filter(p => p.name.toLowerCase().startsWith(q) || p.name.toLowerCase().split(' ').some(w => w.startsWith(q))); if (list.length) atMatch = { start: i, end: pos, list } }
  }
  const box = $('atList');
  if (!atMatch) { box.hidden = true; return }
  atSel = Math.min(atSel, atMatch.list.length - 1);
  box.innerHTML = atMatch.list.map((p, k) => `<button type="button" data-at="${k}" class="${k === atSel ? 'on' : ''}" role="option"><i style="background:${esc(p.color || '#888')}"></i>${esc(p.name)}</button>`).join('');
  box.hidden = false;
}
function atPick(k) {
  if (!atMatch) return; const p = atMatch.list[k]; if (!p) return;
  const t = $('chatText'), v = t.value, ins = '@' + p.name + ' ';
  t.value = v.slice(0, atMatch.start) + ins + v.slice(atMatch.end);
  const c = atMatch.start + ins.length; t.focus(); t.setSelectionRange(c, c);
  atMatch = null; $('atList').hidden = true; atSel = 0;
}
$('atList').addEventListener('mousedown', e => { const b = e.target.closest('[data-at]'); if (b) { e.preventDefault(); atPick(+b.dataset.at) } });
$('chatText').addEventListener('keyup', e => { if (!['ArrowUp', 'ArrowDown', 'Enter', 'Tab', 'Escape'].includes(e.key)) atUpdate() });
$('chatText').addEventListener('click', atUpdate);
$('chatText').addEventListener('blur', () => setTimeout(() => { $('atList').hidden = true }, 150));
function chatNew() {
  const mx = chat.reduce((m, c) => Math.max(m, c.at), 0);
  const open = $('chatDrawer').classList.contains('on');
  if (chatSince !== null && !open) chat.filter(c => c.at > chatSince && (!me || c.by !== me.id)).slice(-3).forEach(c => toast({ type: 'chat', name: (me && (c.mentions || []).some(n => n.toLowerCase() === (me.name || '').toLowerCase())) ? c.name + ' mentioned you' : c.name, title: c.text }));
  chatSince = Math.max(chatSince || 0, mx);
  if (open) setChatSeen(); else renderChatBadge();
  renderChat(false);
}
$('chatForm').addEventListener('submit', async e => {
  e.preventDefault(); const text = $('chatText').value.trim(); if (!text) return;
  $('chatText').value = ''; $('chatText').style.height = '';
  try { apply(await api('chat', { method: 'POST', body: { text } })); setChatSeen(); renderChat(true) } catch (x) { $('chatText').value = text; note(x.message) }
});
$('chatText').addEventListener('keydown', e => {
  if (atMatch && !$('atList').hidden) {
    if (e.key === 'ArrowDown') { e.preventDefault(); atSel = (atSel + 1) % atMatch.list.length; atUpdate(); return }
    if (e.key === 'ArrowUp') { e.preventDefault(); atSel = (atSel - 1 + atMatch.list.length) % atMatch.list.length; atUpdate(); return }
    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); atPick(atSel); return }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); $('atList').hidden = true; atMatch = null; return }
  }
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('chatForm').requestSubmit() }
});
$('chatText').addEventListener('input', () => { const t = $('chatText'); t.style.height = ''; t.style.height = Math.min(t.scrollHeight, 140) + 'px' });
function toastNew() {
  const mx = alerts.reduce((m, a) => Math.max(m, a.at || 0), 0);
  if (toastSince === null) { toastSince = mx; return }
  alerts.filter(a => a.at > toastSince && (!me || a.by !== me.id) && (a.type === 'added' || a.type === 'done')).slice(0, 3).reverse().forEach(toast);
  toastSince = Math.max(toastSince, mx);
}
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
const isMobile = (navigator.userAgentData && navigator.userAgentData.mobile) || /Android|iPhone|iPad|iPod|Mobi/i.test(navigator.userAgent) || isIOS;
const pushOK = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
async function setupPush() {
  const bar = $('pushBar');
  if (isMobile) {
    bar.hidden = true; $('pushTest').hidden = true; $('nStatus').textContent = 'Pop-up notifications are sent to PCs only.';
    try { const reg = await navigator.serviceWorker?.ready; const sub = await reg?.pushManager?.getSubscription(); if (sub) { api('push-unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }).catch(() => { }); await sub.unsubscribe() } } catch (e) { }
    return
  }
  if (!pushOK()) {
    if (isIOS && !standalone) { $('pushTxt').textContent = 'On iPhone: tap Share → Add to Home Screen, then open Office Tasks from your home screen to turn on pop-up notifications.'; $('pushOn').hidden = true; bar.hidden = false }
    $('nStatus').textContent = 'This browser can\'t show pop-up notifications.'; return
  }
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (Notification.permission === 'granted' && sub) { bar.hidden = true; $('nStatus').textContent = 'On for this device.'; api('push-subscribe', { method: 'POST', body: sub.toJSON() }).catch(() => { }); return }
  if (Notification.permission === 'denied') { $('pushTxt').textContent = 'Notifications are blocked for this site. Allow them in your browser\'s site settings to get pop-ups.'; $('pushOn').hidden = true; bar.hidden = false; $('nStatus').textContent = 'Blocked in browser settings.'; return }
  $('pushOn').hidden = false; bar.hidden = false; $('nStatus').textContent = 'Off for this device.';
}
async function turnOnPush() {
  try {
    const perm = await Notification.requestPermission(); if (perm !== 'granted') return setupPush();
    const reg = await navigator.serviceWorker.ready;
    const { key } = await api('push-key');
    const raw = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((key.length + 3) % 4)), c => c.charCodeAt(0));
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw });
    await api('push-subscribe', { method: 'POST', body: sub.toJSON() });
    await api('push-test', { method: 'POST' });
  } catch (e) { note('Couldn\'t turn on notifications on this device: ' + (e.message || e)) }
  setupPush();
}
$('pushOn').onclick = turnOnPush;
$('pushTest').onclick = async () => {
  if (!pushOK() || Notification.permission !== 'granted') return turnOnPush();
  try { const d = await api('push-test', { method: 'POST' }); $('nStatus').textContent = d.devices ? 'Test sent — it should pop up in a few seconds.' : 'Not set up on this device yet.' } catch (e) { $('nStatus').textContent = e.message }
};
if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', e => { if (!me) return; if (e.data && e.data.side && e.data.side !== side) switchSide(e.data.side); else refresh() });

/* ---------- start ---------- */
(async () => {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => { });
  try { const d = await api('state', { noRedirect: true }); apply(d); return enterApp() } catch (e) { }
  try {
    const s = await (await fetch('/api/setup-status')).json();
    if (s.needsSetup) { $('aEmail').value = s.adminEmail || ''; return showAuth('setup') }
  } catch (e) { }
  showAuth('login');
})();
