/*
 * WWSC QM app, version 0.3: tags, check-in (the packing list), lorry scanning, trips, reports and settings in one app
 *
 * Lorry loading and unloading. The phone answers every scan at once, using the
 * same rules as the server (rules.js), saves it in a queue on the phone, and sends
 * the queue to the Google Sheet whenever there is signal. The server checks every
 * scan again and has the final say.
 */
'use strict';

const CFG = window.WWSC_CONFIG || {};
const API = String(CFG.apiUrl || '').trim();
const DEMO = !/^https:\/\/script\.google\.com\/macros\/s\/[^/]+\/exec$/.test(API);

const $ = id => document.getElementById(id);
const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LSP = DEMO ? 'wwsc.demo.' : 'wwsc.';
const LS = {
  get(k, d) { try { const v = localStorage.getItem(LSP + k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
  set(k, v) {
    try { localStorage.setItem(LSP + k, JSON.stringify(v)); return true; }
    catch (e) {
      if (!LS.warned) { LS.warned = true; setTimeout(() => toast('This phone\'s storage for the app is full. Scans still work, but sync often.'), 0); }
      return false;
    }
  },
  del(k) { try { localStorage.removeItem(LSP + k); } catch (e) { } }
};
// The demo starts afresh on every load, so nothing from an earlier demo carries over.
if (DEMO) { try { Object.keys(localStorage).filter(k => k.indexOf(LSP) === 0).forEach(k => localStorage.removeItem(k)); } catch (e) { } }
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const hhmm = ms => ms ? new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
const dayTime = ms => ms ? new Date(ms).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';

/* ---------- State ---------- */

const S = {
  auth: LS.get('auth', null),        // { token, name, role, expires }
  boot: LS.get('boot', null),        // last bootstrap from the server
  queue: LS.get('queue', []),        // scans not yet confirmed by the server
  recent: LS.get('recent', []),      // this phone's last scans, newest first
  problems: LS.get('problems', []),
  sel: LS.get('sel', { trip: '', stop: '', action: '' }),
  tags: {}, trips: {}, locs: {}, states: {},
  lines: {}, lineByTag: {},          // this camp's packing list, and which line each tag is on
  counterAt: LS.get('counterAt', ''), ck: { dept: '', lineId: '', mode: 'list', tab: 'wait', back: 'list' },
  view: '', online: true, sending: false, lastRefresh: 0
};
function save() {
  LS.set('queue', S.queue); LS.set('recent', S.recent.slice(0, 40)); LS.set('problems', S.problems.slice(0, 100));
  LS.set('sel', S.sel);
}
/** The copy of the Sheet is large, so it is saved only when it changes from the server, not on every scan. */
function saveBoot() { LS.set('boot', S.boot); }

/** Rebuilds the lookups from the last bootstrap plus the scans still waiting to be sent. */
function derive() {
  const b = S.boot || { tags: [], trips: [], locations: [], states: {} };
  S.tags = {};
  b.tags.forEach(t => { S.tags[t[0]] = { status: t[1], size: t[2], dept: t[3], zone: t[4], item: t[5] }; });
  S.trips = {}; b.trips.forEach(t => { S.trips[t.id] = t; });
  S.locs = {}; b.locations.forEach(l => { S.locs[l.id] = l; });
  S.states = JSON.parse(JSON.stringify(b.states || {}));
  S.tagBoxes = b.tagBoxes || {};
  S.lines = {}; S.lineByTag = {};
  (b.lines || []).forEach(l => { S.lines[l.id] = l; if (l.tag && l.status === 'Checked in') S.lineByTag[l.tag] = l; });
  S.queue.forEach(q => applyScan(S.states, { code: q.code, trip: q.trip, stop: q.stop, action: q.action, result: q.local.result, by: S.auth ? S.auth.name : '', at: q.at }));
}

/* ---------- Server ---------- */

async function post(action, ...args) {
  if (DEMO) return Demo.handle(S.auth && S.auth.token, action, args);
  let res;
  try {
    res = await fetch(API, {
      method: 'POST', redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },   // plain text avoids the browser's pre-check, which Apps Script cannot answer
      body: JSON.stringify({ action: action, token: S.auth && S.auth.token, args: args })
    });
  } catch (e) {
    throw Object.assign(new Error('No signal. Scans are kept on this phone and sent later.'), { code: 'NETWORK' });
  }
  if (!res.ok) throw Object.assign(new Error('The server did not answer (' + res.status + '). Try again shortly.'), { code: 'NETWORK' });
  let j;
  try { j = await res.json(); } catch (e) { throw Object.assign(new Error('The server sent something unexpected. Check the app link in config.js.'), { code: 'SERVER' }); }
  if (!j.ok) {
    const err = Object.assign(new Error(j.message), { code: j.code });
    if (j.code === 'SIGN_IN') signOut(j.message);
    throw err;
  }
  return j.data;
}

async function refresh(force) {
  if (!S.auth || S.auth.role === 'Department') return;
  if (!force && Date.now() - S.lastRefresh < 20000) return;
  const who = S.auth;
  try {
    const b = await post('bootstrap');
    // Signed out, or signed in as someone else, while this was loading: drop the late reply.
    if (!S.auth || S.auth !== who) return;
    S.boot = b; S.lastRefresh = Date.now(); S.online = true;
    if (b.user) { S.auth.role = b.user.role; LS.set('auth', S.auth); }
    derive(); save(); saveBoot(); renderAll();
  } catch (e) {
    if (!S.auth || S.auth !== who) return;
    if (e.code === 'NETWORK') { S.online = false; renderSync(); } else if (e.code !== 'SIGN_IN') toast(e.message);
  }
}

const NO_RETRY = ['NOT_ALLOWED', 'BAD_ACTION', 'BAD_INPUT', 'CLOSED'];
/** Sends waiting scans in batches. Safe to repeat: the server records each scan ID once. */
async function flush(force) {
  if (S.sending || !S.queue.length || !S.auth || S.auth.role === 'Department') return;
  // After a server error, wait out the delay unless someone presses Sync.
  if (!force && Date.now() + 50 < (S.nextTry || 0)) return;
  // Scans are sent only by the person who made them, so the Sheet records the right name.
  const batch = S.queue.filter(q => !q.by || q.by === S.auth.name).slice(0, 50);
  if (!batch.length) return;
  S.sending = true; renderSync();
  try {
    const r = await post('submitScans', batch.map(q => ({ id: q.id, trip: q.trip, stop: q.stop, action: q.action, code: q.code, manual: q.manual, override: q.override, at: q.at })));
    S.online = true;
    const b = S.boot;
    r.results.forEach(res => {
      const q = batch.find(x => x.id === res.id);
      if (!q) return;
      const rec = S.recent.find(x => x.id === res.id);
      if (rec) Object.assign(rec, { sent: true, result: res.result, reason: res.code, message: res.message });
      if (b) applyScan(b.states, { code: q.code, trip: q.trip, stop: q.stop, action: q.action, result: res.result, by: q.by || (S.auth ? S.auth.name : ''), at: q.at });
      if (q.local.result !== res.result || q.local.code !== res.code) {
        S.problems.unshift({ id: q.id, code: q.code, action: q.action, stop: q.stop, trip: q.trip, at: q.at, phone: q.local.result, server: res.result, message: res.message || 'Accepted by the server.' });
        toast(q.code + ': the server says ' + res.result + '. ' + (res.message || ''));
      }
    });
    const done = new Set(r.results.map(x => x.id));
    S.queue = S.queue.filter(q => !done.has(q.id));
    S.retryDelay = 0; S.nextTry = 0;
    derive(); save(); renderAll();
    refresh();   // refresh() saves the copy of the Sheet
  } catch (e) {
    if (e.code === 'NETWORK') S.online = false;
    else if (e.code === 'SIGN_IN') { /* signed out: the scans wait for this person to sign in again */ }
    else if (NO_RETRY.indexOf(e.code) >= 0) {
      // The server will never accept these as they are: keep them as problems instead of retrying forever.
      const ids = new Set(batch.map(q => q.id));
      batch.forEach(q => S.problems.unshift({ id: q.id, code: q.code, action: q.action, stop: q.stop, trip: q.trip, at: q.at, phone: q.local.result, server: 'Not sent', message: e.message }));
      S.queue = S.queue.filter(q => !ids.has(q.id));
      derive(); save(); renderAll();
      toast(batch.length + ' scan' + (batch.length > 1 ? 's' : '') + ' could not be sent: ' + e.message + ' See Problems.');
    } else {
      S.retryDelay = Math.min(60000, (S.retryDelay || 1200) * 2);   // wait longer each time something goes wrong
      S.nextTry = Date.now() + S.retryDelay;
      toast(e.message);
    }
  } finally {
    S.sending = false; renderSync();
    if (S.queue.some(q => !q.by || q.by === (S.auth && S.auth.name)) && S.online) setTimeout(flush, S.retryDelay || 1200);
  }
}
let flushTimer = 0;
function flushSoon() { clearTimeout(flushTimer); flushTimer = setTimeout(flush, 400); }

/* ---------- Sign in ---------- */

async function signIn() {
  const b = $('lBtn'); b.disabled = true; b.textContent = 'Signing in…'; msg('lMsg', '');
  try {
    const r = await post('login', $('lName').value, $('lPin').value);
    S.auth = r; LS.set('auth', r); $('lPin').value = '';
    await refresh(true);
    go('home');
  } catch (e) { msg('lMsg', e.message); }
  finally { b.disabled = false; b.textContent = 'Sign in'; }
}
async function signOut(note) {
  if (S.queue.length && !note && !await ask(S.queue.length + ' scans have not been sent yet. They stay on this phone and are sent after the next sign-in. Sign out?')) return;
  S.auth = null; LS.del('auth');
  Cam.stop();
  go('login');
  if (note) msg('lMsg', note);
}

/* ---------- Views ---------- */

function go(v) {
  if (v !== 'login' && !S.auth) v = 'login';
  if (S.auth && S.auth.role === 'Department') v = 'dept';
  if (v === 'scan') { v = ready() && S.sel.action !== 'Look' ? 'scanning' : 'setup'; if (v === 'setup') S.scanJob = ''; }
  if (v === 'tags' && !canQM()) v = 'me';
  if (v === 'settings' && !(S.auth && S.auth.role === 'Admin')) v = 'me';
  if (v === 'assets' && !canQM()) v = 'me';
  if (v === 'lend' && !canQM()) v = 'home';
  if (v === 'check' && !canQM()) v = 'home';
  S.view = v;
  const map = { home: 'vHome', login: 'vLogin', setup: 'vSetup', scanning: 'vScan', trips: 'vTrips', report: 'vReport', problems: 'vProblems', me: 'vMe', dept: 'vDept', check: 'vCheck', tags: 'vTags', settings: 'vSettings', assets: 'vAssets', lend: 'vLend' };
  Object.keys(map).forEach(k => $(map[k]).classList.toggle('hidden', k !== v));
  const tab = v === 'setup' || v === 'scanning' ? 'scan' : ['home', 'check', 'trips'].indexOf(v) >= 0 ? v : 'me';
  document.querySelectorAll('nav.tabs button').forEach(b => b.classList.toggle('on', b.dataset.v === tab));
  if (v === 'scanning') startScanning(); else Cam.stop();
  if (v === 'check') S.ck.mode = S.ck.mode || 'list';
  renderAll();
  window.scrollTo(0, 0);
}
/** Admin (HoD) and Quartermaster run the QM work. Scanners only scan lorries and look things up. */
function canQM() { return S.auth && (S.auth.role === 'Admin' || S.auth.role === 'Quartermaster'); }
function canScan() { return S.auth && (canQM() || S.auth.role === 'Scanner'); }
function canPlan() { return S.auth && (S.auth.role === 'Admin' || S.auth.role === 'Logistics'); }
function ready() {
  if (S.sel.action === 'Look') return canScan() && !!S.sel.started;
  const t = S.trips[S.sel.trip];
  return canScan() && t && t.status === 'Open' && t.route.indexOf(S.sel.stop) >= 0 && (S.sel.action === 'Load' || S.sel.action === 'Unload') && S.sel.started;
}

function renderAll() {
  if (S.boot && S.boot.sites) applySiteColours(S.boot.sites);
  const signed = !!S.auth;
  const dept = signed && S.auth.role === 'Department';
  $('tabs').classList.toggle('hidden', !signed || dept);
  $('tabCheck').classList.toggle('hidden', !(canQM() && packingOn()));
  const admin = signed && S.auth.role === 'Admin';
  $('mTags').classList.toggle('hidden', !canQM());
  $('mAssets').classList.toggle('hidden', !canQM());
  $('mLend').classList.toggle('hidden', !canQM());
  $('mSettings').classList.toggle('hidden', !admin);
  $('mProb').innerHTML = 'Problems' + (S.problems.length ? ` <span class="badge">${S.problems.length}</span>` : '') + ' <span>›</span>';
  if (S.pub) $('deptEntry').classList.toggle('hidden', !S.pub.packingList);
  $('meBtn').classList.toggle('hidden', !signed);
  if (signed) $('meBtn').textContent = S.auth.name;
  $('tabScan').classList.toggle('hidden', signed && !canScan());
  $('newTripBtn').classList.toggle('hidden', !canPlan());
  const pc = S.problems.length;
  document.querySelector('header').classList.toggle('hidden', S.view === 'home');
  renderSync();
  if (dept) { $('sync').classList.add('hidden'); $('meBtn').classList.add('hidden'); }
  if (S.view === 'home') renderHome();
  if (S.view === 'setup') renderSetup();
  if (S.view === 'scanning') renderScan();
  if (S.view === 'trips') renderTrips();
  if (S.view === 'report') renderReportPicker();
  if (S.view === 'problems') renderProblems();
  if (S.view === 'me') renderMe();
  if (S.view === 'dept') renderDept();
  if (S.view === 'check') renderCheck();
  if (S.view === 'tags') renderTags();
  if (S.view === 'settings') renderSettings();
  if (S.view === 'assets') renderAssets();
}
function renderSync() {
  const el = $('sync');
  el.classList.toggle('hidden', !S.auth);
  const n = S.queue.length;
  el.className = 'sync' + (!S.auth ? ' hidden' : '') + (n ? ' wait' : '') + (!S.online ? ' off' : '');
  el.textContent = !S.online ? (n ? n + ' waiting · no signal' : 'No signal') : n ? (S.sending ? 'Sending ' : '') + n + ' waiting' : 'All sent';
  if ($('cWait')) $('cWait').textContent = n;
}
function msg(el, text, ok) { $(el).innerHTML = text ? `<div class="msg ${ok ? 'ok' : 'err'}">${esc(text)}</div>` : ''; }
let toastTimer = 0;
function toast(t) { const el = $('toast'); el.textContent = t; el.classList.remove('hidden'); clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.add('hidden'), 4500); }
const locName = id => (S.locs[id] && S.locs[id].name) || id;
const routeText = t => t.route.map(locName).join(' › ');

/* ---------- Set up a session ---------- */

function defaultAction(trip, stop) {
  const kind = S.locs[stop] && S.locs[stop].kind;
  if (trip.direction === 'Home') return kind === 'Storeroom' ? 'Unload' : 'Load';
  return kind === 'Camp site' ? 'Unload' : 'Load';
}
/** The Scan tab starts by asking what the scan is for. */
const SCAN_JOBS = [
  ['look', 'Look up an item', 'What a tag or sticker is, and where it goes. Nothing is recorded.', 'search', '#5d6b75', () => canScan()],
  ['load', 'Load / unload a lorry', 'Pick the lorry and where you are, then scan each tag.', 'truck', '#e07a1f', () => canScan()],
  ['drop', 'Bag drop check-in', 'Tag and check in a department\'s box at the counter.', 'check', '#0f6e8c', () => canQM() && packingOn()],
  ['lend', 'Lend out', 'Scan asset stickers to lend them to a person or camp.', 'lend', '#1f7a6b', () => canQM()],
  ['ret', 'Return', 'Scan asset stickers coming back.', 'ret', '#7a4fa0', () => canQM()]
];
function renderJobs() {
  const jobs = SCAN_JOBS.filter(j => j[5]());
  $('jobList').innerHTML = jobs.map(j => `<button data-job="${j[0]}"><span class="ji" style="background:${j[4]}">${ICON[j[3]]}</span><span><b>${esc(j[1])}</b><span class="sub">${esc(j[2])}</span></span></button>`).join('');
  $('jobList').querySelectorAll('[data-job]').forEach(b => b.onclick = () => startJob(b.dataset.job));
}
function startJob(j) {
  unlockAudio();
  if (j === 'look') { S.sel = { trip: S.sel.trip, stop: '', action: 'Look', started: true }; save(); go('scanning'); return; }
  if (j === 'load') { S.scanJob = 'load'; if (S.sel.action === 'Look') S.sel = { trip: S.sel.trip, stop: '', action: '' }; save(); renderSetup(); window.scrollTo(0, 0); return; }
  if (j === 'drop') { openView('check'); return; }
  if (j === 'lend') { openLend('out'); $('lnCam').onclick(); return; }
  if (j === 'ret') { openLend('ret'); $('lnRCam').onclick(); }
}
$('jobBack').onclick = () => { S.scanJob = ''; renderSetup(); window.scrollTo(0, 0); };

function renderSetup() {
  const loadJob = S.scanJob === 'load';
  $('scanJobs').classList.toggle('hidden', loadJob); $('loadSetup').classList.toggle('hidden', !loadJob);
  if (!loadJob) { renderJobs(); return; }
  const open = Object.values(S.trips).filter(t => t.status === 'Open');
  $('tripPick').innerHTML = open.length ? open.map(t => `<button class="opt ${t.id === S.sel.trip ? 'on' : ''}" data-trip="${esc(t.id)}">
      <b>${esc(t.name)}</b>${t.lorry ? ' · ' + esc(t.lorry) : ''}${lorryBadges(t)}<small>${esc(routeText(t))}${niceWhen(t.date, t.time) ? ' · ' + esc(niceWhen(t.date, t.time)) : ''}${t.direction === 'Home' ? ' · back home' : ''}</small></button>`).join('')
    : `<p class="muted">No open trips. ${canPlan() ? 'Create one in Trips.' : 'Ask Logistics to set one up.'}</p>`;
  $('tripPick').querySelectorAll('[data-trip]').forEach(b => b.onclick = () => {
    S.sel = { trip: b.dataset.trip, stop: '', action: '' }; save(); renderSetup();
  });
  const t = S.trips[S.sel.trip];
  $('stopCard').classList.toggle('hidden', !t);
  $('actCard').classList.toggle('hidden', !t || !S.sel.stop);
  if (t) {
    $('stopPick').innerHTML = t.route.map((id, i) => `<button class="chip ${id === S.sel.stop ? 'on' : ''}" data-stop="${esc(id)}">${i + 1}. ${esc(locName(id))}</button>`).join('');
    $('stopPick').querySelectorAll('[data-stop]').forEach(b => b.onclick = () => {
      S.sel.stop = b.dataset.stop; S.sel.action = defaultAction(t, S.sel.stop); save(); renderSetup();
    });
  }
  document.querySelectorAll('#actCard [data-act]').forEach(b => b.classList.toggle('on', b.dataset.act === S.sel.action));
  if (t && S.sel.stop) {
    const kind = S.locs[S.sel.stop] ? S.locs[S.sel.stop].kind.toLowerCase() : 'stop';
    $('actHint').textContent = `At a ${kind} on a trip ${t.direction === 'Home' ? 'back home' : 'to camp'}, you usually ${defaultAction(t, S.sel.stop).toLowerCase()}.`;
  }
  $('goBtn').disabled = !(t && S.sel.stop && S.sel.action);
}
document.querySelectorAll('#actCard [data-act]').forEach(b => b.onclick = () => { S.sel.action = b.dataset.act; save(); renderSetup(); });
$('goBtn').onclick = () => { S.sel.started = true; save(); unlockAudio(); go('scanning'); };
$('changeBtn').onclick = () => { S.scanJob = S.sel.action === 'Look' ? '' : 'load'; S.sel.started = false; save(); go('setup'); renderSetup(); };

/* ---------- Scanning ---------- */

let lastResult = null;
function renderScan() {
  const look = S.sel.action === 'Look';
  document.querySelector('#vScan .counts').classList.toggle('hidden', look);
  $('undoBtn').classList.toggle('hidden', look);
  if (look) {
    $('ctxText').innerHTML = '<b>Look up a tag</b><br><span class="sub">Nothing is recorded</span>';
    const a = $('ctxAct'); a.textContent = 'LOOK'; a.className = 'act look';
    renderRecent();
    renderDemoCodes();
    return;
  }
  const t = S.trips[S.sel.trip];
  if (!t) return;
  $('ctxText').innerHTML = `<b>${esc(t.name)}</b>${t.lorry ? ' · ' + esc(t.lorry) : ''}<br>at <b>${esc(locName(S.sel.stop))}</b>`;
  const a = $('ctxAct'); a.textContent = S.sel.action.toUpperCase(); a.className = 'act ' + S.sel.action.toLowerCase();
  const st = Object.values(S.states);
  $('cOn').textContent = st.filter(s => s.onTrip === t.id).length;
  $('cHere').textContent = S.sel.action === 'Load'
    ? st.filter(s => s.onTrip === t.id && s.loadStop === S.sel.stop).length
    : st.filter(s => !s.onTrip && s.unloadTrip === t.id && s.unloadStop === S.sel.stop).length;
  $('cHereLbl').textContent = S.sel.action === 'Load' ? 'loaded here' : 'unloaded here';
  renderSync();
  renderRecent();
  renderDemoCodes();
}
function renderDemoCodes() {
  if (DEMO) {
    const used = {}; Object.values(S.lines).forEach(l => { if (l.tag) used[l.tag] = true; });
    const loose = Object.keys(S.tags).sort().find(c => !used[c] && S.tags[c].status === 'Active') || 'NMD-0024';
    const codes = Object.keys(S.lineByTag).sort().concat([loose, 'XYZ-0001']);
    $('demoCodes').classList.remove('hidden');
    $('demoCodes').innerHTML = `<span class="muted" style="width:100%">Demo: tap a tag to scan it (${loose} was never checked in at QM)</span>` + codes.map(c => `<button data-c="${esc(c)}">${esc(c)}</button>`).join('');
    $('demoCodes').querySelectorAll('[data-c]').forEach(b => b.onclick = () => record(b.dataset.c, { manual: true }));
  }
}
function renderRecent() {
  $('recent').innerHTML = S.recent.slice(0, 15).map(r => `<li class="${r.undone ? 'undone' : ''}"><span class="dot ${esc(r.result)}"></span>
    <span class="grow"><span class="mono">${esc(r.code)}</span> ${esc(r.action.toLowerCase())} · ${esc(locName(r.stop))}${r.message ? `<div class="sub">${esc(r.message)}</div>` : ''}</span>
    <span class="sub">${hhmm(r.at)}${r.sent ? '' : '<br><span class="pend">not sent</span>'}</span></li>`).join('') || '<li class="muted">No scans yet.</li>';
}

/** Records one scan: instant answer on the phone, then queued for the server. */
function record(raw, opts) {
  opts = opts || {};
  if (!ready()) return;
  const code = normaliseCode(raw);
  if (!code) return;
  if (S.sel.action === 'Look') { lookUp(code); return; }
  const trip = S.trips[S.sel.trip];
  const scan = { id: uid(), trip: trip.id, stop: S.sel.stop, action: S.sel.action, code: code, manual: !!opts.manual, override: !!opts.override, at: Date.now(), by: S.auth.name };
  const d = decideScan({ code: code, action: scan.action, stop: scan.stop, override: scan.override, tag: S.tags[code] || null, trip: trip, trips: S.trips, locations: S.locs, state: S.states[code], line: S.lineByTag[code], requireCheckIn: packingOn() });
  scan.local = { result: d.result, code: d.code };
  applyScan(S.states, { code: code, trip: scan.trip, stop: scan.stop, action: scan.action, result: d.result, by: S.auth.name, at: scan.at });
  S.queue.push(scan);
  S.recent.unshift({ id: scan.id, code: code, action: scan.action, stop: scan.stop, trip: scan.trip, at: scan.at, result: d.result, reason: d.code, message: d.message, sent: false });
  save();
  lastResult = { scan: scan, d: d };
  showResult(scan, d);
  feedback(d.result);
  renderScan();
  flushSoon();
}

function showResult(scan, d) {
  const tag = S.tags[scan.code];
  const site = S.locs[codeSite(scan.code)];
  const words = { OK: scan.action === 'Load' ? 'Loaded' : 'Unloaded', Flag: (scan.action === 'Load' ? 'Loaded' : 'Unloaded') + ' · check', Repeat: 'Already done', Refused: 'Not done' };
  const line = S.lineByTag[scan.code];
  const info = line ? [line.dept, shortItems(line.items), (locName(line.to) + (line.zone ? ', ' + line.zone : '')), line.pieces > 1 ? line.pieces + ' pieces' : ''].filter(Boolean).join(' · ')
    : tag ? [site ? site.name : '', tag.item, tag.dept, tag.zone].filter(Boolean).join(' · ') : '';
  const el = $('result');
  el.className = 'result ' + d.result;
  el.innerHTML = `<div class="head"><span class="code">${esc(scan.code)}</span><span class="res">${esc(words[d.result])}</span></div>
    ${info ? `<div class="info">${esc(info)}</div>` : ''}
    ${d.message ? `<div class="why">${esc(d.message)}</div>` : ''}
    ${d.overridable && canQM() ? `<button class="btn" id="overBtn">${esc(scan.action)} anyway</button>` : d.overridable ? '<div class="why">Keep it aside and ask a Quartermaster.</div>' : ''}`;
  if (d.overridable && canQM()) $('overBtn').onclick = async () => {
    if (await ask(`${scan.action} ${scan.code} anyway? It will be flagged in the trip report.`)) record(scan.code, { override: true, manual: scan.manual });
  };
}

$('typedBtn').onclick = () => { const v = $('typed').value; if (v.trim()) { record(v, { manual: true }); $('typed').value = ''; } };
$('typed').onkeydown = e => { if (e.key === 'Enter') $('typedBtn').click(); };

$('undoBtn').onclick = async () => {
  const rec = S.recent.find(r => !r.undone && (r.result === 'OK' || r.result === 'Flag'));
  if (!rec) { toast('Nothing to undo.'); return; }
  if (!await ask(`Undo ${rec.action.toLowerCase()} of ${rec.code}?`)) return;
  const i = S.queue.findIndex(q => q.id === rec.id);
  if (i >= 0 && !S.sending) {
    S.queue.splice(i, 1); rec.undone = true; derive(); save(); renderScan(); toast('Undone. It was never sent.');
    return;
  }
  if (i >= 0) { toast('Sending right now. Try again in a moment.'); return; }
  try {
    await post('undoScan', rec.id);
    rec.undone = true; save(); await refresh(true); toast('Undone.');
  } catch (e) { toast(e.code === 'NETWORK' ? 'Needs signal to undo a scan that was already sent.' : e.message); }
};

/* ---------- Camera ---------- */

const Cam = {
  stream: null, running: false, detector: null, canvas: null, ctx: null, last: '', lastAt: 0, busy: false,
  videoId: 'video', msgId: 'camMsg', onCode: null,
  async start(videoId, msgId, onCode) {
    if (this.running) this.stop();
    this.videoId = videoId || 'video'; this.msgId = msgId || 'camMsg'; this.onCode = onCode || (c => record(c));
    const video = $(this.videoId);
    $(this.msgId).classList.add('hidden');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.fail('This browser cannot open the camera here. Type codes below, or open the app in Chrome or Safari.');
      return;
    }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } });
    } catch (e) {
      this.fail(e.name === 'NotAllowedError' ? 'Camera blocked. Allow the camera for this site in the browser settings, then reload.' : 'Could not open the camera: ' + e.message);
      return;
    }
    video.srcObject = this.stream;
    try { await video.play(); } catch (e) { }
    if (!this.detector && 'BarcodeDetector' in window) {
      try { if ((await BarcodeDetector.getSupportedFormats()).indexOf('qr_code') >= 0) this.detector = new BarcodeDetector({ formats: ['qr_code'] }); } catch (e) { }
    }
    this.canvas = this.canvas || document.createElement('canvas');
    this.ctx = this.ctx || this.canvas.getContext('2d', { willReadFrequently: true });
    this.running = true;
    $('camBtn').textContent = 'Pause camera';
    this.tick();
  },
  fail(text) { $(this.msgId).textContent = text; $(this.msgId).classList.remove('hidden'); $('camBtn').textContent = 'Try camera again'; },
  stop() {
    this.running = false;
    if (this.stream) this.stream.getTracks().forEach(t => t.stop());
    this.stream = null;
    if ($('asCamBtn')) $('asCamBtn').textContent = 'Start camera';
    ['video', 'video2', 'video3'].forEach(id => { const v = $(id); if (v) v.srcObject = null; });
    if ($('camBtn')) $('camBtn').textContent = 'Start camera';
  },
  async tick() {
    if (!this.running) return;
    try {
      const code = await this.read();
      if (code) {
        const now = Date.now();
        // The same tag stays in view for a moment: ignore it for 3 seconds.
        if (code !== this.last || now - this.lastAt > 3000) { this.last = code; this.lastAt = now; this.onCode(code); }
        else this.lastAt = now;
      }
    } catch (e) { }
    setTimeout(() => this.tick(), 110);
  },
  async read() {
    const v = $(this.videoId);
    if (!v || v.readyState < 2 || !v.videoWidth) return null;
    if (this.detector) {
      const found = await this.detector.detect(v);
      return found.length ? found[0].rawValue : null;
    }
    // jsQR fallback (iPhone): read the middle of the picture at a modest size.
    const side = Math.min(v.videoWidth, v.videoHeight) * 0.8;
    const sx = (v.videoWidth - side) / 2, sy = (v.videoHeight - side) / 2, n = 480;
    this.canvas.width = n; this.canvas.height = n;
    this.ctx.drawImage(v, sx, sy, side, side, 0, 0, n, n);
    const img = this.ctx.getImageData(0, 0, n, n);
    const r = window.jsQR ? jsQR(img.data, n, n, { inversionAttempts: 'dontInvert' }) : null;
    return r ? r.data : null;
  }
};
function startScanning() { if (!Cam.running || Cam.videoId !== 'video') Cam.start('video', 'camMsg', c => record(c)); }
$('camBtn').onclick = () => { if (Cam.running) Cam.stop(); else startScanning(); };
document.addEventListener('visibilitychange', () => {
  if (document.hidden) Cam.stop();
  else { if (S.view === 'scanning') startScanning(); refresh(); flush(); }
});

/* ---------- Beeps and buzzes ---------- */

let audio = null;
function unlockAudio() {
  try { audio = audio || new (window.AudioContext || window.webkitAudioContext)(); if (audio.state === 'suspended') audio.resume(); } catch (e) { }
}
function tone(freq, start, len) {
  if (!audio) return;
  const o = audio.createOscillator(), g = audio.createGain();
  o.frequency.value = freq; o.type = 'square'; g.gain.value = 0.08;
  o.connect(g); g.connect(audio.destination);
  const t = audio.currentTime + start; o.start(t); o.stop(t + len);
}
function feedback(result) {
  const v = navigator.vibrate ? p => navigator.vibrate(p) : () => { };
  if (result === 'OK') { tone(1320, 0, 0.09); v(60); }
  else if (result === 'Flag') { tone(880, 0, 0.09); tone(880, 0.15, 0.09); v([60, 80, 60]); }
  else if (result === 'Repeat') { tone(660, 0, 0.07); v(30); }
  else { tone(220, 0, 0.45); v([250, 100, 250]); }
}

/* ---------- Trips ---------- */

let tf = null;   // the trip being edited
const TF_FIELDS = ['name', 'lorry', 'size', 'driver', 'phone', 'date', 'time', 'arriveDate', 'arriveTime', 'note'];
const tfId = k => 'tf' + k[0].toUpperCase() + k.slice(1);
/** "Thu 10 Dec, 8 pm" from the stored date (YYYY-MM-DD) and time (HH:MM); anything else is shown as typed. */
function niceWhen(d, t) {
  let out = '';
  if (d) { const x = new Date(d + 'T00:00'); out = isNaN(x) ? d : x.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }); }
  if (t) {
    const m = String(t).match(/^(\d{1,2}):(\d{2})/);
    out += (out ? ', ' : '') + (m ? ((+m[1] % 12) || 12) + (+m[2] ? ':' + m[2] : '') + (+m[1] < 12 ? ' am' : ' pm') : t);
  }
  return out;
}
/** Lorry size and tailgate as small badges. */
function lorryBadges(t) {
  return (t.size ? `<span class="tbadge">${esc(t.size)}</span>` : '') + (t.tailgate ? '<span class="tbadge tg">Tailgate</span>' : '');
}
function tripTimes(t) {
  const a = niceWhen(t.date, t.time), b = niceWhen(t.arriveDate, t.arriveTime);
  return a && b ? `Pick-up ${a} → drop-off ${b}` : a ? `Pick-up ${a}` : b ? `Drop-off ${b}` : '';
}
function renderTrips() {
  const list = Object.values(S.trips).sort((a, b) => (a.status === b.status ? (a.date + a.time < b.date + b.time ? -1 : 1) : a.status === 'Open' ? -1 : 1));
  $('tripList').innerHTML = list.map(t => `<div class="trip">
    <div class="t1"><b>${esc(t.name)}${t.lorry ? ' · ' + esc(t.lorry) : ''}${lorryBadges(t)}</b><span class="pill ${esc(t.status)}">${esc(t.status)}</span></div>
    <div class="route">${esc(routeText(t))}</div>
    ${tripTimes(t) ? `<div style="font-size:14px;margin-top:2px">${esc(tripTimes(t))}</div>` : ''}
    <div class="sub">${[t.driver ? 'Driver ' + t.driver : '', t.direction === 'Home' ? 'Back home' : 'To camp', t.id].filter(Boolean).map(esc).join(' · ')}</div>
    ${t.note ? `<div class="sub" style="margin-top:2px">Note: ${esc(t.note)}</div>` : ''}
    ${t.phone ? `<div style="margin-top:6px">${callLink(t)}</div>` : ''}
    <div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap">
      <button class="btn sm" data-rep="${esc(t.id)}">Report</button>
      ${canPlan() && t.status === 'Open' ? `<button class="btn sm" data-edit="${esc(t.id)}">Edit</button><button class="btn sm" data-close="${esc(t.id)}">Close trip</button>` : ''}
      ${S.auth.role === 'Admin' && t.status === 'Closed' ? `<button class="btn sm" data-open="${esc(t.id)}">Reopen</button>` : ''}
    </div></div>`).join('') || '<div class="card muted">No trips yet.</div>';
  $('tripList').querySelectorAll('[data-rep]').forEach(b => b.onclick = () => { repTrip = b.dataset.rep; go('report'); loadReport(); });
  $('tripList').querySelectorAll('[data-edit]').forEach(b => b.onclick = () => openTripForm(S.trips[b.dataset.edit]));
  $('tripList').querySelectorAll('[data-close]').forEach(b => b.onclick = () => setStatus(b.dataset.close, 'Closed'));
  $('tripList').querySelectorAll('[data-open]').forEach(b => b.onclick = () => setStatus(b.dataset.open, 'Open'));
  if (tf) renderTripForm();
}
async function setStatus(id, status) {
  const t = S.trips[id];
  if (status === 'Closed') {
    const on = Object.values(S.states).filter(s => s.onTrip === id).length;
    if (!await ask(`Close ${t.name}?${on ? `\n\n${on} tag${on > 1 ? 's are' : ' is'} still on this lorry. They will show in the report.` : ''}\n\nScanners can no longer use this trip.`)) return;
  }
  try { await post('setTripStatus', id, status); await refresh(true); toast(t.name + (status === 'Closed' ? ' closed.' : ' reopened.')); }
  catch (e) { toast(e.message); }
}
function openTripForm(t) {
  tf = t ? { id: t.id, name: t.name, lorry: t.lorry, size: t.size || '', tailgate: !!t.tailgate, driver: t.driver, phone: t.phone || '', date: t.date, time: t.time,
      arriveDate: t.arriveDate || '', arriveTime: t.arriveTime || '', note: t.note || '', direction: t.direction, route: t.route.slice() }
    : { id: '', name: 'Lorry ' + (Object.keys(S.trips).length + 1), lorry: '', size: '', tailgate: false, driver: '', phone: '', date: '', time: '', arriveDate: '', arriveTime: '', note: '', direction: 'Out', route: [] };
  $('tfTitle').textContent = t ? 'Edit ' + t.name : 'New trip';
  TF_FIELDS.forEach(k => { $(tfId(k)).value = tf[k] || ''; });
  $('tfTailgate').checked = !!tf.tailgate;
  msg('tfMsg', '');
  $('tripForm').classList.remove('hidden'); $('newTripBtn').classList.add('hidden');
  renderTripForm();
  $('tripForm').scrollIntoView({ behavior: 'smooth' });
}
function renderTripForm() {
  document.querySelectorAll('#tfDir [data-dir]').forEach(b => b.classList.toggle('on', b.dataset.dir === tf.direction));
  $('tfRoute').innerHTML = tf.route.map((id, i) => `<button class="chip on" data-rm="${i}">${i + 1}. ${esc(locName(id))}<span class="x">✕</span></button>`).join('') || '<span class="muted">No stops yet.</span>';
  const left = Object.values(S.locs).filter(l => l.active && tf.route.indexOf(l.id) < 0);
  $('tfStops').innerHTML = left.map(l => `<button class="chip" data-add="${esc(l.id)}">+ ${esc(l.name)} <span class="sub">${esc(l.kind)}</span></button>`).join('') || '<span class="muted">All stops are on the route.</span>';
  $('tfRoute').querySelectorAll('[data-rm]').forEach(b => b.onclick = () => { tf.route.splice(+b.dataset.rm, 1); renderTripForm(); });
  $('tfStops').querySelectorAll('[data-add]').forEach(b => b.onclick = () => { tf.route.push(b.dataset.add); renderTripForm(); });
}
document.querySelectorAll('#tfDir [data-dir]').forEach(b => b.onclick = () => { tf.direction = b.dataset.dir; renderTripForm(); });
$('newTripBtn').onclick = () => openTripForm(null);
$('tfCancel').onclick = () => { tf = null; $('tripForm').classList.add('hidden'); $('newTripBtn').classList.toggle('hidden', !canPlan()); };
$('tfSave').onclick = async () => {
  TF_FIELDS.forEach(k => { tf[k] = $(tfId(k)).value.trim(); });
  tf.tailgate = $('tfTailgate').checked;
  const b = $('tfSave'); b.disabled = true;
  try {
    await post('saveTrip', tf);
    await refresh(true);
    toast('Trip saved.');
    $('tfCancel').click();
  } catch (e) { msg('tfMsg', e.message); }
  b.disabled = false;
};

/* ---------- Report ---------- */

let repTrip = '';
function renderReportPicker() {
  const list = Object.values(S.trips);
  if (!repTrip || !S.trips[repTrip]) repTrip = S.sel.trip && S.trips[S.sel.trip] ? S.sel.trip : (list[0] || {}).id || '';
  $('repTrip').innerHTML = list.map(t => `<option value="${esc(t.id)}" ${t.id === repTrip ? 'selected' : ''}>${esc(t.name)} · ${esc(t.status)}${t.date ? ' · ' + esc(t.date) : ''}</option>`).join('');
}
$('repTrip').onchange = () => { repTrip = $('repTrip').value; loadReport(); };
$('repBtn').onclick = () => loadReport();
async function loadReport() {
  if (!repTrip) { $('repBody').innerHTML = '<div class="card muted">No trips yet.</div>'; return; }
  msg('repMsg', ''); $('repBtn').disabled = true; $('repBtn').textContent = 'Loading…';
  try {
    if (S.queue.length) await flush(true);
    const r = await post('tripReport', repTrip);
    renderReport(r);
  } catch (e) { msg('repMsg', e.code === 'NETWORK' ? 'The report needs signal.' : e.message); }
  $('repBtn').disabled = false; $('repBtn').textContent = 'Refresh';
}
function renderReport(r) {
  const t = r.totals;
  const bySite = {};
  r.onLorry.forEach(x => { (bySite[x.site] = bySite[x.site] || []).push(x); });
  $('repBody').innerHTML = `
    <div class="card">
      <h2>${esc(r.trip.name)}${r.trip.lorry ? ' · ' + esc(r.trip.lorry) : ''}${lorryBadges(r.trip)}</h2>
      ${tripTimes(r.trip) || r.trip.note ? `<p class="muted" style="margin:-6px 0 8px">${esc([tripTimes(r.trip), r.trip.note].filter(Boolean).join(' · '))}</p>` : ''}
      <p class="muted" style="margin-top:-6px">${esc(r.trip.route.map(locName).join(' › '))} · ${esc(r.trip.status)} · as of ${hhmm(r.generatedAt)}</p>
      ${progressHtml(r)}
      <div class="tiles">
        <div><b>${t.loaded}</b><span>loaded</span></div>
        <div><b>${t.unloaded}</b><span>unloaded</span></div>
        <div class="${t.onLorry && r.trip.status === 'Closed' ? 'warn' : ''}"><b>${t.onLorry}</b><span>still on lorry</span></div>
        <div class="${t.flagged ? 'warn' : ''}"><b>${t.flagged}</b><span>flagged</span></div>
        <div><b>${t.refused}</b><span>refused</span></div>
        <div><b>${t.scans}</b><span>scans recorded</span></div>
      </div>
      <p class="sub" style="margin:8px 0 0">${t.scanners.length ? 'Scanned by ' + esc(t.scanners.join(', ')) : 'No scans yet'}</p>
      <h3>By stop</h3>
      <table><tr><th>Stop</th><th class="n">Loaded</th><th class="n">Unloaded</th></tr>
        ${r.stops.map(s => `<tr><td>${esc(s.name)}</td><td class="n">${s.loaded}</td><td class="n">${s.unloaded}</td></tr>`).join('')}</table>
    </div>
    <div class="card">
      <h2>Still on the lorry (${t.onLorry})</h2>
      ${t.onLorry ? Object.keys(bySite).sort().map(site => `<h3>${esc(locName(site) || site)} (${bySite[site].length})</h3><ul class="list">${bySite[site].map(x => `<li><span class="grow"><span class="mono">${esc(x.code)}</span> ${esc([x.item, x.dept, x.zone].filter(Boolean).join(' · '))}<div class="sub">Loaded at ${esc(locName(x.loadStop))} ${dayTime(x.loadAt)} by ${esc(x.loadBy)}</div></span></li>`).join('')}</ul>`).join('') : '<p class="muted">Nothing. Every loaded tag has been unloaded.</p>'}
    </div>
    ${r.notLoaded ? (r.trip.direction === 'Home' ? `<div class="card">
      <h2>Still at camp (${r.notLoaded.length})</h2>
      <p class="muted" style="margin-top:-6px">Items at a camp site on this route that go back to a storeroom on it, and that no lorry has loaded yet.</p>
      ${r.notLoaded.length ? `<ul class="list">${r.notLoaded.map(x => `<li><span class="grow"><span class="mono">${esc(x.tag)}</span> ${esc(x.dept)} · ${esc(shortItems(x.items))}<div class="sub">At ${esc(locName(x.at))} → back to ${esc(locName(x.returnTo))} · ${esc(x.size)}${x.pieces > 1 ? ' · ' + x.pieces + ' pieces' : ''}</div></span></li>`).join('')}</ul>` : '<p class="muted">None. Nothing left behind for this route.</p>'}
    </div>` : `<div class="card">
      <h2>Checked in, not loaded (${r.notLoaded.length})</h2>
      <p class="muted" style="margin-top:-6px">Items checked in at a storeroom on this route, going to a stop on it, that nobody has loaded on any lorry.</p>
      ${r.notLoaded.length ? `<ul class="list">${r.notLoaded.map(x => `<li><span class="grow"><span class="mono">${esc(x.tag)}</span> ${esc(x.dept)} · ${esc(shortItems(x.items))}<div class="sub">At ${esc(locName(x.from))} → ${esc(locName(x.to))}${x.zone ? ', ' + esc(x.zone) : ''} · ${esc(x.size)}${x.pieces > 1 ? ' · ' + x.pieces + ' pieces' : ''}</div></span></li>`).join('')}</ul>` : '<p class="muted">None. Everything checked in for this route is loaded.</p>'}
    </div>`) : ''}
    ${canQM() && r.recent && r.recent.length ? `<div class="card">
      <h2>Latest scans</h2>
      <p class="muted" style="margin-top:-6px">Undo goes back one step for that tag. Only its newest scan can be undone.</p>
      <ul class="list">${r.recent.map(x => `<li><span class="grow"><span class="mono">${esc(x.code)}</span> ${x.action === 'Load' ? 'loaded at' : 'unloaded at'} ${esc(locName(x.stop))}<div class="sub">${x.manual ? 'Manual by ' : ''}${esc(x.by)} · ${dayTime(x.at)}</div></span>${x.canUndo ? `<button class="btn sm" data-rundo="${esc(x.id)}">Undo</button>` : ''}</li>`).join('')}</ul>
    </div>` : ''}
    <div class="card">
      <h2>Flagged and refused (${r.issues.length})</h2>
      ${r.issues.length ? `<ul class="list">${r.issues.map(x => `<li><span class="dot ${esc(x.result)}"></span><span class="grow"><span class="mono">${esc(x.code)}</span> ${esc(x.action.toLowerCase())} at ${esc(locName(x.stop))}${x.override ? ' (anyway)' : ''}<div class="sub">${esc(x.message)}</div></span><span class="sub">${dayTime(x.at)}<br>${esc(x.by)}</span></li>`).join('')}</ul>` : '<p class="muted">None.</p>'}
    </div>`;  $('repBody').querySelectorAll('[data-rundo]').forEach(b => b.onclick = () => {
    const x = r.recent.find(y => y.id === b.dataset.rundo);
    undoServerScan(x.id, `Undo the ${x.action.toLowerCase()} of ${x.code} at ${locName(x.stop)}?\n\nIt goes back one step. Nothing is deleted: the sheet keeps both rows.`, loadReport);
  });
}

/* ---------- Problems and me ---------- */

function renderProblems() {
  $('probList').innerHTML = S.problems.map(p => `<li><span class="dot ${esc(p.server)}"></span><span class="grow"><span class="mono">${esc(p.code)}</span> ${esc(p.action.toLowerCase())} at ${esc(locName(p.stop))}
    <div class="sub">Phone said ${esc(p.phone)}, server said ${esc(p.server)}. ${esc(p.message)}</div></span><span class="sub">${dayTime(p.at)}</span></li>`).join('') || '<li class="muted">No problems.</li>';
}
$('probClear').onclick = () => { S.problems = []; save(); renderAll(); };
function renderMe() {
  $('meName').textContent = S.auth.name + ' · ' + S.auth.role;
  const b = S.boot;
  const others = S.queue.filter(q => q.by && q.by !== S.auth.name);
  const whoElse = Array.from(new Set(others.map(q => q.by)));
  $('meInfo').innerHTML = `${S.queue.length - others.length} scan${S.queue.length - others.length === 1 ? '' : 's'} waiting to send.<br>
    ${others.length ? `<b>${others.length} scan${others.length > 1 ? 's' : ''} by ${esc(whoElse.join(', '))} also waiting:</b> they send when ${whoElse.length > 1 ? 'they sign' : 'that person signs'} in on this phone.<br>` : ''}
    Last update from the Sheet: ${S.lastRefresh ? dayTime(S.lastRefresh) : 'not yet'}.<br>
    ${b ? `${b.tags.length} tags, ${b.trips.length} trips known on this phone.` : ''}<br>Signed in until ${dayTime(S.auth.expires)}.`;
}
$('meBtn').onclick = () => go('me');
$('syncBtn').onclick = async () => { await flush(true); await refresh(true); renderMe(); msg('meMsg', S.online ? 'Up to date.' : 'No signal.', S.online); };
$('outBtn').onclick = () => signOut();
function openView(v) {
  if (v === 'check' && S.view === 'check') S.ck.mode = 'list';
  go(v);
  if (v === 'report') { renderRecon(); if ($('tripDetails').open) loadReport(); }
  if (v === 'tags') openTags();
  if (v === 'settings') loadSettings();
  if (v === 'assets') openAssets();
  if (v === 'lend') openLend('out');
}
document.querySelectorAll('nav.tabs button').forEach(b => b.onclick = () => openView(b.dataset.v));
document.querySelectorAll('#moreMenu [data-go]').forEach(b => b.onclick = () => openView(b.dataset.go));
$('lBtn').onclick = signIn;
$('lPin').onkeydown = e => { if (e.key === 'Enter') signIn(); };



/** Progress bars for a trip: loaded out of what this route should carry, and unloaded out of loaded. */
function progressHtml(r) {
  const t = r.totals;
  const waiting = r.notLoaded ? r.notLoaded.length : 0;
  const expected = t.loaded + waiting;
  const pl = expected ? Math.round(t.loaded / expected * 100) : 0;
  const pu = t.loaded ? Math.round(t.unloaded / t.loaded * 100) : 0;
  return `<div style="margin:6px 0 14px">
    ${r.notLoaded ? `<div style="display:flex;justify-content:space-between;align-items:baseline"><span><b>Loaded</b> · ${t.loaded} of ${expected} tagged items for this route</span><span class="pct">${pl}%</span></div>
    <div class="pbar"><i style="width:${pl}%"></i></div>` : ''}
    <div style="display:flex;justify-content:space-between;align-items:baseline;margin-top:6px"><span><b>Unloaded</b> · ${t.unloaded} of ${t.loaded} loaded</span><span class="pct" style="font-size:22px">${pu}%</span></div>
    <div class="pbar"><i style="width:${pu}%;background:var(--accent)"></i></div></div>`;
}

/* ---------- Reconciliation: packing list vs lorries ---------- */

const RC = { dir: 'Out', dest: '', dept: '' };
$('tripDetails').addEventListener('toggle', () => { if ($('tripDetails').open) loadReport(); });

/** Which lorry an item went on, where and when, and who scanned it, for the chosen direction. */
function loadInfo(st, since, dir) {
  if (!st.loadAt || st.loadAt < since) return {};
  const t = S.trips[st.onTrip || st.unloadTrip];
  if (!t || t.direction !== dir) return {};
  return { lorry: t.name + (t.lorry ? ' · ' + t.lorry : ''), loadStop: st.loadStop, loadAt: st.loadAt, loadBy: st.loadBy, unloadStop: st.onTrip ? '' : st.unloadStop, unloadAt: st.onTrip ? 0 : st.unloadAt };
}

/** Where each tagged item is now, for one direction. Older scans of a reused tag do not count. */
function reconBoxes(dir) {
  const out = [];
  Object.values(S.lines).forEach(l => {
    if (!l.tag || (l.status !== 'Checked in' && l.status !== 'Done')) return;
    const st = S.states[l.tag] || {};
    const since = (l.checkedInAt || 0) - 12 * 3600000;
    const onTrip = (st.loadAt || 0) >= since && st.onTrip ? S.trips[st.onTrip] : null;
    const offAt = !st.onTrip && (st.unloadAt || 0) >= since ? st.unloadStop : '';
    const kindOf = id => (S.locs[id] || {}).kind;
    const fromCamp = kindOf(l.from) === 'Camp site';
    if (dir === 'Out') {
      if (fromCamp) return;                                    // checked in at camp: only travels home
      let state = 'missing', where = locName(l.from);
      if (onTrip && onTrip.direction === 'Out') { state = 'lorry'; where = onTrip.name; }
      else if (offAt || onTrip || l.status === 'Done') { state = 'done'; where = offAt ? locName(offAt) : onTrip ? onTrip.name : 'Done'; }
      out.push(Object.assign({ l: l, state: state, where: where, dest: l.to }, loadInfo(st, since, 'Out')));
    } else {
      // Going home: only items that reached camp, or were checked in at camp.
      const reached = fromCamp || (offAt && kindOf(offAt) === 'Camp site') || (onTrip && onTrip.direction === 'Home') || (offAt && kindOf(offAt) === 'Storeroom') || l.status === 'Done';
      if (!reached) return;
      let state = 'missing', where = offAt ? locName(offAt) : locName(l.from), wrong = false;
      if (onTrip && onTrip.direction === 'Home') { state = 'lorry'; where = onTrip.name; }
      else if (l.status === 'Done' || (offAt && kindOf(offAt) === 'Storeroom')) { state = 'done'; where = offAt ? locName(offAt) : 'Done'; wrong = !!offAt && offAt !== l.returnTo; }
      out.push(Object.assign({ l: l, state: state, where: where, dest: l.returnTo, wrong: wrong }, loadInfo(st, since, 'Home')));
    }
  });
  return out;
}
const RCX = { lorry: '', status: '' };
/** The report: what is not loaded yet, then the whole packing list next to the lorry, like a spreadsheet. */
function renderRecon() {
  const all = reconBoxes(RC.dir);
  const dests = Array.from(new Set(all.map(x => x.dest))).sort();
  const depts = Array.from(new Set(all.map(x => x.l.dept))).sort();
  const lorries = Array.from(new Set(all.filter(x => x.lorry).map(x => x.lorry))).sort();
  if (RC.dest && dests.indexOf(RC.dest) < 0) RC.dest = '';
  if (RC.dept && depts.indexOf(RC.dept) < 0) RC.dept = '';
  if (RCX.lorry && lorries.indexOf(RCX.lorry) < 0) RCX.lorry = '';
  const base = all.filter(x => (!RC.dest || x.dest === RC.dest) && (!RC.dept || x.l.dept === RC.dept));
  const loadedRows = base.filter(x => x.state !== 'missing');
  const missing = base.filter(x => x.state === 'missing');
  const pct = base.length ? Math.round(loadedRows.length / base.length * 100) : 0;
  const words = RC.dir === 'Out' ? { missing: 'Not loaded yet', loaded: 'Loaded', dest: 'Going to', done: 'Arrived' } : { missing: 'Still at camp', loaded: 'Loaded home', dest: 'Back to', done: 'Returned' };
  const untagged = RC.dir === 'Out' ? Object.values(S.lines).filter(l => (l.status === 'Waiting' || l.status === 'Rejected') && (!RC.dept || l.dept === RC.dept)).length : 0;
  // The lorry and status filters apply to the table only.
  const rows = base.filter(x => (!RCX.lorry || x.lorry === RCX.lorry) && (!RCX.status || (RCX.status === 'missing' ? x.state === 'missing' : x.state !== 'missing')))
    .sort((a, b) => (a.state === 'missing' ? 0 : 1) - (b.state === 'missing' ? 0 : 1) || a.l.dept.localeCompare(b.l.dept) || (a.l.tag < b.l.tag ? -1 : 1));
  const groups = {};
  missing.forEach(x => { (groups[x.where] = groups[x.where] || []).push(x); });
  const status = x => x.state === 'missing' ? words.missing : x.state === 'lorry' ? 'On lorry' : words.done + (x.wrong ? ' (wrong storeroom)' : '');
  $('reconView').innerHTML = `
    <div class="card">
      <div class="seg" id="rcDir"><button data-d="Out" class="load ${RC.dir === 'Out' ? 'on' : ''}">To camp</button><button data-d="Home" class="unload ${RC.dir === 'Home' ? 'on' : ''}">Back home</button></div>
      <div class="row" style="margin-top:10px">
        <select id="rcDest"><option value="">${words.dest}: all</option>${dests.map(d => `<option value="${esc(d)}" ${d === RC.dest ? 'selected' : ''}>${esc(locName(d))}</option>`).join('')}</select>
        <select id="rcDept"><option value="">All departments</option>${depts.map(d => `<option ${d === RC.dept ? 'selected' : ''}>${esc(d)}</option>`).join('')}</select>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:baseline;margin-top:14px">
        <span><b>${loadedRows.length}</b> of <b>${base.length}</b> tagged items ${RC.dir === 'Out' ? 'scanned onto a lorry' : 'loaded home'}</span><span class="pct">${pct}%</span></div>
      <div class="pbar"><i style="width:${pct}%"></i></div>
      ${untagged ? `<p class="sub" style="margin:6px 0 0">${untagged} item${untagged > 1 ? 's' : ''} on the list not tagged yet (waiting or to repack), not counted.</p>` : ''}
    </div>
    <div class="card">
      <h2 style="color:${missing.length ? 'var(--bad)' : 'var(--ok)'}">${missing.length ? `${words.missing}: ${missing.length}` : (RC.dir === 'Out' ? '✓ Everything on the packing list is loaded' : '✓ Nothing left at camp')}</h2>
      ${Object.keys(groups).sort().map(k => `<h3>At ${esc(k)} (${groups[k].length})</h3><ul class="list">${groups[k].map(x => `<li><span class="tagchip ${esc(codeSite(x.l.tag))}">${esc(x.l.tag)}</span><span class="grow"><b>${esc(x.l.dept)}</b> · ${esc(shortItems(x.l.items))}<div class="sub">→ ${esc(locName(x.dest))}${x.l.type && x.l.type !== 'Box/Bag' ? ' · ' + esc(x.l.type) : ''}${x.l.pieces > 1 ? ' · ' + x.l.pieces + ' pcs' : ''}</div></span></li>`).join('')}</ul>`).join('')}
    </div>
    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px"><h2 style="margin:0">Packing list ↔ lorry</h2><button class="btn sm" id="rcXlsx">Download Excel</button></div>
      <div class="row" style="margin-top:10px">
        <select id="rcLorry"><option value="">All lorries</option>${lorries.map(t => `<option ${t === RCX.lorry ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>
        <select id="rcStatus"><option value="">All items</option><option value="missing" ${RCX.status === 'missing' ? 'selected' : ''}>${words.missing} only</option><option value="loaded" ${RCX.status === 'loaded' ? 'selected' : ''}>${words.loaded} only</option></select>
      </div>
      <div class="xl-wrap"><table class="xl">
        <thead><tr class="grp"><th colspan="5">Packing list</th><th colspan="4" class="sep">Lorry</th><th></th></tr>
        <tr class="cols"><th>Tag</th><th>Dept</th><th>Item</th><th>Type</th><th>Pcs</th><th class="sep">Lorry</th><th>Loaded at</th><th>Time</th><th>By</th><th>Status</th></tr></thead>
        <tbody>${rows.map(x => `<tr class="${x.state === 'missing' ? 'miss' : ''}">
          <td><span class="tagchip ${esc(codeSite(x.l.tag))}">${esc(x.l.tag)}</span></td><td>${esc(x.l.dept)}</td><td class="item">${esc(shortItems(x.l.items))}</td><td>${esc(x.l.type || 'Box/Bag')}${x.l.long ? ' · long' : ''}</td><td>${x.l.pieces}</td>
          <td class="sep">${x.state === 'missing' ? '✗ not loaded' : esc(x.lorry || x.where)}</td><td>${esc(x.loadStop ? locName(x.loadStop) : '')}</td><td>${x.loadAt ? dayTime(x.loadAt) : ''}</td><td>${esc(x.loadBy || '')}</td>
          <td class="${x.state === 'missing' ? '' : 'ok'}">${x.state === 'missing' ? '' : '✓ '}${esc(status(x))}</td></tr>`).join('') || '<tr><td colspan="10" class="muted">Nothing to show.</td></tr>'}</tbody>
      </table></div>
      <p class="sub" style="margin:8px 0 0">${rows.length} row${rows.length === 1 ? '' : 's'} · not loaded first · scroll sideways on a phone</p>
    </div>`;
  $('reconView').querySelectorAll('#rcDir [data-d]').forEach(b => b.onclick = () => { RC.dir = b.dataset.d; RC.dest = ''; RCX.lorry = ''; renderRecon(); });
  $('rcDest').onchange = () => { RC.dest = $('rcDest').value; renderRecon(); };
  $('rcDept').onchange = () => { RC.dept = $('rcDept').value; renderRecon(); };
  $('rcLorry').onchange = () => { RCX.lorry = $('rcLorry').value; renderRecon(); };
  $('rcStatus').onchange = () => { RCX.status = $('rcStatus').value; renderRecon(); };
  $('rcXlsx').onclick = () => downloadRecon(rows, status, words);
}
/** Saves the table as an Excel file, named with the camp, direction and time. */
async function downloadRecon(rows, status, words) {
  try {
    await loadScript('xlsx.mini.min.js', 'XLSX');
    const data = [['Tag', 'Department', 'Item', 'Type', 'Long', 'Pieces', 'From', words.dest, 'Zone', 'Lorry', 'Loaded at', 'Loaded time', 'Loaded by', 'Unloaded at', 'Status', 'Issue']]
      .concat(rows.map(x => [x.l.tag, x.l.dept, x.l.items, x.l.type || 'Box/Bag', x.l.long ? 'Yes' : '', x.l.pieces, locName(x.l.from), locName(x.dest), x.l.zone || '',
        x.state === 'missing' ? '' : (x.lorry || x.where), x.loadStop ? locName(x.loadStop) : '', x.loadAt ? dayTime(x.loadAt) : '', x.loadBy || '',
        x.unloadStop ? locName(x.unloadStop) : '', status(x), x.l.issue || '']));
    const ws = XLSX.utils.aoa_to_sheet(data);
    ws['!cols'] = [10, 14, 40, 11, 6, 7, 12, 12, 16, 18, 12, 18, 10, 12, 18, 30].map(w => ({ wch: w }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, RC.dir === 'Out' ? 'To camp' : 'Back home');
    const d = new Date(), z = n => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}${z(d.getMinutes())}`;
    XLSX.writeFile(wb, `${(S.boot && S.boot.camp) || 'WWSC'} packing list vs lorry ${RC.dir === 'Out' ? 'to camp' : 'back home'} ${stamp}.xlsx`);
  } catch (e) { toast('Could not make the Excel file: ' + e.message); }
}

/* ---------- Packing list: QM check-in counter ---------- */

function packingOn() { return !!(S.boot && S.boot.packingList); }
function shortItems(items) {
  const parts = String(items || '').split(/\n+/).map(s => s.trim()).filter(Boolean);
  const s = parts.join(', ');
  return s.length > 60 ? s.slice(0, 57) + '…' : s;
}
function siteList() { return (S.boot && S.boot.sites) || []; }
function zonesOf(siteId, from) { const s = (from || siteList()).find(x => x.id === siteId); return s ? s.zones : []; }
function storerooms() { return Object.values(S.locs).filter(l => l.kind === 'Storeroom' && l.active); }
/** Where a check-in counter can be: any storeroom, or a camp site for the trip home. */
function counterPlaces() { return Object.values(S.locs).filter(l => l.active).sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'Storeroom' ? -1 : 1)); }

/** Where a checked-in item is now, from the scans. Older scans of a reused tag are ignored. */
function lineStage(l, states, trips) {
  if (l.status === 'Waiting') return ['Waiting for QM', 'wait'];
  if (l.status === 'Rejected') return ['Repack: ' + (l.reject || 'see QM'), 'rej'];
  if (l.status === 'Done') return ['Done · tag back at QM', 'home'];
  const st = (states || S.states)[l.tag] || {};
  const since = (l.checkedInAt || 0) - 12 * 3600000;   // older scans belong to the tag's last use
  if (st.onTrip && (st.loadAt || 0) >= since) {
    const t = (trips || S.trips)[st.onTrip];
    return ['On ' + (t ? t.name : 'a lorry'), 'lorry'];
  }
  if (st.unloadStop && (st.unloadAt || 0) >= since) {
    const k = S.locs[st.unloadStop] ? S.locs[st.unloadStop].kind : '';
    return [(k === 'Storeroom' ? 'Back at ' : 'At ') + locName(st.unloadStop), k === 'Storeroom' ? 'home' : 'camp'];
  }
  return ['Checked in', 'in'];
}
function boxMeta(l) {
  return [l.type && l.type !== 'Box/Bag' ? l.type : '', l.long ? 'Long' : '', l.pieces > 1 ? l.pieces + ' pieces' : '1 piece', 'Size ' + l.size, locName(l.to) + (l.zone ? ', ' + l.zone : ''), l.fragile ? 'Fragile' : '', l.by ? 'Packed by ' + l.by : ''].filter(Boolean).join(' · ');
}

function renderCheck() {
  const m = S.ck.mode;
  ['list', 'board', 'counter', 'drop', 'done'].forEach(k => $(k + 'View').classList.toggle('hidden', k !== m));
  if (m === 'list') renderPackList();
  if (m === 'board') renderBoard();
  if (m === 'counter') renderCounter();
  if (m !== 'drop' && Cam.videoId === 'video2') Cam.stop();
}
function renderBoard() {
  const stores = counterPlaces();
  if (!S.counterAt || !stores.some(s => s.id === S.counterAt)) S.counterAt = (stores[0] || {}).id || '';
  $('ckAt').innerHTML = stores.map(s => `<option value="${esc(s.id)}" ${s.id === S.counterAt ? 'selected' : ''}>${esc(s.name)}${s.kind === 'Camp site' ? ' (camp)' : ''}</option>`).join('');
  const lines = Object.values(S.lines);
  const count = st => lines.filter(l => l.status === st).length;
  $('ckTiles').innerHTML = `<div><b>${count('Waiting')}</b><span>waiting for QM</span></div><div><b>${count('Checked in')}</b><span>checked in</span></div><div class="${count('Rejected') ? 'warn' : ''}"><b>${count('Rejected')}</b><span>to repack</span></div>`;
  const depts = (S.boot.depts || []).slice();
  lines.forEach(l => { if (depts.indexOf(l.dept) < 0) depts.push(l.dept); });
  const row = d => {
    const ls = lines.filter(l => l.dept === d);
    const n = f => ls.filter(f).length;
    const moving = n(l => l.status === 'Checked in' && ['lorry', 'camp', 'home'].indexOf(lineStage(l)[1]) >= 0);
    const z = v => v ? v : `<span class="z">·</span>`;
    return { d, total: ls.length, html: `<tr class="click" data-dept="${esc(d)}"><td class="dn">${esc(d)}</td><td>${z(n(l => l.status === 'Waiting'))}</td><td>${z(n(l => l.status === 'Checked in') - moving)}</td><td>${z(moving)}</td><td>${z(n(l => l.status === 'Rejected'))}</td></tr>` };
  };
  const rows = depts.map(row).sort((a, b) => (b.total > 0) - (a.total > 0) || a.d.localeCompare(b.d));
  $('ckBoard').innerHTML = `<tr><th>Department</th><th>Waiting</th><th>In</th><th>Moving</th><th>Repack</th></tr>` + rows.map(r => r.html).join('');
  $('ckBoard').querySelectorAll('[data-dept]').forEach(tr => tr.onclick = () => { Object.assign(S.ck, { dept: tr.dataset.dept, lineId: '', mode: 'counter' }); renderCheck(); window.scrollTo(0, 0); });
}
$('ckAt').onchange = () => { S.counterAt = $('ckAt').value; LS.set('counterAt', S.counterAt); };
$('ckFind').onclick = async () => {
  const c = normaliseCode((await ask('Tag code to look up, e.g. NMD-0002', { input: '', ok: 'Look up' })) || '');
  if (!c) return;
  const l = S.lineByTag[c] || Object.values(S.lines).find(x => x.tag === c);
  if (!l) { toast(c + ' is not on this camp\'s packing list.'); return; }
  Object.assign(S.ck, { dept: l.dept, lineId: l.id, mode: 'counter' }); renderCheck();
};

const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
function deptLines(d) { return Object.values(S.lines).filter(l => l.dept === d).sort(byId); }
function renderCounter() {
  const ls = deptLines(S.ck.dept);
  const at = locName(S.counterAt);
  $('cvHead').innerHTML = `<b>${esc(S.ck.dept)}</b> at the counter<br><span class="sub">Counter at ${esc(at)} · ${ls.length} item${ls.length === 1 ? '' : 's'} on the list</span>`;
  const order = { Waiting: 0, Rejected: 1, 'Checked in': 2 };
  const sorted = ls.slice().sort((a, b) => (order[a.status] || 0) - (order[b.status] || 0) || byId(a, b));
  $('cvBoxes').innerHTML = sorted.map(l => {
    const stg = lineStage(l);
    const cls = l.status === 'Waiting' ? 'waiting' : l.status === 'Rejected' ? 'rejected' : 'checked';
    return `<div class="box ${cls}" ${l.id === S.ck.lineId ? 'style="box-shadow:0 0 0 3px var(--accent)"' : ''}>
      <div class="b1"><b>Item ${ls.indexOf(l) + 1} of ${ls.length}</b><span class="st ${stg[1]}">${esc(stg[0])}</span></div>
      <div class="items">${esc(boxText(l))}</div>
      <div class="sub">${esc(boxMeta(l))}${l.note ? ' · ' + esc(l.note) : ''}</div>
      ${l.tag && l.status === 'Checked in' ? `<div style="margin-top:6px"><span class="tagchip ${esc(codeSite(l.tag))}">${esc(l.tag)}</span> <span class="sub">from ${esc(locName(l.from))}, checked in by ${esc(l.checkedInBy)} ${dayTime(l.checkedInAt)}</span></div>` : ''}
      ${l.status !== 'Checked in' ? `<button class="btn primary" style="margin-top:8px;width:100%" data-drop="${esc(l.id)}">Start bag drop</button>` : ''}
    </div>`;
  }).join('') || '<div class="card muted">Nothing pre-filled. Use Walk-in for each item.</div>';
  $('cvBoxes').querySelectorAll('[data-drop]').forEach(b => b.onclick = () => { S.ck.back = 'counter'; openDrop(b.dataset.drop); });
}
$('cvBack').onclick = () => { S.ck.mode = 'board'; renderCheck(); };
$('bdBack').onclick = () => { S.ck.mode = 'list'; renderCheck(); };
$('pkBoard').onclick = () => { S.ck.mode = 'board'; renderCheck(); window.scrollTo(0, 0); };
$('pkWalk').onclick = () => { S.ck.back = 'list'; openDrop(''); };
$('pkDept').onchange = () => { S.ck.dept = $('pkDept').value; renderPackList(); };
$('pkQ').oninput = () => renderPackList();
$('pkAt').onchange = () => { S.counterAt = $('pkAt').value; LS.set('counterAt', S.counterAt); };

/* The packing list: every item of this camp, by status. */
const PK_TABS = [['all', 'All'], ['wait', 'Waiting'], ['rej', 'To repack'], ['in', 'Checked in'], ['lorry', 'On lorry'], ['camp', 'At camp'], ['home', 'Returned']];
const PK_INFO = {
  wait: l => [`Pre-filled${l.by ? ' by ' + l.by : ''}${l.prefilledAt ? ' · ' + dayTime(l.prefilledAt) : ''}`, 'Bring to the QM counter'],
  rej: l => ['Repack: ' + (l.reject || 'see QM'), 'Fix, then back to the counter'],
  in: l => [`Checked in at ${locName(l.from)}${l.checkedInBy ? ' by ' + l.checkedInBy : ''} · ${hhmm(l.checkedInAt)}`, 'Waiting for a lorry'],
  lorry: l => { const st = S.states[l.tag] || {}; return [`Loaded at ${locName(st.loadStop)} · ${dayTime(st.loadAt)}`, 'Going to ' + locName(l.to)]; },
  camp: l => { const st = S.states[l.tag] || {}; return [`Unloaded at ${locName(st.unloadStop)} · ${dayTime(st.unloadAt)}`, l.zone ? 'Zone: ' + l.zone : '']; },
  home: l => { const st = S.states[l.tag] || {}; return [`Back at ${locName(st.unloadStop)} · ${dayTime(st.unloadAt)}`, l.returnTo && st.unloadStop !== l.returnTo ? 'Should go back to ' + locName(l.returnTo) : 'Done']; }
};
function renderPackList() {
  const stores = counterPlaces();
  if (!S.counterAt || !stores.some(s => s.id === S.counterAt)) S.counterAt = (stores[0] || {}).id || '';
  $('pkAt').innerHTML = stores.map(s => `<option value="${esc(s.id)}" ${s.id === S.counterAt ? 'selected' : ''}>${esc(s.name)}${s.kind === 'Camp site' ? ' (camp)' : ''}</option>`).join('');
  const depts = (S.boot && S.boot.depts) || [];
  $('pkDept').innerHTML = '<option value="">All departments</option>' + depts.map(d => `<option ${d === S.ck.dept ? 'selected' : ''}>${esc(d)}</option>`).join('');
  const q = $('pkQ').value.trim().toLowerCase();
  const all = Object.values(S.lines).map(l => ({ l: l, st: lineStage(l) }))
    .filter(x => (!S.ck.dept || x.l.dept === S.ck.dept) && (!q || [x.l.items, x.l.tag, x.l.dept, x.l.zone].join(' ').toLowerCase().indexOf(q) >= 0));
  const count = k => k === 'all' ? all.length : all.filter(x => x.st[1] === k).length;
  $('pkTabs').innerHTML = PK_TABS.map(t => `<button data-pk="${t[0]}" class="${t[0] === S.ck.tab ? 'on' : ''}">${t[1]}<small>${count(t[0])}</small></button>`).join('');
  $('pkTabs').querySelectorAll('[data-pk]').forEach(b => b.onclick = () => { S.ck.tab = b.dataset.pk; S.ck.sel = null; S.ck.mv = ''; renderPackList(); });
  const on = $('pkTabs').querySelector('.on'); if (on && on.scrollIntoView) on.scrollIntoView({ inline: 'center', block: 'nearest' });
  const order = { wait: 0, rej: 1, in: 2, lorry: 3, camp: 4, home: 5 };
  const shown = all.filter(x => S.ck.tab === 'all' || x.st[1] === S.ck.tab)
    .sort((a, b) => order[a.st[1]] - order[b.st[1]] || a.l.dept.localeCompare(b.l.dept) || byId(a.l, b.l));
  const perDept = {};   // grouped once, not once per row
  Object.values(S.lines).forEach(l => { (perDept[l.dept] = perDept[l.dept] || []).push(l); });
  Object.keys(perDept).forEach(d => perDept[d].sort(byId));
  const empty = { wait: 'No items waiting. Everything pre-filled has been checked in.', rej: 'No items to repack.', in: 'Nothing checked in and waiting for a lorry.', lorry: 'Nothing on a lorry right now.', camp: 'Nothing at camp yet.', home: 'Nothing returned yet.', all: 'No items on this camp\'s packing list yet.' };
  $('pkList').innerHTML = shown.map(x => {
    const l = x.l, k = x.st[1];
    const mine = perDept[l.dept] || [l];
    const info = PK_INFO[k](l);
    const pickable = S.ck.sel && bulkMoves(k).length;
    return `<div class="pk${pickable && S.ck.sel.has(l.id) ? ' sel' : ''}" ${pickable ? `data-pick="${esc(l.id)}"` : ''}>
      <div class="p1">${pickable ? `<input type="checkbox" class="pkck" ${S.ck.sel.has(l.id) ? 'checked' : ''} aria-label="Select">` : ''}${ICON.box}<b>${esc(l.dept)}</b><span class="sub">Item ${mine.indexOf(l) + 1} of ${mine.length}</span><span class="stt ${k}">${esc(k === 'lorry' ? x.st[0] : PK_TABS.find(t => t[0] === k)[1])}</span></div>
      <div class="p2"><div class="thumb${l.photo ? ' photo' : ''}" ${l.photo ? `data-photo="${esc(l.id)}"` : ''}>${l.photo ? thumbImg(l.id) : l.tag ? `<span class="tagchip ${esc(codeSite(l.tag))}">${esc(l.tag.split('-')[1])}</span><span style="margin-top:3px">${esc(codeSite(l.tag))}</span>` : ICON.box + 'No tag'}</div>
        <div class="grow"><div class="items">${esc(boxText(l))}</div>
        <div class="sub" style="margin-top:4px">${l.photo && l.tag ? `<span class="tagchip ${esc(codeSite(l.tag))}">${esc(l.tag)}</span> ` : ''}${esc(boxMeta(l))}${l.note ? ' · ' + esc(l.note) : ''}</div>
        ${l.issue ? `<div class="issue">⚠ Checked in with issue: ${esc(l.issue)}</div>` : ''}</div></div>
      <div class="strip ${k}"><span>${esc(info[0])}</span><span class="sub" style="color:inherit;opacity:.8;text-align:right">${esc(info[1] || '')}</span></div>
      ${k === 'wait' || k === 'rej' ? `<div class="acts"><button class="btn primary" data-drop="${esc(l.id)}">Start bag drop</button></div>` : ''}
      ${canQM() && l.tag && l.status === 'Checked in' ? `<div class="acts"><button class="btn sm" data-open="${esc(l.tag)}">Details and edit</button>${k === 'in' ? `<button class="btn sm" data-undoin="${esc(l.id)}">↶ Undo check-in</button>` : ''}</div>` : ''}
    </div>`;
  }).join('') || `<div class="card muted">${empty[S.ck.tab]}</div>`;
  $('pkList').querySelectorAll('[data-drop]').forEach(b => b.onclick = () => { S.ck.back = 'list'; openDrop(b.dataset.drop); });
  $('pkList').querySelectorAll('[data-undoin]').forEach(b => b.onclick = () => undoCheckIn(b.dataset.undoin));
  $('pkList').querySelectorAll('[data-open]').forEach(b => b.onclick = () => openSheet(b.dataset.open));
  wirePhotos($('pkList'));
  renderBulk(shown);
  $('pkWalk').classList.toggle('hidden', !canQM());
}
$('cvWalk').onclick = () => { S.ck.back = 'counter'; openDrop(''); };
/* ---------- Select several and move them (Admin and Quartermaster) ---------- */
/** The moves offered for items in a stage. Loading and unloading still follow the lorry rules and are saved as manual scans. */
function bulkMoves(k) {
  if (!canQM()) return [];
  return ({
    wait: [['repack', 'To repack']],
    rej: [['waiting', 'Back to Waiting']],
    in: [['load', 'Load onto lorry…'], ['waiting', 'Back to Waiting'], ['repack', 'To repack']],
    lorry: [['unload', 'Unload…'], ['back', 'Undo the load']],
    camp: [['load', 'Load onto lorry (going home)…'], ['back', 'Undo the unload']],
    home: [['back', 'Undo the unload']]
  })[k] || [];
}
function renderBulk(shown) {
  const k = S.ck.tab, moves = bulkMoves(k);
  const top = $('pkSelTop');
  top.classList.toggle('hidden', !moves.length);
  if (!moves.length) { S.ck.sel = null; $('pkBar').classList.add('hidden'); return; }
  // Shown = this tab after the department and search filters. A selection survives a filter change (so you can
  // pick all of Kitchen, then all of Decor), but not a tab change, and drops items that left this stage.
  const ids = shown.map(x => x.l.id);
  const inTab = new Set(Object.values(S.lines).filter(l => lineStage(l)[1] === k).map(l => l.id));
  if (S.ck.sel) [...S.ck.sel].forEach(id => { if (!inTab.has(id)) S.ck.sel.delete(id); });
  const allOn = ids.length && ids.every(id => S.ck.sel && S.ck.sel.has(id));
  const which = S.ck.dept ? ' ' + S.ck.dept : '';
  top.innerHTML = S.ck.sel
    ? `<button class="btn sm" id="pkSelAll" style="margin:0" ${allOn ? 'disabled' : ''}>Select all ${ids.length}${esc(which)}</button>
       <button class="btn sm" id="pkSelNone" style="margin:0" ${S.ck.sel.size ? '' : 'disabled'}>Select none</button>
       <button class="btn sm" id="pkSelX" style="margin:0">Done</button>`
    : `<button class="btn sm" id="pkSelGo" style="margin:0">Select several</button><span class="sub">Move several at once. Normal loading stays with Scan.</span>`;
  if ($('pkSelGo')) $('pkSelGo').onclick = () => { S.ck.sel = new Set(); S.ck.mv = ''; renderPackList(); };
  if ($('pkSelX')) $('pkSelX').onclick = () => { S.ck.sel = null; S.ck.mv = ''; renderPackList(); };
  if ($('pkSelAll')) $('pkSelAll').onclick = () => { ids.forEach(id => S.ck.sel.add(id)); renderPackList(); };
  if ($('pkSelNone')) $('pkSelNone').onclick = () => { S.ck.sel = new Set(); S.ck.mv = ''; renderPackList(); };
  $('pkList').querySelectorAll('[data-pick]').forEach(c => c.onclick = e => {
    if (e.target.closest('button,.photo,[data-photo]')) return;
    const id = c.dataset.pick; S.ck.sel.has(id) ? S.ck.sel.delete(id) : S.ck.sel.add(id); renderPackList();
  });
  const bar = $('pkBar'), n = S.ck.sel ? S.ck.sel.size : 0;
  bar.classList.toggle('hidden', !n);
  if (!n) return;
  const mv = S.ck.mv || '';
  const lines = [...S.ck.sel].map(id => S.lines[id]).filter(Boolean);
  let form = '';
  if (mv === 'load' || mv === 'unload') {
    const home = k === 'camp';
    const trips = Object.values(S.trips).filter(t => t.status === 'Open' && (mv === 'unload' || (home ? t.direction === 'Home' : t.direction === 'Out')));
    if (!S.ck.trip || !trips.some(t => t.id === S.ck.trip)) S.ck.trip = (trips[0] || {}).id || '';
    const t = S.trips[S.ck.trip];
    const want = mv === 'load' ? (home ? lines[0].to : (S.counterAt || lines[0].from)) : (S.states[lines[0].tag] || {}).onTrip && S.trips[(S.states[lines[0].tag] || {}).onTrip] && S.trips[(S.states[lines[0].tag] || {}).onTrip].direction === 'Home' ? lines[0].returnTo : lines[0].to;
    const stops = t ? t.route : [];
    if (!S.ck.stop || stops.indexOf(S.ck.stop) < 0) S.ck.stop = stops.indexOf(want) >= 0 ? want : (stops[0] || '');
    form = trips.length ? `<label>Lorry</label><select id="pkTrip">${trips.map(x => `<option value="${esc(x.id)}" ${x.id === S.ck.trip ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>
      <label>${mv === 'load' ? 'Loaded at' : 'Unloaded at'}</label><select id="pkStop">${stops.map(x => `<option value="${esc(x)}" ${x === S.ck.stop ? 'selected' : ''}>${esc(locName(x))}</option>`).join('')}</select>
      <div class="acts2"><button class="btn" id="pkMvBack">‹ Back</button><button class="btn primary" id="pkMvGo">${mv === 'load' ? 'Load' : 'Unload'} ${n}</button></div>`
      : `<p style="margin:8px 0 0;font-weight:400">No open lorry ${mv === 'load' ? (home ? 'going home' : 'going to camp') : ''}. Add one under Trips.</p><div class="acts2"><button class="btn" id="pkMvBack">‹ Back</button></div>`;
  } else if (mv === 'repack') {
    form = `<label>Reason the department sees</label><input id="pkWhy" maxlength="200" placeholder="e.g. Box is wet, repack it">
      <div class="acts2"><button class="btn" id="pkMvBack">‹ Back</button><button class="btn primary" id="pkMvGo">Send ${n} to repack</button></div>`;
  } else form = `<div class="acts2">${moves.map(m => `<button class="btn" data-mv="${m[0]}">${esc(m[1])}</button>`).join('')}</div>`;
  const hidden = [...S.ck.sel].filter(id => ids.indexOf(id) < 0).length;
  bar.innerHTML = `<div class="bt"><span class="grow">${n} selected${hidden ? `<span style="display:block;font-weight:400;font-size:12px;opacity:.85">${hidden} not shown by the filter</span>` : ''}</span><button class="btn sm" id="pkBarX" style="flex:none;margin:0">Clear</button></div>${form}<div id="pkBarMsg"></div>`;
  $('pkBarX').onclick = () => { S.ck.sel = new Set(); S.ck.mv = ''; renderPackList(); };
  bar.querySelectorAll('[data-mv]').forEach(b => b.onclick = () => {
    const m = b.dataset.mv;
    if (m === 'load' || m === 'unload' || m === 'repack') { S.ck.mv = m; renderPackList(); return; }
    runBulk(m, lines);
  });
  if ($('pkMvBack')) $('pkMvBack').onclick = () => { S.ck.mv = ''; renderPackList(); };
  if ($('pkTrip')) $('pkTrip').onchange = e => { S.ck.trip = e.target.value; S.ck.stop = ''; renderPackList(); };
  if ($('pkStop')) $('pkStop').onchange = e => { S.ck.stop = e.target.value; };
  if ($('pkMvGo')) $('pkMvGo').onclick = () => runBulk(mv, lines);
}
async function runBulk(mv, lines) {
  const n = lines.length, name = { waiting: 'back to Waiting', repack: 'to repack', back: 'one step back', load: 'onto ' + ((S.trips[S.ck.trip] || {}).name || 'the lorry'), unload: 'off the lorry at ' + locName(S.ck.stop) }[mv];
  const note = mv === 'load' || mv === 'unload' ? '\n\nSaved as manual scans with your name, and checked against the lorry rules like a scan. Each can be undone.'
    : mv === 'waiting' ? '\n\nChecked-in items lose their tags. Take the tags off.' : mv === 'back' ? '\n\nEach item\'s newest load or unload is undone.' : '';
  if (!await ask(`Move ${n} item${n > 1 ? 's' : ''} ${name}?${note}`, { ok: 'Move ' + n, cancel: 'Cancel' })) return;
  const go = $('pkMvGo') || $('pkBar').querySelector('[data-mv]'); if (go) go.disabled = true;
  let done = 0; const failed = [];
  try {
    if (mv === 'load' || mv === 'unload') {
      const scans = lines.filter(l => l.tag).map(l => ({ id: uid(), trip: S.ck.trip, code: l.tag, action: mv === 'load' ? 'Load' : 'Unload', stop: S.ck.stop, manual: true, at: Date.now() }));
      for (let i = 0; i < scans.length; i += 100) {
        const r = await post('submitScans', scans.slice(i, i + 100));
        r.results.forEach((x, j) => { const sc = scans[i + j]; if (x.result === 'Refused') failed.push(sc.code + ': ' + x.message); else done++; });
      }
    } else {
      const r = await post('bulkStage', { ids: lines.map(l => l.id), to: mv, reason: $('pkWhy') ? $('pkWhy').value.trim() : '' });
      r.results.forEach(x => { if (x.ok) done++; else { const l = S.lines[x.id] || {}; failed.push((l.tag || l.dept || x.id) + ': ' + x.message); } });
    }
  } catch (e) { toast(e.code === 'NETWORK' ? 'Moving needs signal.' : e.message); if (go) go.disabled = false; return; }
  S.ck.sel = new Set(); S.ck.mv = '';
  await refresh(true); renderPackList();
  if (failed.length) await ask(`${done} moved. ${failed.length} could not be moved:\n\n${failed.slice(0, 15).join('\n')}${failed.length > 15 ? '\n…and ' + (failed.length - 15) + ' more' : ''}`, { ok: 'OK', cancel: '' });
  else toast(`${done} moved.`);
}

/** Admin and Quartermaster: put a checked-in item back to Waiting and free its tag. */
async function undoCheckIn(id) {
  const l = S.lines[id]; if (!l) return;
  if (!await ask(`Undo the check-in of ${l.dept}'s item${l.tag ? ' (' + l.tag + ')' : ''}?\n\nIt goes back to Waiting, as if it never came to the counter, and the tag is free to use again. Take the tag off the item.`, { ok: 'Undo check-in', cancel: 'Keep it' })) return;
  try {
    await post('undoCheckIn', id);
    await refresh(true); renderPackList();
    toast(`Check-in undone.${l.tag ? ' ' + l.tag + ' is free again.' : ''}`);
  } catch (e) { toast(e.code === 'NETWORK' ? 'Undoing needs signal.' : e.message); }
}

/** Inspection checks for each type of item. The server requires the same keys (Pack.gs INSPECTION). */
const CHECKS = {
  'Box/Bag': [
    ['match', 'Contents match the list', 'Open it if unsure'],
    ['sealed', 'Sealed and packed properly', 'Taped or zipped shut, nothing sticking out'],
    ['named', 'Department name written on it', ''],
    ['safe', 'No loose knives, gas or fuel inside', 'Those travel separately, handed to QM'],
    ['lift', 'Two people can lift it', '']],
  'Bundle': [
    ['count', 'Count matches the list', 'e.g. 12 poles'],
    ['tied', 'Tied firmly at both ends', ''],
    ['tagsafe', 'Tag tied where it will not snag or slip off', ''],
    ['nosharp', 'Nothing sharp sticking out', 'Nails, splinters, wire'],
    ['lift', 'Two people can carry it', '']],
  'Loose item': [
    ['match', 'Matches the list', ''],
    ['tagfixed', 'Tag fixed firmly', ''],
    ['condition', 'No damage, or the damage is written in the note', ''],
    ['lift', 'Two people can lift it', '']],
  'Equipment': [
    ['match', 'Matches the list', 'Including cables and parts'],
    ['tagfixed', 'Tag fixed firmly', ''],
    ['condition', 'No damage, or the damage is written in the note', ''],
    ['fuel', 'Fuel or gas emptied or closed', 'Generators, stoves, gas tanks'],
    ['lift', 'Two people can lift it', '']]
};
const TYPE_NAMES = Object.keys(CHECKS);
let drop = null;
function openDrop(lineId) {
  const l = lineId ? S.lines[lineId] : null;
  const firstSite = (siteList()[0] || {}).id || '';
  $('dvDeptRow').classList.toggle('hidden', !!l);
  if (!l) {
    const depts = (S.boot && S.boot.depts) || [];
    $('dvDept').innerHTML = '<option value="">Choose…</option>' + depts.map(d => `<option ${d === S.ck.dept ? 'selected' : ''}>${esc(d)}</option>`).join('');
  }
  drop = l ? Object.assign({}, l) : { id: '', dept: S.ck.dept, items: '', pieces: 1, size: 'M', to: firstSite, zone: '', by: '', fragile: false, note: '', returnTo: '', tag: '' };
  const atStore = S.locs[S.counterAt] && S.locs[S.counterAt].kind === 'Storeroom';
  drop.returnTo = drop.returnTo || (atStore ? S.counterAt : (storerooms()[0] || {}).id || '');
  if (!atStore && !l && S.locs[S.counterAt]) drop.to = S.counterAt;   // checking in at camp: the item is at this site
  drop.tag = ''; drop.photo = null;
  $('dvIssue').value = ''; setPhotoPreview(null);
  S.ck.lineId = drop.id; S.ck.mode = 'drop';
  $('dvHead').innerHTML = `<b>Bag drop</b> · ${esc(drop.dept)}<br><span class="sub">${l ? (l.status === 'Rejected' ? 'Back after repacking' : 'Pre-filled online') : 'Walk-in box'} · counter at ${esc(locName(S.counterAt))}</span>`;
  $('dvItems').value = drop.items; $('dvPieces').value = drop.pieces; $('dvSize').value = drop.size;
  $('dvTo').innerHTML = siteList().map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
  $('dvTo').value = drop.to;
  $('dvReturn').innerHTML = storerooms().map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
  $('dvReturn').value = drop.returnTo;
  $('dvBy').value = drop.by; $('dvFragile').checked = !!drop.fragile; $('dvNote').value = drop.note || '';
  $('dvType').value = drop.type || 'Box/Bag'; $('dvLong').checked = !!drop.long; $('dvChecks').innerHTML = '';
  $('dvTag').value = ''; msg('dvTagMsg', ''); msg('dvMsg', '');
  fillZones(); renderChecks(); updateDrop();
  renderCheck(); window.scrollTo(0, 0);
}
function fillZones() {
  const z = zonesOf($('dvTo').value);
  const keep = drop.zone;
  $('dvZone').innerHTML = '<option value="">—</option>' + z.map(x => `<option>${esc(x)}</option>`).join('');
  $('dvZone').value = z.indexOf(keep) >= 0 ? keep : '';
}
function renderChecks() {
  const list = (CHECKS[$('dvType').value] || CHECKS['Box/Bag']).concat($('dvFragile').checked ? [['fragile', 'Fragile parts wrapped and marked FRAGILE', '']] : []);
  const was = {}; $('dvChecks').querySelectorAll('input').forEach(i => { was[i.dataset.k] = i.checked; });
  // Every check starts ticked: QM unticks only what is wrong, then writes what is wrong.
  $('dvChecks').innerHTML = list.map(c => `<label><input type="checkbox" data-k="${c[0]}" ${was[c[0]] !== false ? 'checked' : ''}><span>${esc(c[1])}${c[2] ? `<small>${esc(c[2])}</small>` : ''}</span></label>`).join('');
  $('dvChecks').querySelectorAll('input').forEach(i => i.onchange = updateDrop);
}
/** Checks the tag for this box: right colour for the site, in the register, not on another item. */
function tagProblem(code) {
  if (!code) return 'Scan or type a tag.';
  const to = $('dvTo').value;
  const site = S.locs[to] ? S.locs[to].name : to;
  if (codeSite(code) !== to) return `This item goes to ${site}: use a ${siteColourWord(to)}${site} tag (${to}-…).`;
  const t = S.tags[code];
  if (!t) return code + ' is not in the tag register. Use the next new tag, or create it in the Tag Creator.';
  if (t.status === 'Retired') return code + ' is retired. Use another tag.';
  const other = S.lineByTag[code];
  if (other && other.id !== drop.id) return `${code} is already on ${other.dept}'s item: ${shortItems(other.items)}.`;
  return '';
}
function updateDrop() {
  const code = normaliseCode($('dvTag').value);
  const to = $('dvTo').value, site = S.locs[to] ? S.locs[to].name : to;
  $('dvTagHint').innerHTML = `Use a <b>${esc(siteColourWord(to))}${esc(site)}</b> tag (${esc(to)}-…) and tie it to the item.`;
  const prob = $('dvTag').value.trim() ? tagProblem(code) : 'Scan or type a tag.';
  if ($('dvTag').value.trim()) $('dvTagMsg').innerHTML = prob ? `<div class="msg err">${esc(prob)}</div>` : `<div class="msg ok"><span class="tagchip ${esc(to)}">${esc(code)}</span> ready</div>`;
  else $('dvTagMsg').innerHTML = '';
  const boxes = $('dvChecks').querySelectorAll('input');
  const ticked = Array.from(boxes).filter(i => i.checked).length;
  const failed = ticked < boxes.length;
  $('dvIssueRow').classList.toggle('hidden', !failed);
  const issue = $('dvIssue').value.trim();
  const okItems = $('dvItems').value.trim().length > 0 && !!drop.dept;
  $('dvIn').disabled = !(okItems && !prob && (!failed || issue));
  $('dvIn').classList.toggle('danger', failed && !!issue);
  $('dvIn').textContent = !drop.dept ? 'Choose the department' : !okItems ? 'List the items first' : failed && !issue ? `Inspect: ${boxes.length - ticked} left, or write what is wrong` : prob ? 'Tag the box' : failed ? 'Check in with issue: ' + code : 'Check in ' + code;
}
['dvItems', 'dvTag', 'dvPieces', 'dvIssue'].forEach(id => { $(id).oninput = updateDrop; });
$('dvTo').onchange = () => { drop.zone = ''; fillZones(); updateDrop(); };
$('dvFragile').onchange = () => { renderChecks(); updateDrop(); };
$('dvType').onchange = () => { $('dvChecks').innerHTML = ''; renderChecks(); updateDrop(); };
$('dvBack').onclick = () => { Cam.stop(); $('dvCamBox').classList.add('hidden'); S.ck.mode = S.ck.back || 'list'; renderCheck(); };
$('dvDept').onchange = () => { drop.dept = $('dvDept').value; $('dvHead').innerHTML = `<b>Bag drop</b> · ${esc(drop.dept || 'choose the department')}<br><span class="sub">Walk-in item · counter at ${esc(locName(S.counterAt))}</span>`; updateDrop(); };
$('dvCam').onclick = () => {
  if (Cam.running && Cam.videoId === 'video2') { Cam.stop(); $('dvCamBox').classList.add('hidden'); $('dvCam').textContent = 'Scan'; return; }
  unlockAudio();
  $('dvCamBox').classList.remove('hidden'); $('dvCam').textContent = 'Stop';
  Cam.start('video2', 'camMsg2', code => {
    $('dvTag').value = normaliseCode(code); Cam.stop(); $('dvCamBox').classList.add('hidden'); $('dvCam').textContent = 'Scan';
    updateDrop(); feedback(tagProblem(normaliseCode(code)) ? 'Refused' : 'OK');
  });
};
$('dvNew').onclick = async () => {
  try { const r = await post('nextTag', $('dvTo').value); $('dvTag').value = r.code; updateDrop(); toast(r.note || ('Take tag ' + r.code + '.')); }
  catch (e) { toast(e.message); }
};
function dropValues() {
  return {
    id: drop.id, dept: drop.dept, items: $('dvItems').value.trim(), pieces: Math.max(1, +$('dvPieces').value || 1), size: $('dvSize').value,
    to: $('dvTo').value, zone: $('dvZone').value, by: $('dvBy').value.trim(), fragile: $('dvFragile').checked, note: $('dvNote').value.trim(),
    returnTo: $('dvReturn').value, from: S.counterAt, type: $('dvType').value, long: $('dvLong').checked
  };
}
$('dvIn').onclick = async () => {
  const b = $('dvIn'); b.disabled = true; b.textContent = 'Checking in…';
  const v = Object.assign(dropValues(), {
    tag: normaliseCode($('dvTag').value),
    checks: Array.from($('dvChecks').querySelectorAll('input')).filter(i => i.checked).map(i => i.dataset.k),
    issue: $('dvIssue').value.trim(),
    photo: drop.photo || null
  });
  try {
    const line = await post('checkIn', v);
    Cam.stop(); feedback('OK');
    await refresh(true);
    showReceipt(line);
  } catch (e) { msg('dvMsg', e.message); updateDrop(); }
};
$('dvRej').onclick = async () => {
  const reason = await ask('Why does it need repacking? The department sees this.', { input: 'Not sealed properly', ok: 'Send back' });
  if (reason === null) return;
  try {
    await post('rejectBox', Object.assign(dropValues(), { reason: reason.trim() || 'See QM' }));
    Cam.stop(); feedback('Refused'); await refresh(true);
    S.ck.mode = 'counter'; renderCheck(); toast('Sent back for repacking.');
  } catch (e) { msg('dvMsg', e.message); }
};
function showReceipt(l) {
  const ls = deptLines(l.dept);
  const next = ls.find(x => x.status === 'Waiting');
  S.ck.mode = 'done'; renderCheck();
  $('doneView').innerHTML = `<div class="receipt">
      <div class="top"><b>Checked in ✓</b><span>${esc(S.boot.camp || '')}</span></div>
      <div class="mid">
        <div><span>Tag</span><b><span class="tagchip ${esc(codeSite(l.tag))}">${esc(l.tag)}</span></b></div>
        <div><span>Department</span><b>${esc(l.dept)}</b></div>
        <div><span>From</span><b>${esc(locName(l.from))}</b></div>
        <div><span>To</span><b>${esc(locName(l.to))}${l.zone ? ', ' + esc(l.zone) : ''}</b></div>
        <div><span>Item</span><b>${ls.findIndex(x => x.id === l.id) + 1} of ${ls.length} · ${esc(l.size)}${l.pieces > 1 ? ' · ' + l.pieces + ' pcs' : ''}</b></div>
        <div><span>Returns to</span><b>${esc(locName(l.returnTo))}</b></div>
        <div style="grid-column:1/3"><span>Items</span><b style="font-size:14px;font-weight:600">${esc(shortItems(l.items))}</b></div>
      </div>
      ${l.issue ? `<div class="issue" style="margin:0 14px 12px">⚠ ${esc(l.issue)}</div>` : ''}
      <div class="tear"><span class="sub">${esc(l.id)} · by ${esc(l.checkedInBy)} · ${hhmm(l.checkedInAt)}${l.photo ? ' · photo saved' : ''}</span>${l.fragile ? '<span class="st rej">FRAGILE</span>' : ''}</div>
    </div>
    ${next ? `<button class="btn primary big" id="rcNext">Next item: ${esc(shortItems(next.items))}</button>` : `<button class="btn primary big" id="rcWalk">Another item (walk-in)</button>`}
    <div class="row" style="margin-top:8px"><button class="btn" id="rcDept">${esc(l.dept)}'s items</button><button class="btn" id="rcBoard">Packing list</button></div>`;
  if (next) $('rcNext').onclick = () => openDrop(next.id); else $('rcWalk').onclick = () => openDrop('');
  $('rcDept').onclick = () => { S.ck.dept = l.dept; S.ck.mode = 'counter'; renderCheck(); };
  $('rcBoard').onclick = () => { S.ck.mode = 'list'; renderCheck(); };
}

/* ---------- Packing list: department online check-in ---------- */

let bf = null;
async function deptSignIn() {
  msg('dMsg', '');
  try {
    const r = await post('deptLogin', $('dDept').value, $('dCode').value);
    S.auth = r; LS.set('auth', r); $('dCode').value = '';
    await deptRefresh(); go('dept');
  } catch (e) { msg('dMsg', e.message); }
}
async function deptRefresh() {
  try {
    S.dboot = await post('deptBoot');
    S.locs = {}; (S.dboot.locations || []).forEach(l => { S.locs[l.id] = l; });
  } catch (e) { toast(e.message); }
  if (S.view === 'dept') renderDept();
}
function renderDept() {
  const b = S.dboot;
  if (!b) { $('deptPass').innerHTML = 'Loading…'; return; }
  const ls = b.lines;
  const n = st => ls.filter(l => l.status === st).length;
  $('deptPass').innerHTML = `<div class="sub" style="color:#9fb3bf;letter-spacing:1px">${esc(b.camp)} · ONLINE CHECK-IN</div>
    <div style="font-size:24px;font-weight:800;margin:4px 0 10px">${esc(b.dept)}</div>
    <div class="row"><div><div class="sub" style="color:#9fb3bf">Items</div><b style="font-size:22px">${ls.length}</b></div>
      <div><div class="sub" style="color:#9fb3bf">Waiting for QM</div><b style="font-size:22px">${n('Waiting')}</b></div>
      <div><div class="sub" style="color:#9fb3bf">Checked in</div><b style="font-size:22px">${n('Checked in')}</b></div></div>
    <div style="margin-top:10px;font-size:14px">Bring your items to the QM counter and say <b>${esc(b.dept)}</b>. QM inspects each item, ties on a tag, and you are done.</div>`;
  $('deptBoxes').innerHTML = ls.map((l, i) => {
    const stg = lineStage(l, b.states, b.trips);
    const cls = l.status === 'Waiting' ? 'waiting' : l.status === 'Rejected' ? 'rejected' : 'checked';
    return `<div class="box ${cls}"><div class="b1"><b>Item ${i + 1}</b><span class="st ${stg[1]}">${esc(stg[0])}</span></div>
      <div class="items">${esc(boxText(l))}</div><div class="sub">${esc(boxMeta(l))}</div>
      ${l.tag && l.status === 'Checked in' ? `<div style="margin-top:6px"><span class="tagchip ${esc(codeSite(l.tag))}">${esc(l.tag)}</span>${l.photo ? ` <button class="linkbtn" data-photo="${esc(l.id)}">See photo</button>` : ''}</div>` : ''}
      ${l.issue ? `<div class="issue">⚠ Checked in with issue: ${esc(l.issue)}</div>` : ''}
      ${l.status !== 'Checked in' && l.status !== 'Done' ? `<div style="margin-top:8px;display:flex;gap:6px"><button class="btn sm" data-bedit="${esc(l.id)}">Edit</button><button class="btn sm" data-brm="${esc(l.id)}">Remove</button></div>` : ''}</div>`;
  }).join('') || '<div class="card muted">No items yet. Add one for each item or bag you will bring.</div>';
  wirePhotos($('deptBoxes'));
  $('deptBoxes').querySelectorAll('[data-bedit]').forEach(x => x.onclick = () => openBoxForm(ls.find(l => l.id === x.dataset.bedit)));
  $('deptBoxes').querySelectorAll('[data-brm]').forEach(x => x.onclick = async () => {
    if (!await ask('Remove this item from your list?')) return;
    try { await post('removeBox', x.dataset.brm); await deptRefresh(); } catch (e) { toast(e.message); }
  });
}
function openBoxForm(l) {
  const b = S.dboot;
  bf = l ? Object.assign({}, l) : { id: '', items: '', pieces: 1, size: 'M', to: (b.sites[0] || {}).id, zone: '', by: '', fragile: false, note: '' };
  $('bfTitle').textContent = l ? 'Edit item' : 'Add an item';
  $('bfItems').value = bf.items; $('bfPieces').value = bf.pieces; $('bfSize').value = bf.size;
  $('bfTo').innerHTML = b.sites.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join(''); $('bfTo').value = bf.to;
  bfZones(); $('bfZone').value = bf.zone || '';
  $('bfBy').value = bf.by; $('bfFragile').checked = !!bf.fragile; $('bfNote').value = bf.note || '';
  $('bfType').value = bf.type || 'Box/Bag'; $('bfLong').checked = !!bf.long;
  msg('bfMsg', '');
  $('boxForm').classList.remove('hidden'); $('dAdd').classList.add('hidden');
  $('boxForm').scrollIntoView({ behavior: 'smooth' });
}
function bfZones() { const z = zonesOf($('bfTo').value, S.dboot.sites); $('bfZone').innerHTML = '<option value="">Not sure</option>' + z.map(x => `<option>${esc(x)}</option>`).join(''); }
$('bfTo').onchange = bfZones;
$('dAdd').onclick = () => openBoxForm(null);
$('bfCancel').onclick = () => { $('boxForm').classList.add('hidden'); $('dAdd').classList.remove('hidden'); };
$('bfSave').onclick = async () => {
  const v = { id: bf.id, items: $('bfItems').value.trim(), pieces: Math.max(1, +$('bfPieces').value || 1), size: $('bfSize').value, to: $('bfTo').value, zone: $('bfZone').value, by: $('bfBy').value.trim(), fragile: $('bfFragile').checked, note: $('bfNote').value.trim(), type: $('bfType').value, long: $('bfLong').checked };
  if (!v.items) { msg('bfMsg', 'List what is inside the item.'); return; }
  try { await post('saveBox', v); $('bfCancel').click(); await deptRefresh(); toast('Saved. Bring it to the QM counter.'); }
  catch (e) { msg('bfMsg', e.message); }
};
$('dBtn').onclick = deptSignIn;
$('dOut').onclick = () => { S.auth = null; S.dboot = null; LS.del('auth'); go('login'); };



/* ---------- Home ---------- */

const ICON = (() => {
  const s = (d, extra) => `<svg viewBox="0 0 24 24" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" ${extra || ''}>${d}</svg>`;
  return {
    box: s('<path d="M3 7.5 12 3l9 4.5v9L12 21l-9-4.5z"/><path d="m3 7.5 9 4.5 9-4.5M12 12v9"/>'),
    clock: s('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
    check: s('<path d="M3 7.5 12 3l9 4.5v9L12 21l-9-4.5z"/><path d="m8.5 12 2.5 2.5 4.5-5"/>'),
    repack: s('<path d="M4 4v6h6M20 20v-6h-6"/><path d="M20 10a8 8 0 0 0-14-4L4 10M4 14a8 8 0 0 0 14 4l2-4"/>'),
    waiting: s('<path d="M2 6h11v10H2zM13 9h4l4 4v3h-8z"/><circle cx="6" cy="18" r="2"/><circle cx="17" cy="18" r="2"/><path d="M5 3h5"/>'),
    scan: s('<path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3M7 12h10"/>'),
    truck: s('<path d="M2 6h11v10H2zM13 9h4l4 4v3h-8z"/><circle cx="6" cy="18" r="2"/><circle cx="17" cy="18" r="2"/>'),
    report: s('<path d="M5 3h10l4 4v14H5z"/><path d="M9 17v-4M12 17v-7M15 17v-2"/>'),
    tag: s('<path d="M3 12V4h8l10 10-8 8z"/><circle cx="7.5" cy="8.5" r="1.5"/>'),
    lend: s('<path d="M4 8h14l-3.5-3.5M20 16H6l3.5 3.5"/>'),
    ret: s('<path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/>'),
    search: s('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>'),
    asset: s('<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4V3h6v1M9 10h6M9 14h6M9 18h3"/>'),
    gear: s('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>'),
    alert: s('<path d="M12 3 2 20h20z"/><path d="M12 10v4M12 17h.01"/>'),
    sync: s('<path d="M20 11a8 8 0 0 0-14.5-4.5L3 9M4 13a8 8 0 0 0 14.5 4.5L21 15"/><path d="M3 4v5h5M21 20v-5h-5"/>'),
    phone: s('<path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2"/>'),
    send: s('<path d="M22 2 11 13M22 2l-7 20-4-9-9-4z"/>')
  };
})();

function callLink(t) {
  const num = String(t.phone || '').replace(/[^\d+]/g, '');
  return `<a class="call" href="tel:${esc(num)}">${ICON.phone}Call ${esc(t.driver || 'driver')} · ${esc(t.phone)}</a>`;
}
/** Checked-in items that no lorry has loaded since check-in. */
function notLoadedLines() {
  return Object.values(S.lines).filter(l => {
    if (l.status !== 'Checked in') return false;
    const st = S.states[l.tag] || {};
    return !((st.loadAt || 0) >= (l.checkedInAt || 0) - 12 * 3600000 && (st.onTrip || st.unloadStop));
  });
}
function renderHome() {
  const a = S.auth, b = S.boot || {};
  const lines = Object.values(S.lines);
  const n = st => lines.filter(l => l.status === st).length;
  const trips = Object.values(S.trips);
  const open = trips.filter(t => t.status === 'Open').sort((x, y) => (x.date + x.time < y.date + y.time ? -1 : 1));
  const states = Object.values(S.states);
  const onLorry = id => states.filter(s => s.onTrip === id).length;
  const offAt = id => states.filter(s => !s.onTrip && s.unloadTrip === id).length;
  const notLoaded = packingOn() ? notLoadedLines().length : 0;
  const admin = a.role === 'Admin';
  const next = open.find(t => t.date || t.time) || open[0];
  const badge = (v, ok) => v ? `<span class="n${ok ? ' ok' : ''}">${v}</span>` : '';

  const pk = tab => () => { S.ck.mode = 'list'; S.ck.tab = tab; S.ck.dept = ''; go('check'); };
  const stageCount = k => lines.filter(l => lineStage(l)[1] === k).length;
  const counters = canQM() && packingOn() ? [
    ['clock', 'Waiting', n('Waiting'), pk('wait')],
    ['repack', 'To repack', n('Rejected'), pk('rej')],
    ['check', 'Checked in', stageCount('in'), pk('in'), true],
    ['truck', 'On lorry', stageCount('lorry'), pk('lorry'), true]
  ] : [
    ['truck', 'Open trips', open.length, () => openView('trips'), true],
    ['box', 'On lorries', open.reduce((s, t) => s + onLorry(t.id), 0), () => openView('report'), true],
    ['waiting', 'Not loaded', notLoaded, () => openView('report')],
    ['report', 'Closed', trips.length - open.length, () => openView('trips'), true]
  ];
  const quick = [
    ['Check-in', 'box', '#0f6e8c', 'check', canQM() && packingOn()],
    ['Scan', 'scan', '#7a4fa0', 'scan', canScan()],
    ['Trips', 'truck', '#e07a1f', 'trips', true],
    ['Report', 'report', '#2f6fd1', 'report', true],
    ['Tags', 'tag', '#c99a00', 'tags', canQM()],
    ['Assets', 'asset', '#6b4f2a', 'assets', canQM()],
    ['Lend & Return', 'lend', '#1f7a6b', 'lend', canQM()],
    ['Settings', 'gear', '#5d6b75', 'settings', admin],
    ['Problems', 'alert', '#c0392b', 'problems', true],
    ['Sync', 'sync', '#1f8a4c', 'sync', true]
  ].filter(q => q[4]);
  const attention = [];
  if (S.queue.length) attention.push(['send', '#c98a00', `${S.queue.length} scan${S.queue.length > 1 ? 's' : ''} not sent yet`, S.online ? 'Sending as soon as possible' : 'No signal: keep the app open when back in range', 'sync']);
  if (S.problems.length) attention.push(['alert', '#c0392b', `${S.problems.length} scan${S.problems.length > 1 ? 's' : ''} changed by the server`, 'Usually another phone scanned it first', 'problems']);
  if (canQM() && packingOn() && n('Rejected')) attention.push(['repack', '#c0392b', `${n('Rejected')} item${n('Rejected') > 1 ? 's' : ''} to repack`, 'Waiting for the department to fix and bring back', 'pk:rej']);
  if (canQM() && packingOn() && n('Waiting')) attention.push(['clock', '#c98a00', `${n('Waiting')} item${n('Waiting') > 1 ? 's' : ''} pre-filled, not checked in`, 'Departments still to come to the counter', 'pk:wait']);
  const overdue = canQM() ? loans().filter(isOver).length : 0;
  if (overdue) attention.push(['clock', '#c0392b', `${overdue} asset${overdue > 1 ? 's' : ''} overdue`, 'Lent out and past the due time', 'asout']);
  if (packingOn() && notLoaded && open.length) attention.push(['waiting', '#0f6e8c', `${notLoaded} checked-in item${notLoaded > 1 ? 's' : ''} not on a lorry yet`, 'See the packing list vs lorries', 'recon']);

  $('vHome').innerHTML = `
    <div class="hband">
      <div class="top">
        <div class="avatar">${esc(a.name.slice(0, 2).toUpperCase())}</div>
        <div><div class="nm">${esc(a.name)}<span class="rolechip">${esc(a.role)}</span></div>
          <div class="sub2"><img src="logo-64.png" alt="" class="slogo">${esc(b.camp || 'WWSC')} · ${S.online ? (S.queue.length ? S.queue.length + ' waiting to send' : 'All sent') : 'No signal'}</div></div>
        <div class="icons">
          <button data-h="sync" aria-label="Sync">${ICON.sync}${S.queue.length ? `<span class="n">${S.queue.length}</span>` : ''}</button>
          <button data-h="${admin ? 'settings' : 'me'}" aria-label="Settings">${ICON.gear}</button>
        </div>
      </div>
      <div class="campbar" data-h="trips">${ICON.truck.replace('<svg', '<svg width="20" height="20" stroke="#6b5600"')}
        <span>${next ? `Next lorry: <b>${esc(next.name)}</b>${next.date || next.time ? ' · ' + esc(niceWhen(next.date, next.time)) : ''}` : 'No lorries planned yet'}</span><span class="go">›</span></div>
    </div>
    <div style="height:14px"></div>
    <div class="hcard">
      <div class="hd"><h2>${canQM() && packingOn() ? 'Packing list' : 'Lorries'}</h2><button ${canQM() && packingOn() ? 'data-pkall="1"' : 'data-h="trips"'}>View all ›</button></div>
      <div class="counters">${counters.map((c, i) => `<button data-c="${i}">${ICON[c[0]]}${badge(c[2], c[4])}<span>${esc(c[1])}</span></button>`).join('')}</div>
    </div>
    <div class="hcard">
      <div class="quick">${quick.map(q => `<button data-h="${q[3]}"><div class="ic" style="background:${q[2]}">${ICON[q[1]]}</div><span>${esc(q[0])}</span></button>`).join('')}</div>
    </div>
    ${attention.length ? `<div class="hcard"><div class="hd"><h2>Needs attention</h2></div><ul class="list attn">${attention.map(x => `<li data-h="${x[4]}"><span class="ai" style="background:${x[1]}22;color:${x[1]}">${ICON[x[0]].replace('<svg', `<svg stroke="${x[1]}"`)}</span><span class="grow"><b>${esc(x[2])}</b><div class="sub">${esc(x[3])}</div></span><span class="sub">›</span></li>`).join('')}</ul></div>` : ''}
    <div class="hcard">
      <div class="hd"><h2>Lorries today</h2><button data-h="trips">All trips ›</button></div>
      ${open.length ? open.map(t => {
        const on = onLorry(t.id), off = offAt(t.id), tot = on + off;
        return `<div class="lorrycard"><div class="l1"><b>${esc(t.name)}${t.lorry ? ' · ' + esc(t.lorry) : ''}${lorryBadges(t)}</b><span class="sub">${esc(niceWhen(t.date, t.time))}</span></div>
          <div class="sub">${esc(routeText(t))}${t.direction === 'Home' ? ' · back home' : ''}</div>
          <div class="bar"><i style="width:${tot ? Math.round(off / tot * 100) : 0}%"></i></div>
          <div class="sub">${on} on the lorry · ${off} unloaded</div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px">
            ${canScan() ? `<button class="btn sm" data-scan="${esc(t.id)}">Scan</button>` : ''}<button class="btn sm" data-rep="${esc(t.id)}">Report</button>
            ${t.phone ? callLink(t) : t.driver ? `<span class="sub" style="align-self:center">Driver ${esc(t.driver)}</span>` : ''}</div></div>`;
      }).join('') : `<p class="muted">No open trips. ${canPlan() ? 'Create one in Trips.' : ''}</p>`}
    </div>`;
  $('vHome').querySelectorAll('[data-h]').forEach(el => el.onclick = () => {
    const v = el.dataset.h;
    if (v === 'sync') { flush(true).then(() => refresh(true)).then(() => toast(S.online ? 'Up to date.' : 'No signal.')); return; }
    if (v.indexOf('pk:') === 0) { pk(v.slice(3))(); return; }
    if (v === 'recon') { openView('report'); return; }
    if (v === 'asout') { $('lnF').value = 'over'; openLend('ret'); return; }
    openView(v);
  });
  $('vHome').querySelectorAll('[data-c]').forEach(el => el.onclick = () => counters[+el.dataset.c][3]());
  $('vHome').querySelectorAll('[data-pkall]').forEach(el => el.onclick = pk('all'));
  $('vHome').querySelectorAll('[data-pktab]').forEach(el => el.onclick = pk(el.dataset.pktab));
  $('vHome').querySelectorAll('[data-scan]').forEach(el => el.onclick = () => { S.sel = { trip: el.dataset.scan, stop: '', action: '' }; save(); openView('scan'); });
  $('vHome').querySelectorAll('[data-rep]').forEach(el => el.onclick = () => { repTrip = el.dataset.rep; openView('report'); });
}


/* ---------- Look up a tag (nothing is recorded) ---------- */


/** Admin and Quartermaster: the tag's lorry scans on the Look up card, newest first. Only the newest can be undone. */
async function loadLkHistory(code, el) {
  let h;
  try {
    if (S.queue.length) await flush(true);
    h = await post('tagHistory', code);
  } catch (e) {
    const b0 = el.querySelector('.lk-hist');
    if (b0) b0.innerHTML = `<div class="lkgrp">History</div><p class="sub" style="margin:4px 0 0">${esc(e.code === 'NETWORK' ? 'History needs signal.' : e.message)}</p>`;
    return;
  }
  const box = el.querySelector('.lk-hist'); if (!box) return;
  const word = x => (x.action === 'Load' ? 'Loaded at ' : 'Unloaded at ') + x.stopName;
  box.innerHTML = `<div class="lkgrp">History</div>` + (h.length ? `<ul class="lkhist">${h.map(x => `<li class="${x.undone ? 'undone' : ''}${x.result === 'Refused' ? ' refused' : ''}">
      <span class="grow"><span class="what"><b>${esc(word(x))}</b> · ${esc(x.tripName)}${x.result === 'Refused' ? ' · refused' : x.override || x.result === 'Flag' ? ' · flagged' : ''}</span>
      <div class="sub"><span class="what">${x.manual ? 'Manual by ' : ''}${esc(x.by)} · ${dayTime(x.at)}</span>${x.undone ? `<br>Undone by ${esc(x.undoneBy)} · ${dayTime(x.undoneAt)}` : ''}</div></span>
      ${x.canUndo ? `<button class="btn sm" data-undo="${esc(x.id)}">Undo</button>` : ''}</li>`).join('')}</ul>`
    : '<p class="sub" style="margin:4px 0 0">Not loaded on any lorry yet.</p>');
  box.querySelectorAll('[data-undo]').forEach(b => b.onclick = () => {
    const x = h.find(y => y.id === b.dataset.undo);
    undoServerScan(x.id, `Undo "${word(x)}" (${x.tripName}) for ${code}?\n\nIt goes back one step. Nothing is deleted: the sheet keeps both rows.`, () => { lookUp(code, true, el === $('result') ? null : el); if ($('vCheck') && !$('sheet').classList.contains('hidden')) renderPackList(); });
  });
}
/** Undoes one load or unload that is already on the server, then refreshes and calls done(). */
async function undoServerScan(id, question, done) {
  if (!await ask(question, { ok: 'Undo', cancel: 'Keep it' })) return;
  try {
    await post('undoScan', id);
    const rec = S.recent.find(r => r.id === id); if (rec) rec.undone = true;
    await refresh(true); toast('Undone.'); done();
  } catch (e) { toast(e.code === 'NETWORK' ? 'Undoing needs signal.' : e.message); }
}

/** Admin and Quartermaster: "Update details" on a Look up card. Destination and storerooms are locked to the tag. */
function lineEditForm(l, stage) {
  const site = ((S.boot && S.boot.sites) || []).find(x => x.id === l.to) || { zones: [] };
  const depts = (S.boot && S.boot.depts) || [];
  const opt = (v, cur, label) => `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(label || v)}</option>`;
  const how = stage === 'in' ? 'undo the check-in and give it a new tag' : 'undo its lorry scans (History below), then undo the check-in and give it a new tag';
  return `<details class="addbox lkform"><summary>Update details</summary>
    <label class="f">Department<select name="dept">${depts.map(d => opt(d, l.dept)).join('')}</select></label>
    <div class="row">
      <label class="f">Type<select name="type">${TYPE_NAMES.map(t => opt(t, l.type || 'Box/Bag')).join('')}</select></label>
      <label class="f">Pieces<input name="pieces" type="number" min="1" max="99" value="${l.pieces || 1}"></label>
    </div>
    <div class="row">
      <label class="f">Size<select name="size">${['S', 'M', 'L', 'XL'].map(z => opt(z, l.size)).join('')}</select></label>
      <label class="f">Zone at ${esc(site.name || locName(l.to))}<select name="zone"><option value="">Not set</option>${site.zones.map(z => opt(z, l.zone)).join('')}</select></label>
    </div>
    <div class="ckrow" style="margin-top:8px"><input type="checkbox" name="fragile" ${l.fragile ? 'checked' : ''}><span>Fragile</span></div>
    <div class="ckrow"><input type="checkbox" name="long" ${l.long ? 'checked' : ''}><span>Long (poles, pipes)</span></div>
    <label class="f">Packed by<input name="by" maxlength="40" value="${esc(l.by || '')}"></label>
    <label class="f">Note<input name="note" maxlength="200" value="${esc((l.note || '').replace(/(^| · )Updated by [^·]*$/, ''))}"></label>
    <p class="sub lklock">Going to ${esc(locName(l.to))}, from ${esc(locName(l.from))}: locked to the ${esc(l.tag)} tag. To send it somewhere else, ${how}.</p>
    <p class="msg hidden lkmsg"></p>
    <button class="btn primary lksave" style="margin-top:8px">Save changes</button>
  </details>`;
}
function wireLineEditForm(el, l, done) {
  const f = el.querySelector('.lkform'); if (!f) return;
  const g = n => f.querySelector(`[name="${n}"]`);
  const say = (t, ok) => { const m = f.querySelector('.lkmsg'); m.textContent = t; m.className = 'msg lkmsg ' + (ok ? 'ok' : 'err'); };
  f.querySelector('.lksave').onclick = async () => {
    const v = { dept: g('dept').value, items: l.items, type: g('type').value, pieces: g('pieces').value, size: g('size').value,
      zone: g('zone').value, fragile: g('fragile').checked, long: g('long').checked, by: g('by').value.trim(), note: g('note').value.trim(), to: l.to };
    const b = f.querySelector('.lksave'); b.disabled = true; b.textContent = 'Saving…';
    try {
      await post('updateLine', l.id, v);
      await refresh(true); toast('Details updated.'); done();
      if (!$('sheet').classList.contains('hidden')) renderPackList();
    } catch (e) { b.disabled = false; b.textContent = 'Save changes'; say(e.code === 'NETWORK' ? 'Saving needs signal.' : e.message); }
  };
}
/** A pop-up over the page, for an item's Look up card from the packing list. */
function openSheet(code) {
  $('sheet').classList.remove('hidden'); document.body.classList.add('noscroll');
  lookUp(code, true, $('shBody'));
}
function closeSheet() {
  if ($('sheet').classList.contains('hidden')) return;
  $('sheet').classList.add('hidden'); document.body.classList.remove('noscroll'); $('shBody').innerHTML = '';
  if (S.ck && S.ck.mode === 'list') renderPackList();
}
$('shClose').onclick = closeSheet;
$('sheet').onclick = e => { if (e.target === $('sheet')) closeSheet(); };

/** Typed items of a box: its Items text, one per line ("Wok x2" → Wok, 2). */
function typedItems(l) {
  return String(l.items || '').split('\n').map(x => x.replace(/^'/, '').trim()).filter(String).map(x => {
    const m = x.match(/^(.*?)\s*[x×]\s*(\d+)\s*$/i);
    return m && m[1] ? { name: m[1], qty: Number(m[2]) } : { name: x, qty: 1 };
  });
}
function assetOf(id) { return assets().find(y => y.id === id) || { id: id, code: '', name: '(not in the register)', kind: 'Tracked', qty: 1 }; }
/** What's in a box as plain text: typed items, then assets. */
function boxText(l) {
  return typedItems(l).map(t => t.name + (t.qty > 1 ? ' x' + t.qty : ''))
    .concat((l.assets || []).map(x => { const a = assetOf(x.id); return a.name + (x.qty > 1 ? ' x' + x.qty : '') + (a.code ? ' (' + a.code + ')' : ''); }))
    .join('\n') || '(nothing listed)';
}
function boxCount(l) {
  const n = typedItems(l).length + (l.assets || []).length;
  return n === 1 ? '1 item' : n + ' items';
}

/** A free tag treated as a box (filled in before check-in, or kept from last time). */
function freeTagBox(code) {
  const tb = (S.tagBoxes || {})[code] || { items: '', assets: [] };
  return { id: '', tag: code, items: tb.items, assets: tb.assets, status: 'Checked in', free: true, dept: '', to: codeSite(code) };
}

/** One list of what's in a box: assets (tap to open) and typed items. Admin and Quartermaster can add, change and remove. */
let ctSeq = 0;
function lkContents(l) {
  const typed = typedItems(l), list = l.assets || [], vid = 'ctVid' + (++ctSeq);
  const qm = canQM() && l.status === 'Checked in';
  const n = typed.length + list.length;
  const aRows = list.map(x => {
    const a = assetOf(x.id);
    return `<li><span class="grow">${qm ? `<button class="linkbtn" data-asset="${esc(x.id)}">` : ''}<span class="mono">${esc(a.code || '')}</span> ${esc(a.name)}${qm ? '</button>' : ''}</span>
      ${a.kind === 'Counted' ? (qm ? `<input class="ctqty" type="number" min="1" max="${a.qty}" value="${x.qty}" data-aq="${esc(x.id)}" aria-label="How many">` : `<span>×${x.qty}</span>`) : (qm ? '<span class="ctone">×1</span>' : '')}
      ${qm ? `<button class="btn sm" data-arm="${esc(x.id)}" aria-label="Remove">✕</button>` : ''}</li>`;
  });
  const tRows = typed.map((t, i) => `<li><span class="grow">${esc(t.name)} <span class="sub">typed</span></span>
      ${qm ? `<input class="ctqty" type="number" min="1" max="9999" value="${t.qty}" data-tq="${i}" aria-label="How many">` : (t.qty > 1 ? `<span>×${t.qty}</span>` : '')}
      ${qm ? `<button class="btn sm" data-trm="${i}" aria-label="Remove">✕</button>` : ''}</li>`);
  return `<div class="lkgrp">Items in this box${n ? ' (' + n + ')' : ''}</div>
    ${n ? `<ul class="lkhist ctlist">${aRows.concat(tRows).join('')}</ul>` : '<p class="sub" style="margin:4px 0 0">Nothing listed yet.</p>'}
    ${qm ? `<div class="ctadd"><input class="ctcode" placeholder="Search or type item" autocomplete="off"><input class="ctn" type="number" min="1" value="1" aria-label="How many"><button class="btn sm ctgo">Add</button><button class="btn sm ctcam">Scan</button></div>
      <div class="ctsug hidden"></div>
      <div class="camsm hidden ctbox" data-vid="${vid}"><video id="${vid}" playsinline muted></video><div class="camMsg hidden" id="${vid}m" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#fff;text-align:center;padding:12px"></div></div>
      <p class="msg hidden ctmsg"></p>` : ''}`;
}
function wireContents(el, l, done) {
  const q = c => el.querySelector(c);
  el.querySelectorAll('[data-asset]').forEach(b => b.onclick = () => { if (Cam.running) Cam.stop(); closeSheet(); openView('assets'); openAsset(b.dataset.asset); });
  if (!q('.ctadd')) return;
  const say = (t, ok) => { const m = q('.ctmsg'); m.textContent = t; m.className = 'msg ctmsg ' + (ok ? 'ok' : 'err'); };
  let A = (l.assets || []).map(x => ({ id: x.id, qty: x.qty })), T0 = typedItems(l), busy = false;
  const vid = q('.ctbox').dataset.vid;
  const stopCt = () => { if (Cam.videoId === vid) Cam.stop(); q('.ctbox').classList.add('hidden'); q('.ctcam').textContent = 'Scan'; };
  const save = async (what) => {
    if (busy) return; busy = true;
    try {
      const r = l.free ? await post('tagBox', l.tag, { assets: A, typed: T0 }) : await post('lineBox', l.id, { assets: A, typed: T0 });
      if (r.moved.length) toast(r.moved.map(m => `${assetOf(m.id).code || m.id} moved out of ${m.from}`).join(' · '));
      else if (what) toast(what);
      stopCt(); await refresh(true); done();
      if (!$('sheet').classList.contains('hidden')) renderPackList();
    } catch (e) { busy = false; say(e.code === 'NETWORK' ? 'Needs signal.' : e.message); A = (l.assets || []).map(x => ({ id: x.id, qty: x.qty })); T0 = typedItems(l); }
  };
  const howMany = () => Math.max(1, Math.floor(Number(q('.ctn').value)) || 1);
  const addAsset = a => {
    if (A.some(x => x.id === a.id)) { say(`${a.code} is already in this box.`); return; }
    feedback('OK');
    A = A.concat([{ id: a.id, qty: a.kind === 'Counted' ? Math.min(howMany(), a.qty) : 1 }]);
    save(`${a.code} added`);
  };
  const matches = text => {
    const t = text.trim().toLowerCase(); if (t.length < 2) return [];
    return assets().filter(a => !A.some(x => x.id === a.id) && ((a.code || '').toLowerCase().indexOf(t) >= 0 || a.name.toLowerCase().indexOf(t) >= 0)).slice(0, 6);
  };
  const showSug = () => {
    const m = matches(q('.ctcode').value), box = q('.ctsug');
    box.innerHTML = m.map(a => `<button class="sugrow" data-pick="${esc(a.id)}"><span class="mono">${esc(a.code || '')}</span> ${esc(a.name)}${a.kind === 'Counted' ? ` <span class="sub">${a.qty} in total</span>` : ''}</button>`).join('');
    box.classList.toggle('hidden', !m.length);
    box.querySelectorAll('[data-pick]').forEach(b => b.onclick = () => addAsset(assets().find(a => a.id === b.dataset.pick)));
  };
  const addTyped = () => {
    const text = q('.ctcode').value.trim(); if (!text) return;
    const exact = assets().find(a => (a.code || '').toUpperCase() === text.toUpperCase());
    if (exact) { addAsset(exact); return; }
    if (/^[A-Z]{2,6}-\d{3,5}$/i.test(text)) { feedback('Refused'); say(`${text.toUpperCase()} is not in the asset register. To add it as a typed item, write a name instead.`); return; }
    const same = T0.findIndex(t => t.name.toLowerCase() === text.toLowerCase());
    if (same >= 0) { T0 = T0.map((t, k) => k === same ? { name: t.name, qty: t.qty + howMany() } : t); save(`${T0[same].name} now ×${T0[same].qty}`); return; }
    T0 = T0.concat([{ name: text, qty: howMany() }]);
    save(`${text} added`);
  };
  q('.ctcode').oninput = showSug;
  q('.ctcode').onkeydown = e => { if (e.key === 'Enter') addTyped(); };
  q('.ctgo').onclick = addTyped;
  q('.ctcam').onclick = () => {
    if (Cam.running && Cam.videoId === vid) { stopCt(); return; }
    q('.ctbox').classList.remove('hidden'); q('.ctcam').textContent = 'Stop';
    Cam.start(vid, vid + 'm', raw => {
      const code = normaliseCode(raw), a = assets().find(y => (y.code || '').toUpperCase() === code);
      if (!a) { feedback('Refused'); say(`${code} is not in the asset register.`); return; }
      addAsset(a);
    });
  };
  el.querySelectorAll('[data-arm]').forEach(b => b.onclick = () => { A = A.filter(x => x.id !== b.dataset.arm); save('Removed'); });
  el.querySelectorAll('[data-trm]').forEach(b => b.onclick = () => { T0 = T0.filter((t, i) => i !== Number(b.dataset.trm)); save('Removed'); });
  el.querySelectorAll('[data-aq]').forEach(i => i.onchange = () => {
    const n = Math.floor(Number(i.value));
    if (!(n >= 1 && n <= Number(i.max))) { say(`Choose 1 to ${i.max}.`); return; }
    A = A.map(x => x.id === i.dataset.aq ? { id: x.id, qty: n } : x); save();
  });
  el.querySelectorAll('[data-tq]').forEach(i => i.onchange = () => {
    const n = Math.floor(Number(i.value));
    if (!(n >= 1 && n <= 9999)) { say('Choose 1 or more.'); return; }
    T0 = T0.map((t, k) => k === Number(i.dataset.tq) ? { name: t.name, qty: n } : t); save();
  });
}

/** One labelled group of rows on a Look up card; empty rows are left out. */
function lkGroup(title, rows) {
  rows = rows.filter(r => r[1] !== '' && r[1] != null);
  if (!rows.length) return '';
  return `<div class="lkgrp">${esc(title)}</div><dl class="lkrows">${rows.map(r => `<dt>${esc(r[0])}</dt><dd>${esc(String(r[1]))}</dd>`).join('')}</dl>`;
}

/** Shows what a tag is, where it is now and where it should go next. */
function lookUp(code, again, into) {
  if (into) again = true;
  const tag = S.tags[code];
  if (!tag && isAssetCode(code)) { lookUpAsset(code); return; }
  const line = S.lineByTag[code] || Object.values(S.lines).filter(l => l.tag === code).sort((a, b) => b.checkedInAt - a.checkedInAt)[0];
  const el = into || $('result');
  if (!tag) { el.className = 'result Refused'; el.innerHTML = `<div class="head"><span class="code">${esc(code)}</span><span class="res">Unknown</span></div><div class="why">Not in the tag register.</div>`; feedback('Refused'); return; }
  if (!line || line.status !== 'Checked in') {
    el.className = 'result Refused';
    el.innerHTML = `<div class="head"><span class="code">${esc(code)}</span><span class="res">Not checked in</span></div>
      <div class="info">${esc((S.locs[codeSite(code)] || {}).name || codeSite(code))} tag · ${esc(tag.status)}</div>
      <div class="why">This tag is not on any item for this camp. Send the item to the QM counter.</div>
      ${(S.tagBoxes || {})[code] ? `<div class="info" style="margin-top:6px;white-space:pre-line"><b>Already listed for this box:</b>\n${esc(boxText(freeTagBox(code)))}</div>` : ''}`;
    feedback('Refused'); return;
  }
  const stg = lineStage(line);
  const st = S.states[code] || {};
  let next = '';
  if (stg[1] === 'in') {
    const lorries = Object.values(S.trips).filter(t => t.status === 'Open' && t.direction === 'Out' && t.route.indexOf(line.from) >= 0 && t.route.indexOf(line.to) > t.route.indexOf(line.from)).map(t => t.name);
    next = locName(line.from) === locName(line.to) ? `Load on a lorry going home to ${locName(line.returnTo)}` : `Load at ${locName(line.from)} onto ${lorries.length ? lorries.join(' or ') : 'a lorry'} to ${locName(line.to)}` + (lorries.length ? '' : ' (no open lorry goes there yet)');
  } else if (stg[1] === 'lorry') {
    const t = S.trips[st.onTrip] || {};
    next = t.direction === 'Home' ? `Unload at ${locName(line.returnTo)}` : `Unload at ${locName(line.to)}${line.zone ? ', ' + line.zone : ''}`;
  } else if (stg[1] === 'camp') next = `At camp. Going home, it goes back to ${locName(line.returnTo)}`;
  else if (stg[1] === 'home') next = st.unloadStop === line.returnTo ? 'Back where it belongs. Done.' : `Should be at ${locName(line.returnTo)}, not ${locName(st.unloadStop)}`;
  const since = (line.checkedInAt || 0) - 12 * 3600000;
  const trip = st.onTrip && (st.loadAt || 0) >= since ? S.trips[st.onTrip] : null;
  const box = [line.type && line.type !== 'Box/Bag' ? line.type : '', line.pieces > 1 ? line.pieces + ' pieces' : '1 piece', 'Size ' + line.size, line.long ? 'Long' : ''].filter(Boolean).join(' · ');
  el.className = 'result lk st-' + stg[1];
  el.innerHTML = `<div class="lkhead"><span class="tagchip big ${esc(codeSite(code))}">${esc(code)}</span><span class="pill">${esc(stg[0])}</span></div>
    <div class="lktitle">${line.photo ? `<div class="photo" data-photo="${esc(line.id)}">${thumbImg(line.id)}</div>` : ''}
      <div><div class="dept">${esc(line.dept)}${line.fragile ? ' <span class="frag">Fragile</span>' : ''}</div><div class="items">${esc(boxCount(line))}</div></div></div>
    ${line.issue ? `<div class="lkissue">⚠ ${esc(line.issue)}</div>` : ''}
    <div class="lknext"><span>Next step</span>${esc(next)}</div>
    ${lkGroup('Box', [['Pieces · size', box]])}
    ${lkGroup('Route', [['From', locName(line.from)], ['Goes to', locName(line.to) + (line.zone ? ' · ' + line.zone : '')], ['Returns to', locName(line.returnTo)]])}
    ${lkGroup('People and time', [['Packed by', line.by || ''], ['Checked in', [line.checkedInBy, dayTime(line.checkedInAt)].filter(Boolean).join(' · ')],
      ['On lorry', trip ? `${trip.name} · loaded at ${locName(st.loadStop)} · ${dayTime(st.loadAt)}` : ''],
      ['Unloaded', !trip && st.unloadAt && st.unloadAt >= since ? `${locName(st.unloadStop)} · ${dayTime(st.unloadAt)}` : '']])}
    ${lkContents(line)}
    ${canQM() ? `${lineEditForm(line, stg[1])}<div class="lk-hist"><div class="lkgrp">History</div><p class="sub" style="margin:4px 0 0">Loading…</p></div>
    <div class="lkact"><button class="btn sm lk-edit">Edit tag</button>${stg[1] === 'in' ? '<button class="btn sm lk-undo">Undo check-in</button>' : ''}</div>` : ''}`;
  const q = c => el.querySelector(c);
  if (canQM()) { loadLkHistory(code, el); wireLineEditForm(el, line, () => lookUp(code, true, into)); wireContents(el, line, () => lookUp(code, true, into)); }
  if (q('.lk-edit')) q('.lk-edit').onclick = () => { closeSheet(); T.sub = 'reg'; T.pendingEdit = code; openView('tags'); };
  if (q('.lk-undo')) q('.lk-undo').onclick = async () => { await undoCheckIn(line.id); if (!(S.lines[line.id] && S.lines[line.id].status === 'Checked in')) { if (into) closeSheet(); else { el.className = 'result'; el.innerHTML = ''; } } };
  wirePhotos(el);
  if (again) return;
  feedback('Repeat');
  S.recent.unshift({ id: uid(), code: code, action: 'Look', stop: '', trip: '', at: Date.now(), result: 'Repeat', reason: '', message: 'Looked up: ' + stg[0], sent: true });
  S.recent = S.recent.slice(0, 40); save(); renderRecent();
}

/* ---------- Photos at check-in ---------- */

const PHOTO = { thumbs: {}, pending: {} };
/** Only pictures sent as data URLs (JPEG, PNG, WebP) are ever put into the page. */
const isImg = s => /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(String(s || ''));
/** Shrinks a photo on the phone: about 1280 px wide for Drive, and a small thumbnail for lists. */
function shrinkImage(file, max, quality) {
  return new Promise((ok, bad) => {
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      ok(c.toDataURL('image/jpeg', quality));
    };
    img.onerror = () => bad(new Error('Could not read that photo.'));
    img.src = URL.createObjectURL(file);
  });
}
function setPhotoPreview(url) {
  $('dvPhotoPrev').innerHTML = url ? `<img src="${url}" style="width:100%;height:100%;object-fit:cover">` : 'No photo';
  $('dvPhotoRm').classList.toggle('hidden', !url);
}
$('dvPhoto').onchange = async () => {
  const f = $('dvPhoto').files[0];
  if (!f) return;
  try {
    const full = await shrinkImage(f, 1280, 0.72);
    const thumb = await shrinkImage(f, 160, 0.6);
    drop.photo = { full: full, thumb: thumb };
    setPhotoPreview(thumb);
  } catch (e) { toast(e.message); }
  $('dvPhoto').value = '';
};
$('dvPhotoRm').onclick = () => { drop.photo = null; setPhotoPreview(null); };
function thumbImg(lineId) {
  const t = PHOTO.thumbs[lineId];
  if (t && isImg(t)) return `<img src="${esc(t)}" alt="Photo">`;
  PHOTO.pending[lineId] = true;
  return `<span class="sub" data-thumb="${esc(lineId)}">Photo…</span>`;
}
let thumbTimer = 0;
/** Fetches waiting thumbnails, 100 per call, then shows them. */
async function fetchThumbs() {
  const all = Object.keys(PHOTO.pending), ids = all.slice(0, 100);
  PHOTO.pending = {}; all.slice(100).forEach(id => PHOTO.pending[id] = true);
  if (!ids.length) return;
  try {
    const r = await post('photoThumbs', ids);
    Object.assign(PHOTO.thumbs, r);
    document.querySelectorAll('[data-thumb]').forEach(s => { const t = PHOTO.thumbs[s.dataset.thumb]; if (t && isImg(t)) s.outerHTML = `<img src="${esc(t)}" alt="Photo">`; });
  } catch (e) { return; }
  if (all.length > 100) thumbTimer = setTimeout(fetchThumbs, 150);
}
/** Wires the photo buttons on screen and fetches their thumbnails. */
function wirePhotos(root) {
  root.querySelectorAll('[data-photo]').forEach(el => el.onclick = e => { e.stopPropagation(); showPhoto(el.dataset.photo); });
  clearTimeout(thumbTimer);
  thumbTimer = setTimeout(fetchThumbs, 150);
}
async function showPhoto(lineId) {
  const v = document.createElement('div'); v.className = 'viewer'; v.innerHTML = '<span style="color:#fff">Loading photo…</span>';
  v.onclick = () => v.remove(); document.body.appendChild(v);
  try {
    const url = await post('photo', lineId);
    v.innerHTML = isImg(url) ? `<img src="${esc(url)}" alt="Item photo">` : '<span style="color:#fff">That photo could not be shown.</span>';
  }
  catch (e) { v.innerHTML = `<span style="color:#fff">${esc(e.code === 'NETWORK' ? 'The photo needs signal.' : e.message)}</span>`; }
}

/* ---------- Department: upload a list ---------- */

const UP = { rows: [] };
$('dUpload').onclick = () => { $('upForm').classList.remove('hidden'); $('dUpload').classList.add('hidden'); $('upForm').scrollIntoView({ behavior: 'smooth' }); };
$('upCancel').onclick = () => { $('upForm').classList.add('hidden'); $('dUpload').classList.remove('hidden'); $('upPaste').value = ''; $('upPrev').innerHTML = ''; UP.rows = []; $('upSave').disabled = true; msg('upMsg', ''); };
$('upTpl').onclick = () => {
  const b = S.dboot, s = b.sites[0] || { name: 'Nomad', zones: ['QM Hut'] };
  const rows = [['Type (Box/Bag, Bundle, Loose item, Equipment)', 'Items', 'Pieces', 'Size (S/M/L/XL)', 'Going to', 'Zone', 'Fragile (yes/no)', 'Long over 2 m (yes/no)', 'Packed by', 'Note'],
    ['Box/Bag', '20 life jackets; 5 helmets', '2', 'L', s.name, s.zones[0] || '', 'no', 'no', 'Your name', ''],
    ['Bundle', '12 bamboo poles 3 m', '2', 'XL', s.name, s.zones[0] || '', 'no', 'yes', 'Your name', 'Tied in 2 bundles'],
    ['Equipment', 'Generator', '1', 'L', s.name, s.zones[1] || '', 'no', 'no', 'Your name', 'Fuel emptied']];
  const csv = rows.map(r => r.map(c => /[",\n]/.test(c) ? '"' + c.replace(/"/g, '""') + '"' : c).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv' }));
  a.download = 'WWSC packing list - ' + b.dept + '.csv';
  document.body.appendChild(a); a.click(); a.remove();
  msg('upMsg', `Places: ${b.sites.map(x => x.name + ' (zones: ' + x.zones.join(', ') + ')').join('; ')}.`, true);
};
/** Reads CSV or tab-separated text, including cells in quotes that hold commas or new lines. */
function parseTable(text) {
  text = String(text || '').replace(/^﻿/, '');
  const first = text.split(/\r?\n/)[0] || '';
  const sep = first.indexOf('\t') >= 0 ? '\t' : (first.split(';').length > first.split(',').length ? ';' : ',');
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"' && cell === '') q = true;
    else if (ch === sep) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(c => String(c).trim()));
}
const UP_COLS = { type: /^type/i, long: /^long/i, items: /^(items?|contents?|what)/i, pieces: /^(pieces?|pcs|qty|quantity)/i, size: /^size/i, to: /^(going|to|site|destination|camp)/i, zone: /^zone/i, fragile: /^fragile/i, by: /^(packed|by|name|pic)/i, note: /^(note|remark|comment)/i };
/** Turns spreadsheet rows into boxes, matching the template columns, and marks problems. */
function readUpload(table) {
  if (!table.length) return [];
  let map = {};
  table[0].forEach((h, i) => { Object.keys(UP_COLS).forEach(k => { if (map[k] === undefined && UP_COLS[k].test(String(h).trim())) map[k] = i; }); });
  let body = table.slice(1);
  if (map.items === undefined) { map = { type: 0, items: 1, pieces: 2, size: 3, to: 4, zone: 5, fragile: 6, long: 7, by: 8, note: 9 }; body = table; }
  const sites = S.dboot.sites;
  return body.map(r => {
    const g = k => map[k] === undefined ? '' : String(r[map[k]] == null ? '' : r[map[k]]).trim();
    const toRaw = g('to');
    const site = sites.find(s => s.id.toLowerCase() === toRaw.toLowerCase() || s.name.toLowerCase() === toRaw.toLowerCase());
    const zoneRaw = g('zone');
    const zone = site ? (site.zones.find(z => z.toLowerCase() === zoneRaw.toLowerCase()) || '') : '';
    const sizeRaw = g('size').toUpperCase();
    const box = {
      items: g('items').split(/\s*[;|]\s*|\n/).map(s => s.trim()).filter(Boolean).join('\n'),
      pieces: Math.max(1, parseInt(g('pieces'), 10) || 1), size: ['S', 'M', 'L', 'XL'].indexOf(sizeRaw) >= 0 ? sizeRaw : 'M',
      to: site ? site.id : '', zone: zone, fragile: /^(y|yes|true|1|x|✓)$/i.test(g('fragile')), by: g('by'), note: g('note'),
      type: TYPE_NAMES.find(t => t.toLowerCase().replace(/\W/g, '') === g('type').toLowerCase().replace(/\W/g, '') || t.toLowerCase().split(/\W/)[0] === g('type').toLowerCase().split(/\W/)[0]) || 'Box/Bag',
      long: /^(y|yes|true|1|x|✓)$/i.test(g('long'))
    };
    const problems = [];
    if (!box.items) problems.push('no items');
    if (!site) problems.push(toRaw ? `"${toRaw}" is not a camp site` : 'where is it going?');
    const warn = zoneRaw && !zone ? `zone "${zoneRaw}" not found, left blank` : (sizeRaw && sizeRaw !== box.size ? `size "${sizeRaw}" read as M` : '');
    return { box: box, problems: problems, warn: warn };
  });
}
function showUpload(rows) {
  UP.rows = rows;
  const bad = rows.filter(r => r.problems.length).length;
  $('upPrev').innerHTML = rows.length ? `<p class="${bad ? '' : 'muted'}" style="margin:10px 0 0">${rows.length} item${rows.length > 1 ? 's' : ''} found${bad ? `, <b style="color:var(--bad)">${bad} to fix</b> (edit the spreadsheet and paste again)` : ''}.</p>
    <div style="overflow-x:auto"><table class="uptable"><tr><th>#</th><th>Items</th><th>Pcs</th><th>Size</th><th>To</th><th>Zone</th><th></th></tr>
    ${rows.map((r, i) => `<tr><td>${i + 1}</td><td class="it">${r.box.type !== 'Box/Bag' ? `<b>${esc(r.box.type)}</b>${r.box.long ? ' · long' : ''}\n` : ''}${esc(r.box.items)}</td><td>${r.box.pieces}</td><td>${r.box.size}</td><td>${esc(locName(r.box.to) || '')}</td><td>${esc(r.box.zone)}</td>
      <td class="${r.problems.length ? 'bad' : 'sub'}">${esc(r.problems.join('; ') || r.warn || (r.box.fragile ? 'Fragile' : ''))}</td></tr>`).join('')}</table></div>` : '<p class="muted">Nothing found to upload.</p>';
  $('upSave').disabled = !rows.length || !!bad;
  $('upSave').textContent = rows.length ? `Save all ${rows.length}` : 'Save all';
}
$('upPaste').oninput = () => showUpload(readUpload(parseTable($('upPaste').value)));
$('upFile').onchange = async () => {
  const f = $('upFile').files[0]; if (!f) return;
  msg('upMsg', '');
  try {
    let text;
    if (/\.xlsx?$/i.test(f.name)) {
      await loadScript('xlsx.mini.min.js', 'XLSX');
      const wb = XLSX.read(await f.arrayBuffer(), { type: 'array' });
      text = XLSX.utils.sheet_to_csv(wb.Sheets[wb.SheetNames[0]]);
    } else text = await f.text();
    $('upPaste').value = text;
    showUpload(readUpload(parseTable(text)));
  } catch (e) { msg('upMsg', 'Could not read that file: ' + e.message); }
  $('upFile').value = '';
};
function loadScript(src, globalName) {
  if (window[globalName]) return Promise.resolve();
  return new Promise((ok, bad) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => bad(new Error('needs signal the first time')); document.head.appendChild(s); });
}
$('upSave').onclick = async () => {
  const b = $('upSave'); b.disabled = true; b.textContent = 'Saving…';
  try {
    const r = await post('saveBoxes', UP.rows.map(x => x.box));
    $('upCancel').click(); await deptRefresh(); toast(`${r.added} items saved. Bring them to the QM counter.`);
  } catch (e) { msg('upMsg', e.message); b.disabled = false; b.textContent = 'Save all'; }
};

/* ---------- Tags: create, print, register, back stickers ---------- */

const T = { settings: null, tags: [], site: '', size: 'A', sub: 'create', queue: LS.get('printQueue', []), sel: new Set(), editing: '', loaded: false };
const tagByCode = c => T.tags.find(t => t.Tag_Code === c);
async function openTags() {
  try {
    T.settings = await post('getSettings');
    T.tags = await post('listTags');
    T.loaded = true;
  } catch (e) { toast(e.message); return; }
  if (!T.site || !T.settings.sites.some(s => s.prefix === T.site)) T.site = (T.settings.sites[0] || {}).prefix || '';
  renderTags();
  if (T.pendingEdit) { const c = T.pendingEdit; T.pendingEdit = ''; openTagEdit(c); placeTagEdit(c, true); }
}
function saveQueue() { LS.set('printQueue', T.queue); }
function renderTags() {
  document.querySelectorAll('#tgTabs [data-t]').forEach(b => b.classList.toggle('on', b.dataset.t === T.sub));
  ['create', 'queue', 'reg', 'back'].forEach(k => $({ create: 'tgCreate', queue: 'tgQueue', reg: 'tgReg', back: 'tgBack' }[k]).classList.toggle('hidden', k !== T.sub));
  $('tgQBadge').textContent = T.queue.length; $('tgQBadge').classList.toggle('hidden', !T.queue.length);
  if (!T.loaded) return;
  if (T.sub === 'create') renderCreate();
  if (T.sub === 'queue') renderQueue();
  if (T.sub === 'reg') renderReg();
  if (T.sub === 'back') renderBack();
}
document.querySelectorAll('#tgTabs [data-t]').forEach(b => b.onclick = () => { stopTagCam(); T.sub = b.dataset.t; renderTags(); });

function renderCreate() {
  $('tgSite').innerHTML = T.settings.sites.map(s => `<button class="opt ${s.prefix === T.site ? 'on' : ''}" data-site="${esc(s.prefix)}"><span class="tagchip ${esc(s.prefix)}" style="margin-right:6px">${esc(s.prefix)}</span><b>${esc(s.name)}</b><small>${esc(s.colour)} tags · ${esc(s.prefix)}-0001, ${esc(s.prefix)}-0002…</small></button>`).join('');
  $('tgSite').querySelectorAll('[data-site]').forEach(b => b.onclick = () => { T.site = b.dataset.site; renderCreate(); });
  document.querySelectorAll('#tgSize [data-size]').forEach(b => b.classList.toggle('on', b.dataset.size === T.size));
  updateCreate();
}
document.querySelectorAll('#tgSize [data-size]').forEach(b => b.onclick = () => { T.size = b.dataset.size; renderCreate(); });
function updateCreate() {
  const n = Math.floor(+$('tgQty').value) || 0;
  const max = T.settings ? T.settings.maxBatch : 200;
  $('tgCreateBtn').textContent = `Create ${n} tag${n === 1 ? '' : 's'}`;
  $('tgCreateBtn').disabled = !T.site || n < 1 || n > max;
  let hi = 0; T.tags.forEach(t => { const m = String(t.Tag_Code).match(new RegExp('^' + T.site + '-(\\d+)$')); if (m) hi = Math.max(hi, +m[1]); });
  $('tgHint').textContent = n > max ? `At most ${max} at a time.` : T.site ? `The next code will be about ${T.site}-${String(hi + 1).padStart(4, '0')}. Codes are never reused.` : '';
}
$('tgQty').oninput = updateCreate;
$('tgCreateBtn').onclick = async () => {
  const b = $('tgCreateBtn'); b.disabled = true; b.textContent = 'Creating…'; msg('tgMsg', ''); $('tgNew').innerHTML = '';
  try {
    const codes = await post('createTags', { site: T.site, size: T.size, qty: +$('tgQty').value, note: $('tgNote').value });
    T.tags = await post('listTags');
    const range = codes.length > 1 ? codes[0] + ' to ' + codes[codes.length - 1] : codes[0];
    $('tgMsg').innerHTML = `<div class="msg ok">Saved ${codes.length} tag${codes.length > 1 ? 's' : ''} to the Sheet: <b class="mono">${esc(range)}</b></div>
      <div class="row" style="margin-top:8px"><button class="btn primary" id="tgPrintNew">Print these now</button><button class="btn" id="tgQueueNew">Add to print queue</button></div>`;
    $('tgPrintNew').onclick = () => printCodes(codes);
    $('tgQueueNew').onclick = () => { addToQueue(codes); $('tgQueueNew').disabled = true; $('tgQueueNew').textContent = 'Added'; };
    codes.slice(0, 4).forEach(c => $('tgNew').appendChild(sticker(c)));
    if (codes.length > 4) $('tgNew').insertAdjacentHTML('beforeend', `<p class="muted">…and ${codes.length - 4} more</p>`);
    $('tgNote').value = '';
    if (S.boot) refresh(true);
  } catch (e) { msg('tgMsg', e.message); }
  updateCreate();
};

function addToQueue(codes) { codes.forEach(c => { if (T.queue.indexOf(c) < 0) T.queue.push(c); }); saveQueue(); renderTags(); toast(codes.length + ' added to the print queue.'); }
function renderQueue() {
  const by = { A: [], B: [] };
  T.queue.forEach(c => { const t = tagByCode(c); if (t) by[t.Tag_Size === 'B' ? 'B' : 'A'].push(c); });
  if (!T.queue.length) { $('tgQueue').innerHTML = '<div class="card"><h2>Print queue</h2><p class="muted">Nothing waiting. Create tags, or choose tags in the register to reprint.</p></div>'; return; }
  $('tgQueue').innerHTML = ['A', 'B'].filter(z => by[z].length).map(z => `<div class="card">
      <h2>Tag ${z} · ${by[z].length} sticker${by[z].length > 1 ? 's' : ''}</h2>
      <p class="muted" style="margin-top:-6px">Load the ${z === 'A' ? '50 mm DK-22223' : '29 mm DK-22210'} roll. In the print window choose the QL-800, paper ${z === 'A' ? '50 × 65' : '29 × 45'} mm, scale 100%.</p>
      <div class="row"><button class="btn primary" data-print="${z}">Print Tag ${z}</button><button class="btn" data-mark="${z}">Mark printed</button><button class="btn" data-clear="${z}">Remove</button></div>
      <div class="preview" id="qp${z}"></div></div>`).join('') + '<div id="tgQMsg"></div>';
  ['A', 'B'].forEach(z => { const p = $('qp' + z); if (!p) return; by[z].slice(0, 8).forEach(c => p.appendChild(sticker(c))); if (by[z].length > 8) p.insertAdjacentHTML('beforeend', `<p class="muted">…and ${by[z].length - 8} more</p>`); });
  $('tgQueue').querySelectorAll('[data-print]').forEach(b => b.onclick = () => printCodes(by[b.dataset.print], true));
  $('tgQueue').querySelectorAll('[data-mark]').forEach(b => b.onclick = () => markDone(by[b.dataset.mark]));
  $('tgQueue').querySelectorAll('[data-clear]').forEach(b => b.onclick = () => { T.queue = T.queue.filter(c => by[b.dataset.clear].indexOf(c) < 0); saveQueue(); renderTags(); });
}
async function markDone(codes) {
  try {
    const n = await post('markPrinted', codes);
    T.queue = T.queue.filter(c => codes.indexOf(c) < 0); saveQueue();
    T.tags = await post('listTags'); renderTags(); toast(`Marked ${n} as printed.`);
  } catch (e) { toast(e.message); }
}

function regFiltered() {
  const q = $('tgQ').value.trim().toLowerCase(), site = $('tgFSite').value, size = $('tgFSize').value, st = $('tgFStatus').value, unp = $('tgFUnp').checked, dept = $('tgFDept').value;
  const onBox = S.lineByTag || {};
  return T.tags.filter(t => (!site || t.Site === site) && (!size || t.Tag_Size === size) && (!st || t.Status === st) && (!unp || !t.Printed_At) &&
    (!dept || (dept === '-' ? !onBox[t.Tag_Code] : onBox[t.Tag_Code] && onBox[t.Tag_Code].dept === dept)) &&
    (!q || [t.Tag_Code, t.Note, t.Asset_ID].join(' ').toLowerCase().indexOf(q) >= 0)).slice().reverse();
}
function renderReg() {
  if (!$('tgFSite').options.length || $('tgFSite').options.length === 1) {
    $('tgFSite').innerHTML = '<option value="">All sites</option>' + T.settings.sites.map(s => `<option>${esc(s.name)}</option>`).join('');
    $('tgFStatus').innerHTML = '<option value="">All statuses</option>' + T.settings.statuses.map(s => `<option>${esc(s)}</option>`).join('');
    $('tgFDept').innerHTML = '<option value="">Any department</option><option value="-">Free: not on an item</option>' + ((S.boot && S.boot.depts) || []).map(d => `<option>${esc(d)}</option>`).join('');
    $('teStatus').innerHTML = T.settings.statuses.map(s => `<option>${esc(s)}</option>`).join('');
  }
  // The editor lives inside the row being edited: park it before the list is rebuilt, put it back after.
  $('tgReg').appendChild($('tgEdit'));
  let rows = regFiltered();
  const q = $('tgQ').value.trim();
  const num = t => +(String(t.Tag_Code).split('-')[1] || -1);
  if (/^\d{1,4}$/.test(q)) {   // a bare number finds that number: 45 → NMD-0045 and MRN-0045 (not 0145)
    const hits = rows.filter(t => num(t) === +q);
    if (hits.length) rows = hits;
  }
  // Blocks of 100 (0001–0100, 0101–0200, …), counted after the other filters. Tap one to show only that block.
  const blocks = {};
  rows.forEach(t => { const n = num(t); if (n > 0) { const b = Math.floor((n - 1) / 100); blocks[b] = (blocks[b] || 0) + 1; } });
  const keys = Object.keys(blocks).map(Number).sort((a, b) => a - b);
  if (T.block != null && !(T.block in blocks)) T.block = null;
  const pad = n => String(n).padStart(4, '0');
  $('tgBlocks').innerHTML = keys.length > 1 || T.block != null ? keys.map(b => `<button class="blk${T.block === b ? ' on' : ''}" data-blk="${b}">${pad(b * 100 + 1)}–${pad(b * 100 + 100)} <small>${blocks[b]}</small></button>`).join('') : '';
  $('tgBlocks').querySelectorAll('[data-blk]').forEach(b => b.onclick = () => { const k = +b.dataset.blk; T.block = T.block === k ? null : k; T.limit = 100; renderReg(); });
  if (T.block != null) rows = rows.filter(t => Math.floor((num(t) - 1) / 100) === T.block).sort((a, b) => num(a) - num(b) || String(a.Tag_Code).localeCompare(String(b.Tag_Code)));
  const onBox = S.lineByTag || {};
  T.limit = T.limit || 50;
  const shown = rows.slice(0, T.limit);
  $('tgCount').textContent = rows.length > shown.length ? `Showing ${shown.length} of ${rows.length} (${T.tags.length} tags)` : `${rows.length} of ${T.tags.length}`;
  $('tgMore').classList.toggle('hidden', rows.length <= shown.length);
  $('tgMore').textContent = `Show ${Math.min(50, rows.length - shown.length)} more`;
  $('tgList').innerHTML = shown.map(t => `<li data-code="${esc(t.Tag_Code)}"><input type="checkbox" ${T.sel.has(t.Tag_Code) ? 'checked' : ''}>
    <span class="grow"><span class="tagchip ${esc(codeSite(t.Tag_Code))}">${esc(t.Tag_Code)}</span> <span class="sub">Tag ${esc(t.Tag_Size)}</span>${t.Status !== 'Active' ? `<span class="pilltag warn">${esc(t.Status)}</span>` : ''}${onBox[t.Tag_Code] ? `<span class="pilltag">on ${esc(onBox[t.Tag_Code].dept)}'s item</span>` : ''}
    <div class="sub">${t.Printed_At ? 'Printed ' + esc(t.Printed_At) + (t.Print_Count > 1 ? ' (×' + esc(t.Print_Count) + ')' : '') : '<b style="color:var(--flag)">Not printed</b>'}${t.Note ? ' · ' + esc(t.Note) : ''}</div></span></li>`).join('') || '<li class="muted">No tags match.</li>';
  $('tgList').querySelectorAll('li[data-code]').forEach(li => {
    const c = li.dataset.code;
    li.querySelector('input').onclick = e => { e.stopPropagation(); e.target.checked ? T.sel.add(c) : T.sel.delete(c); updSel(); };
    li.onclick = e => {
      if (e.target.closest('#tgEdit')) return;   // clicks inside the editor
      const now = Date.now();   // the 2nd click of a double-click on the same row would close it again
      if (T.lastTap && T.lastTap.c === c && now - T.lastTap.t < 450) return;
      T.lastTap = { c: c, t: now };
      if (T.editing === c && !$('tgEdit').classList.contains('hidden')) closeTagEdit(); else openTagEdit(c);
    };
  });
  updSel();
  if (T.editing && !$('tgEdit').classList.contains('hidden')) placeTagEdit(T.editing, false);
}
/** Puts the editor under the tag's row; false if that row is not on screen. */
function placeTagEdit(code, scroll) {
  const li = Array.from($('tgList').querySelectorAll('li[data-code]')).find(x => x.dataset.code === code);
  $('tgList').querySelectorAll('li.editing').forEach(x => x.classList.remove('editing'));
  if (!li) return false;
  li.classList.add('editing'); li.appendChild($('tgEdit'));
  if (scroll) li.scrollIntoView({ behavior: 'smooth', block: 'start' });
  return true;
}
function closeTagEdit() {
  $('tgEdit').classList.add('hidden'); T.editing = '';
  $('tgList').querySelectorAll('li.editing').forEach(x => x.classList.remove('editing'));
  $('tgReg').appendChild($('tgEdit'));
}
$('tgMore').onclick = () => { T.limit = (T.limit || 50) + 50; renderReg(); };
$('tgQ').onkeydown = e => {
  if (e.key !== 'Enter') return;
  const first = $('tgList').querySelector('li[data-code]');
  if (first) { $('tgQ').blur(); openTagEdit(first.dataset.code); }
};
$('tgScan').onclick = () => {
  if (Cam.running && Cam.videoId === 'video6') { stopTagCam(); return; }
  $('tgCamBox').classList.remove('hidden'); $('tgScan').textContent = 'Stop';
  Cam.start('video6', 'camMsg6', raw => {
    const code = normaliseCode(raw);
    if (!tagByCode(code)) { feedback('Refused'); toast(`${code} is not in the tag register.`); return; }
    feedback('OK'); stopTagCam();
    $('tgQ').value = code; T.limit = 50; renderReg(); openTagEdit(code);
  });
};
function stopTagCam() { if (Cam.videoId === 'video6') Cam.stop(); $('tgCamBox').classList.add('hidden'); $('tgScan').textContent = 'Scan'; }
function updSel() { $('tgSelNone').classList.toggle('hidden', !T.sel.size); $('tgQueueSel').disabled = !T.sel.size; $('tgQueueSel').textContent = T.sel.size ? `Add ${T.sel.size} to print queue` : 'Add to print queue'; }
['tgQ', 'tgFSite', 'tgFSize', 'tgFStatus', 'tgFUnp', 'tgFDept'].forEach(id => { $(id).oninput = $(id).onchange = () => { T.limit = 50; renderReg(); }; });
$('tgSelAll').onclick = () => { regFiltered().forEach(t => T.sel.add(t.Tag_Code)); renderReg(); };
$('tgSelNone').onclick = () => { T.sel.clear(); renderReg(); };
$('tgQueueSel').onclick = () => { addToQueue(Array.from(T.sel)); T.sel.clear(); renderReg(); };
function openTagEdit(code) {
  const t = tagByCode(code); if (!t) return;
  if (!$('tgList').querySelector(`li[data-code="${code}"]`)) { $('tgQ').value = code; T.limit = 50; renderReg(); }   // not on screen: show it
  T.editing = code; $('tgEdit').classList.remove('hidden'); msg('teMsg', '');
  $('teCode').textContent = code; $('teStatus').value = t.Status; $('teAsset').value = t.Asset_ID || ''; $('teNote').value = t.Note || '';
  $('teMeta').textContent = `${t.Site} · Tag ${t.Tag_Size} · created ${t.Created_At}${t.Created_By ? ' by ' + t.Created_By : ''}`;
  const l = (S.lineByTag || {})[code];
  $('teBox').innerHTML = l ? `<div class="card" style="background:#f7fafb;margin:10px 0 0">
      <b>On ${esc(l.dept)}'s item</b> <span class="sub">· ${esc(lineStage(l)[0])}</span>
      <div class="items" style="white-space:pre-line;margin:4px 0">${esc(boxText(l))}</div><div class="sub">${esc(boxMeta(l))}</div>
      ${l.issue ? `<div class="sub" style="color:var(--flag);margin-top:4px">${esc(l.issue)}</div>` : ''}
      <details class="addbox"><summary>Update details</summary>${tagItemForm(code, l, false)}</details>
      <div class="tecontents">${lkContents(l)}</div>
      <p class="muted" style="margin:12px 0 6px"><b>Tag handed back to QM?</b> Free it so it can be used again:</p>
      <div style="display:flex;flex-direction:column;gap:6px">
        <button class="btn sm" data-rel="done">Item finished: keep its history, free the tag</button>
        <button class="btn sm" data-rel="retag">Item still going: it needs a new tag</button>
        <button class="btn sm" data-rel="remove" style="color:var(--bad)">Item not going: take it off the list</button>
      </div></div>`
    : `<p class="muted" style="margin-top:10px">Free: not on any item this camp. You can list what's inside the box now: it moves onto the box when it's checked in, and comes back to this tag when the box is released.</p>
      ${canQM() && (t.Status || 'Active') !== 'Retired' ? `<div class="tecontents">${lkContents(freeTagBox(code))}</div>` : ''}
      ${packingOn() ? `<details class="addbox"><summary>Given out without check-in? Record what it's on</summary>
        <p class="muted" style="margin:6px 0 0">For a tag handed out at the last minute. The item goes on the packing list as checked in, marked <b>not inspected at QM</b>, so it can be scanned onto the lorry and shows in the reports.</p>
        ${tagItemForm(code, null, true)}</details>` : ''}`;
  wireTagItemForm(code, l);
  if ($('teBox').querySelector('.tecontents')) wireContents($('teBox').querySelector('.tecontents'), l || freeTagBox(code), () => openTagEdit(code));
  $('teBox').querySelectorAll('[data-rel]').forEach(b => b.onclick = async () => {
    const what = { done: 'mark the item finished', retag: 'send the item back to Waiting for a new tag', remove: 'take the item off the packing list' }[b.dataset.rel];
    if (!await ask(`Free ${code} and ${what}?`)) return;
    try {
      await post('releaseTag', code, b.dataset.rel);
      await refresh(true); renderReg(); openTagEdit(code); msg('teMsg', code + ' is free again.', true);
    } catch (e) { msg('teMsg', e.message); }
  });
  placeTagEdit(code, true);
}
/** The item form inside the tag editor: to record a tag given out without check-in, or to update an item's details. */
function tagItemForm(code, l, isNew) {
  const site = codeSite(code), st = ((S.boot && S.boot.sites) || []).find(x => x.id === site) || { zones: [] };
  const depts = (S.boot && S.boot.depts) || [];
  const opt = (v, cur) => `<option ${v === cur ? 'selected' : ''}>${esc(v)}</option>`;
  const places = counterPlaces(), stores = places.filter(p => p.kind === 'Storeroom');
  const at = S.counterAt && S.locs[S.counterAt] ? S.counterAt : (stores[0] || {}).id;
  return `<div style="margin-top:8px">
    <div class="row">
      <div><label class="f" for="tiDept">Department</label><select id="tiDept">${(isNew ? '<option value="">Choose…</option>' : '') + depts.map(d => opt(d, l ? l.dept : '')).join('')}</select></div>
      <div><label class="f" for="tiType">Type</label><select id="tiType">${TYPE_NAMES.map(t => opt(t, l ? l.type : 'Box/Bag')).join('')}</select></div>
    </div>
    ${isNew ? `<label class="f" for="tiItems">What is it, or what's inside</label><textarea id="tiItems" rows="2" maxlength="1000" placeholder="e.g. 12 bamboo poles, 3 m"></textarea>` : ''}
    <div class="row">
      <div style="flex:0 0 30%"><label class="f" for="tiPieces">Pieces</label><input id="tiPieces" type="number" min="1" max="99" value="${l ? l.pieces : 1}"></div>
      <div><label class="f" for="tiZone">Drop-off zone at ${esc(st.name || site)}</label><select id="tiZone"><option value="">Not set</option>${st.zones.map(z => opt(z, l ? l.zone : '')).join('')}</select></div>
    </div>
    ${isNew ? `<div class="row">
      <div><label class="f" for="tiFrom">Given out at</label><select id="tiFrom">${places.map(p => `<option value="${esc(p.id)}" ${p.id === at ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></div>
      <div><label class="f" for="tiBack">Goes back to</label><select id="tiBack">${stores.map(p => `<option value="${esc(p.id)}" ${p.id === at ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></div>
    </div>` : ''}
    <label class="f" for="tiNote">Note (optional)</label><input id="tiNote" maxlength="200" value="${esc(l ? l.note.replace(/(^| · )Updated by [^·]*$/, '') : '')}" placeholder="${isNew ? 'e.g. Given to Daniel at the gate' : ''}">
    <button class="btn primary" id="tiSave" style="margin-top:10px">${isNew ? 'Record it' : 'Save changes'}</button>
  </div>`;
}
function wireTagItemForm(code, l) {
  if (!$('tiSave')) return;
  $('tiSave').onclick = async () => {
    const v = { dept: $('tiDept').value, items: $('tiItems') ? $('tiItems').value.trim() : l.items, type: $('tiType').value, pieces: $('tiPieces').value,
      to: codeSite(code), zone: $('tiZone').value, note: $('tiNote').value.trim(), size: l ? l.size : 'M', fragile: l ? l.fragile : false, long: l ? l.long : false };
    if (!v.dept) { msg('teMsg', 'Choose the department.'); return; }
    if (!v.items && !l) { msg('teMsg', 'Write what the item is.'); return; }
    const b = $('tiSave'); b.disabled = true;
    try {
      if (l) await post('updateLine', l.id, v);
      else await post('checkIn', Object.assign(v, { tag: code, from: $('tiFrom').value, returnTo: $('tiBack').value, checks: [], by: S.auth.name, note: '', quick: true, issue: v.note }));
      await refresh(true); renderReg(); openTagEdit(code);
      msg('teMsg', l ? 'Updated.' : `${code} is now on ${v.dept}'s item, checked in as not inspected.`, true);
    } catch (e) { b.disabled = false; msg('teMsg', e.code === 'NETWORK' ? 'This needs signal.' : e.message); }
  };
}
$('teClose').onclick = closeTagEdit;
$('teQueue').onclick = () => addToQueue([T.editing]);
$('teSave').onclick = async () => {
  try {
    await post('updateTag', T.editing, { Status: $('teStatus').value, Asset_ID: $('teAsset').value, Note: $('teNote').value });
    T.tags = await post('listTags'); renderReg(); msg('teMsg', 'Saved.', true);
    if (S.boot) refresh(true);
  } catch (e) { msg('teMsg', e.message); }
};

function renderBack() {
  const keep = $('bkSite').value;
  $('bkSite').innerHTML = T.settings.sites.map(s => `<option value="${esc(s.prefix)}">${esc(s.name)}</option>`).join('');
  if (keep) $('bkSite').value = keep;
  const d = $('bkDept').value;
  $('bkDept').innerHTML = '<option value="">Leave blank: write it by hand</option>' + ((S.boot && S.boot.depts) || []).map(x => `<option>${esc(x)}</option>`).join('');
  $('bkDept').value = d;
  $('bkPrev').innerHTML = ''; $('bkPrev').appendChild(backSticker($('bkSite').value, $('bkSize').value, $('bkDept').value));
}
$('bkSite').onchange = renderBack; $('bkSize').onchange = renderBack; $('bkDept').onchange = renderBack;
$('bkPrint').onclick = () => {
  const n = Math.floor(+$('bkQty').value) || 0;
  if (n < 1 || n > 200) { msg('bkMsg', 'Choose between 1 and 200.'); return; }
  msg('bkMsg', '');
  setPage($('bkSize').value);
  const area = $('print-area'); area.innerHTML = '';
  for (let i = 0; i < n; i++) area.appendChild(backSticker($('bkSite').value, $('bkSize').value, $('bkDept').value));
  setTimeout(() => window.print(), 300);
};

/* Sticker drawing and printing */
function stickerTitle(siteName, size, back) {
  const name = String(siteName || '').toUpperCase();
  const width = size === 'A' ? 44 : 25;
  const base = back ? (size === 'A' ? 3.6 : 2.6) : (size === 'A' ? 5.4 : 3.2);
  const fs = Math.min(base, width / ((name.length + 5) * 0.8));
  return `<div class="ttl" style="font-size:${fs.toFixed(2)}mm">WWSC <b>${esc(name)}</b></div>`;
}
function sticker(code) {
  const t = tagByCode(code) || { Tag_Code: code, Tag_Size: 'A', Site: (S.locs[codeSite(code)] || {}).name || codeSite(code) };
  const size = t.Tag_Size === 'B' ? 'B' : 'A';
  const el = document.createElement('div');
  el.className = 'stk stk-' + size;
  // Front: the WWSC brand on top, then the QR, then the site name, then the code.
  const site = String(t.Site || '').toUpperCase(), width = size === 'A' ? 44 : 25;
  const fs = Math.min(size === 'A' ? 6 : 3.6, width / (Math.max(site.length, 3) * 0.72));
  el.innerHTML = `<div class="brand">WWSC</div><div class="qr"></div><div class="site" style="font-size:${fs.toFixed(2)}mm">${esc(site)}</div><div class="cd">${esc(code)}</div>`;
  const q = el.querySelector('.qr');
  if (window.QRCode) new QRCode(q, { text: code, width: 256, height: 256, correctLevel: QRCode.CorrectLevel.M });
  return el;
}
function backSticker(prefix, size, dept) {
  const s = (T.settings ? T.settings.sites : []).find(x => x.prefix === prefix) || { name: prefix, zones: [] };
  const el = document.createElement('div');
  el.className = `stk bk stk-${size} bk-${size}`;
  const zones = s.zones.length ? s.zones : ['________________'];
  const lines = Math.max(1, (size === 'A' ? 4 : 3) - Math.max(0, zones.length - 3));
  el.innerHTML = `${stickerTitle(s.name, size, true)}
    <div class="fld"><span class="lbl">Dept</span>${dept ? `<span class="dv">${esc(dept)}</span>` : '<span class="ln"></span>'}</div>
    <div class="zones"><span class="lbl">Zone</span>${zones.map(z => `<span class="z"><span class="bx"></span>${esc(z)}</span>`).join('')}</div>
    <div class="items"><div class="fld"><span class="lbl">Item</span><span class="ln"></span></div>${'<span class="ln"></span>'.repeat(lines - 1)}</div>`;
  return el;
}
function setPage(z) { $('page-size').textContent = '@page{size:' + ({ A: '50mm 65mm', C: '29mm 62mm', T: '29mm 38mm' }[z] || '29mm 45mm') + ';margin:0}'; }
/** Prints one size at a time, since Tag A and Tag B use different rolls. */
function printCodes(codes, fromQueue) {
  const sizes = Array.from(new Set(codes.map(c => (tagByCode(c) || {}).Tag_Size === 'B' ? 'B' : 'A')));
  if (sizes.length > 1) { toast('Print Tag A and Tag B separately: they use different rolls.'); return; }
  setPage(sizes[0] || 'A');
  const area = $('print-area'); area.innerHTML = '';
  codes.forEach(c => area.appendChild(sticker(c)));
  setTimeout(() => {
    window.print();
    if (!fromQueue) addToQueue(codes);
    setTimeout(async () => { if (await ask(`Did all ${codes.length} sticker${codes.length > 1 ? 's' : ''} print correctly?\n\nOK records them as printed in the Sheet.`)) markDone(codes); }, 500);
  }, 300);
}

/* ---------- Assets: the register, tagging and moving (QM team) ---------- */

const A = { tab: 'list', edit: null, photo: null, link: '', tagFor: '', imp: [], loading: false };
const assets = () => (S.boot && S.boot.assets) || [];
const assetById = id => assets().find(a => a.id === id);
const assetByCode = code => code ? assets().find(a => a.code === code) : null;
const assetPrefixes = () => (S.boot && S.boot.assetPrefixes) || {};
const deptOfPrefix = p => { const m = assetPrefixes(); return Object.keys(m).find(k => m[k] === p) || ''; };
function isAssetCode(code) { const m = String(code || '').match(/^([A-Z]{2,5})-\d{4}$/); return !!(m && deptOfPrefix(m[1])); }
const placeName = id => id ? ((S.locs[id] || {}).name || id) : 'Place not set';
const ASSET_CONDS = ['OK', 'Needs repair', 'Broken', 'Missing', 'Retired'];
function setAssets(list, prefixes) {
  if (!S.boot) return;
  S.boot.assets = list || [];
  if (prefixes) S.boot.assetPrefixes = prefixes;
  saveBoot();
}
/**
 * Asks a question in the page (instead of the browser's pop-up, which some viewers block).
 * Resolves true/false, or with { input } the text typed (null if cancelled).
 */
let askPending = null;
function ask(message, opts) {
  opts = opts || {};
  const withInput = opts.input !== undefined;
  if (askPending) askPending();   // a new question cancels one still open, so nothing waits forever
  return new Promise(resolve => {
    const d = $('dlg'), inp = $('dlgIn'), ok = $('dlgOk'), no = $('dlgNo'), back = document.activeElement;
    $('dlgMsg').textContent = message;
    inp.classList.toggle('hidden', !withInput); inp.value = withInput ? opts.input : '';
    ok.textContent = opts.ok || 'OK'; no.textContent = opts.cancel || 'Cancel';
    d.classList.remove('hidden');
    const done = v => {
      d.classList.add('hidden'); ok.onclick = no.onclick = inp.onkeydown = d.onclick = d.onkeydown = null; askPending = null;
      if (back && back.focus) back.focus();
      resolve(v);
    };
    askPending = () => done(withInput ? null : false);
    d.onkeydown = e => { if (e.key === 'Escape') no.onclick(); };
    ok.onclick = () => done(withInput ? inp.value : true);
    no.onclick = () => done(withInput ? null : false);
    d.onclick = e => { if (e.target === d) no.onclick(); };
    inp.onkeydown = e => { if (e.key === 'Enter') ok.onclick(); };
    setTimeout(() => (withInput ? inp : ok).focus(), 30);
  });
}
/** Screen colour for a sticker roll colour. */
const SITE_COLOURS = { Yellow: 'var(--yellow)', White: '#fff', Green: '#bfe6c4', Blue: '#bcd8f5', Pink: '#f7c6d9', Orange: '#fbd3a6' };
const siteColour = c => SITE_COLOURS[c] || '#fff';
/** "yellow " for Nomad's tags: the sticker colour of a site, from Settings. */
function siteColourWord(prefix) { const st = ((S.boot && S.boot.sites) || []).find(x => x.id === prefix); return st && st.colour ? st.colour.toLowerCase() + ' ' : ''; }
/** Colours the tag chips of every site, including ones added later. */
function applySiteColours(sites) {
  let el = document.getElementById('siteColours');
  if (!el) { el = document.createElement('style'); el.id = 'siteColours'; document.head.appendChild(el); }
  el.textContent = (sites || []).filter(s => /^[A-Z]{2,4}$/.test(s.id || s.prefix || '')).map(s => `.tagchip.${s.id || s.prefix}{background:${siteColour(s.colour)}}`).join('');
}
/** Fills a select, keeping what was chosen if it is still there. */
function fillSel(el, opts, first) {
  const keep = el.value;
  el.innerHTML = (first ? `<option value="">${esc(first)}</option>` : '') + opts.map(o => `<option value="${esc(o[0])}">${esc(o[1])}</option>`).join('');
  if (Array.from(el.options).some(o => o.value === keep)) el.value = keep;
}
const deptOpts = () => Object.keys(assetPrefixes()).sort().map(d => [d, `${d} (${assetPrefixes()[d]})`]);
const placeOpts = () => Object.values(S.locs).filter(l => l.active).sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'Storeroom' ? -1 : 1)).map(l => [l.id, l.name]);

async function openAssets() {
  A.edit = null; A.tab = A.tab === 'scan' ? 'list' : A.tab;
  go('assets');
  A.loading = true; renderAssets();
  try {
    const r = await post('assetBoot');
    setAssets(r.assets, r.prefixes); setLoans(r.loans || []); A.notReady = '';
  } catch (e) {
    if (e.code === 'NOT_READY') A.notReady = e.message;
    else if (e.code === 'NETWORK') toast('No signal: showing the register from the last update.');
    else toast(e.message);
  }
  A.loading = false; renderAssets();
}

function assetTab(t) {
  A.tab = t; A.edit = null;
  if (t !== 'scan' && Cam.videoId === 'video3') Cam.stop();
  renderAssets();
  if (t === 'scan') startAssetCam();
}
document.querySelectorAll('#asTabs [data-t]').forEach(b => b.onclick = () => { if (b.dataset.t !== 'scan') A.tagFor = ''; assetTab(b.dataset.t); });

function renderAssets() {
  if (S.view !== 'assets') return;
  $('asProgress').innerHTML = A.notReady ? `<div class="msg err" style="margin-bottom:12px">${esc(A.notReady)}</div>` : '';
  document.querySelectorAll('#asTabs [data-t]').forEach(b => b.classList.toggle('on', b.dataset.t === A.tab && !A.edit));
  ['list', 'scan', 'import', 'blank'].forEach(t => $('as' + t[0].toUpperCase() + t.slice(1)).classList.toggle('hidden', !!A.edit || A.tab !== t));
  $('asEdit').classList.toggle('hidden', !A.edit);
  $('asLink').classList.toggle('hidden', !A.link);
  if (A.link) {
    $('asLink').innerHTML = `Sticker <b>${esc(A.link)}</b> is not on any item yet. Tap the item it is on. <button class="btn sm" id="asLinkX">Cancel</button>`;
    $('asLinkX').onclick = () => { A.link = ''; renderAssets(); };
  }
  fillSel($('asFDept'), deptOpts(), 'All departments');
  fillSel($('asFLoc'), placeOpts().concat([['-', 'Place not set']]), 'All places');
  fillSel($('asFCond'), ASSET_CONDS.map(c => [c, c]), 'Any condition');
  fillSel($('asBDept'), deptOpts());
  if (!A.edit && A.tab === 'list') renderAssetRows();
}

function assetFiltered() {
  const q = $('asQ').value.trim().toLowerCase(), d = $('asFDept').value, l = $('asFLoc').value, k = $('asFKind').value, t = $('asFTag').value, c = $('asFCond').value;
  const notOk = $('asFCond').dataset.notok === '1' && !c;
  return assets().filter(a => (!d || a.dept === d) && (!l || (l === '-' ? !a.loc : a.loc === l)) && (!k || a.kind === k) &&
    (!t || (t === 'yes') === !!a.code) && (!c || a.cond === c) && (!notOk || (a.cond !== 'OK' && a.cond !== 'Retired')) &&
    (!q || [a.name, a.code, a.notes, a.oldId, a.dept].join(' ').toLowerCase().indexOf(q) >= 0))
    .sort((x, y) => x.dept.localeCompare(y.dept) || x.name.localeCompare(y.name, undefined, { numeric: true }));
}

function renderAssetRows() {
  const rows = assetFiltered(), untagged = rows.filter(a => !a.code), shown = rows.slice(0, 300);
  $('asCount').textContent = (A.loading ? 'Updating… ' : '') + `${rows.length} shown · ${untagged.length} without a tag` + ($('asFCond').dataset.notok === '1' && !$('asFCond').value ? ' · not OK only' : '');
  const pb = $('asPrintMany');
  const n = untagged.length ? Math.min(untagged.length, 100) : Math.min(rows.length, 100);
  pb.disabled = !rows.length || !!A.link;
  pb.textContent = untagged.length ? `Tag and print ${n}` : rows.length ? `Reprint ${n}` : 'Tag and print';
  const boxIdx = {};
  Object.values(S.lines || {}).forEach(l => { if (l.status === 'Checked in' && l.tag) (l.assets || []).forEach(x => { boxIdx[x.id] = l; }); });
  Object.keys(S.tagBoxes || {}).forEach(c => S.tagBoxes[c].assets.forEach(x => { if (!boxIdx[x.id]) boxIdx[x.id] = { tag: c }; }));
  const outOf = a => { const lo = loansOf(a.id); return lo.length ? { over: lo.some(isOver), who: lo.map(l => l.type === 'Camp' ? placeName(l.to) : l.who).join(', ') } : null; };
  $('asRows').innerHTML = (shown.length ? '<li class="ashead"><span>Name</span><span class="c">Department</span><span class="c">Place</span><span class="c q">Qty</span><span class="c">Condition</span><span class="tg">Tag</span></li>' : '') +
    shown.map(a => { const o = outOf(a), bx = boxIdx[a.id]; return `<li class="asrow" data-as="${esc(a.id)}">
      <span><span class="nm2">${esc(a.name)}</span>
        <div class="sub sub2">${esc(a.dept)} · ${esc(placeName(a.loc))}${bx ? ' · in ' + esc(bx.tag) : ''}${a.kind === 'Counted' ? ' · ×' + a.qty : ''}${a.cond !== 'OK' ? ` · <span class="cond bad">${esc(a.cond)}</span>` : ''}${o ? ` · <span class="cond ${o.over ? 'bad' : 'out'}">${o.over ? 'Overdue' : 'Lent'}: ${esc(o.who)}</span>` : ''}</div></span>
      <span class="c">${esc(a.dept)}</span>
      <span class="c${a.loc ? '' : ' muted'}">${esc(placeName(a.loc))}${bx ? `<br><span class="tagchip ${esc(codeSite(bx.tag))}" style="font-size:11px;margin-top:3px">in ${esc(bx.tag)}</span>` : ''}</span>
      <span class="c q">${a.kind === 'Counted' ? a.qty : '1'}</span>
      ${a.cond === 'OK' && o ? `<span class="c cond ${o.over ? 'bad' : 'out'}" title="${esc(o.who)}">${o.over ? 'Overdue' : 'Lent'}</span>` : `<span class="c${a.cond === 'OK' ? ' muted' : ' cond bad'}">${esc(a.cond)}</span>`}
      <span class="tg">${a.code ? `<span class="code4">${esc(a.code)}</span>` : '<span class="notag">No tag</span>'}</span></li>`; }).join('') +
    (rows.length > shown.length ? `<li class="muted">${rows.length - shown.length} more: search or filter to find them.</li>` : '') +
    (!rows.length ? `<li class="muted">${assets().length ? 'Nothing matches.' : 'The register is empty. Import your stock list, or add items one by one.'}</li>` : '');
  $('asRows').querySelectorAll('[data-as]').forEach(li => li.onclick = () => A.link ? linkSticker(li.dataset.as) : openAsset(li.dataset.as));
}
['asQ', 'asFDept', 'asFLoc', 'asFKind', 'asFTag', 'asFCond'].forEach(id => $(id)[id === 'asQ' ? 'oninput' : 'onchange'] = () => { if (id === 'asFCond') $('asFCond').dataset.notok = ''; renderAssetRows(); });

/** Gives a blank sticker (scanned earlier) to the item tapped. */
async function linkSticker(id) {
  const a = assetById(id), code = A.link, owner = deptOfPrefix(code.split('-')[0]);
  if (a.code && !await ask(`${a.name} already has ${a.code}. Replace it with ${code}?`)) return;
  if (owner !== a.dept && !await ask(`${code} is a ${owner} sticker, but this item is ${a.dept}'s. Use it anyway?`)) return;
  try {
    const r = await post('assetTag', id, code);
    setAssets(r.assets); A.link = ''; toast(`${code} is now on ${a.name}.`); openAsset(id);
  } catch (e) { toast(e.code === 'NETWORK' ? 'Tagging needs signal.' : e.message); }
}

$('asPrintMany').onclick = async () => {
  const rows = assetFiltered(), untagged = rows.filter(a => !a.code).slice(0, 100);
  if (!untagged.length) {
    const re = rows.slice(0, 100);
    if (await ask(`Print ${re.length} sticker${re.length > 1 ? 's' : ''} again?`)) printAssetStickers(re.map(a => ({ code: a.code, name: a.name })));
    return;
  }
  if (!await ask(`Give ${untagged.length} item${untagged.length > 1 ? 's' : ''} a code and print their stickers?\n\nCodes follow each item's department, e.g. ${assetPrefixes()[untagged[0].dept] || 'QM'}-0001.`)) return;
  const b = $('asPrintMany'); b.disabled = true; b.textContent = 'Tagging…';
  try {
    const r = await post('assetTagMany', untagged.map(a => a.id));
    setAssets(r.assets); renderAssets();
    printAssetStickers(untagged.map(a => ({ code: r.codes[a.id], name: a.name })).filter(x => x.code));
  } catch (e) { toast(e.code === 'NETWORK' ? 'Tagging needs signal.' : e.message); renderAssets(); }
};

/* The item screen */
function openAsset(id, panel) {
  const a = id ? assetById(id) : null;
  if (id && !a) { toast('That item is no longer in the register.'); return; }
  A.edit = id || 'new'; A.photo = null; A.panel = a ? (panel || '') : 'edit';
  if (Cam.videoId === 'video3') Cam.stop();
  renderAssets();
  fillSel($('asDept'), deptOpts());
  fillSel($('asLoc'), placeOpts(), 'Place not set');
  fillSel($('asCond'), ASSET_CONDS.map(c => [c, c]));
  $('asEdTitle').textContent = a ? a.name : 'Add an item';
  $('asName').value = a ? a.name : '';
  ['asBase', 'asSize', 'asDetail'].forEach(id => { $(id).value = ''; });
  A.nameTouched = !!a; A.kindTouched = !!a;
  $('asParts').classList.toggle('hidden', !!a);
  $('asNameHint').classList.toggle('hidden', !!a);
  $('asNameLbl').textContent = a ? 'Name (on the sticker)' : 'Name on the sticker';
  $('asSavePrint').classList.toggle('hidden', !!a);
  $('asSave').textContent = a ? 'Save' : 'Save, tag later';
  $('asSave').classList.toggle('primary', !!a);
  $('asKind').value = a ? a.kind : 'Tracked';
  $('asQty').value = a ? a.qty : 1;
  $('asDept').value = a ? a.dept : ($('asFDept').value || (assetPrefixes().QM ? 'QM' : ($('asDept').options[0] || {}).value || ''));
  $('asLoc').value = a ? a.loc : ($('asFLoc').value !== '-' ? $('asFLoc').value : '');
  $('asCond').value = a ? a.cond : 'OK';
  $('asNotes').value = a ? a.notes : '';
  $('asPhotoPrev').removeAttribute('data-photo');
  $('asPhotoPrev').innerHTML = a && a.photo ? thumbImg(a.id) : 'No photo';
  if (a && a.photo) { $('asPhotoPrev').dataset.photo = a.id; wirePhotos($('vAssets')); }
  msg('asMsg', ''); msg('asMvMsg', ''); msg('asInfoMsg', '');
  $('asEdInfo').textContent = a ? [a.oldId ? 'Old ID ' + a.oldId : '', a.taggedAt ? `Tagged ${dayTime(a.taggedAt)} by ${a.taggedBy}` : '', a.updatedAt ? `Last change ${dayTime(a.updatedAt)} by ${a.updatedBy}` : ''].filter(Boolean).join(' · ') : '';
  $('asInfoCard').classList.toggle('hidden', !a);
  $('asFormCard').classList.toggle('hidden', A.panel !== 'edit');
  $('asFormH').classList.toggle('hidden', !a);
  $('asMoveCard').classList.toggle('hidden', A.panel !== 'move');
  if (a) {
    fillSel($('asMvTo'), placeOpts().filter(p => p[0] !== a.loc));
    $('asMvQtyBox').classList.toggle('hidden', a.kind !== 'Counted');
    const mvFree = Math.max(0, a.qty - personOut(a.id)); $('asMvQty').value = mvFree; $('asMvQty').max = mvFree; $('asMvNote').value = '';
  }
  asKindChanged();
  renderAssetTag(a);
  renderAssetInfo(a);
  $('asDel').classList.toggle('hidden', !a || !S.auth || S.auth.role !== 'Admin');
  renderStkPrev();
  const card = { edit: a ? 'asFormCard' : '', move: 'asMoveCard' }[A.panel];
  if (card) setTimeout(() => $(card).scrollIntoView({ block: 'start', behavior: 'smooth' }), 30); else window.scrollTo(0, 0);
  if (!a) setTimeout(() => $('asBase').focus(), 50);
}
/** Joins the parts into the name, until someone edits the name by hand. */
function composeName() {
  if (A.edit !== 'new') return;
  const base = $('asBase').value.trim();
  if (!A.nameTouched) $('asName').value = [base, $('asSize').value.trim(), $('asDetail').value.trim()].filter(Boolean).join(', ');
  if (!A.kindTouched && base) { $('asKind').value = suggestKind(base + ' ' + $('asDetail').value); asKindChanged(); }
  renderStkPrev();
}
['asBase', 'asSize', 'asDetail'].forEach(id => $(id).oninput = composeName);
$('asName').oninput = () => { A.nameTouched = !!$('asName').value.trim(); if (!A.nameTouched) composeName(); renderStkPrev(); };
$('asDept').onchange = renderStkPrev;
/** A life-size-ish preview of the sticker, so the name can be checked before printing. */
function renderStkPrev() {
  const a = A.edit && A.edit !== 'new' ? assetById(A.edit) : null;
  const name = $('asName').value.trim();
  const box = $('asStkPrev');
  if (!name) { box.innerHTML = ''; return; }
  const code = a && a.code ? a.code : (assetPrefixes()[$('asDept').value] || 'QM') + '-····';
  box.innerHTML = '';
  box.appendChild(assetSticker(code, name, $('asDept').value));
  box.style.setProperty('--pv', { T: '20mm', S: '24mm', M: '32mm', L: '34mm' }[assetSize()]);
}
function asKindChanged() {
  const tracked = $('asKind').value === 'Tracked', isNew = A.edit === 'new';
  $('asQtyBox').classList.toggle('hidden', tracked && !isNew);
  $('asQtyBox').querySelector('label').textContent = tracked ? 'How many (each gets its own tag)' : 'Quantity';
}
$('asKind').onchange = () => { A.kindTouched = true; asKindChanged(); };
function renderAssetTag(a) {
  const el = $('asEdTag');
  if (!a) { el.innerHTML = ''; return; }
  el.innerHTML = a.code
    ? `<div class="row" style="align-items:center;flex-wrap:wrap;gap:6px"><span class="code4" style="font-size:16px;flex:none;white-space:nowrap">${esc(a.code)}</span><span class="grow"></span>
        <button class="btn sm" id="asPrint1">Print sticker</button><button class="btn sm" id="asRescan">Use another sticker</button></div>`
    : `<div class="tagnudge"><b>Not tagged yet.</b> Tag it so anyone can scan it, find it and move it.
        <div class="row" style="margin-top:8px;flex-wrap:wrap;gap:6px"><button class="btn primary" id="asTagNew">Print a sticker now</button><button class="btn" id="asTagScan">Scan a blank sticker</button></div></div>`;
  if ($('asPrint1')) $('asPrint1').onclick = () => printAssetStickers([{ code: a.code, name: a.name }]);
  const scanFor = () => { A.tagFor = a.id; A.link = ''; assetTab('scan'); };
  if ($('asRescan')) $('asRescan').onclick = scanFor;
  if ($('asTagScan')) $('asTagScan').onclick = scanFor;
  if ($('asTagNew')) $('asTagNew').onclick = async () => {
    const b = $('asTagNew'); b.disabled = true; b.textContent = 'Getting a code…';
    try {
      const r = await post('assetTag', a.id, '');
      setAssets(r.assets); openAsset(a.id);
      printAssetStickers([{ code: r.code, name: a.name }]);
    } catch (e) { b.disabled = false; b.textContent = 'Print a sticker now'; msg('asInfoMsg', e.code === 'NETWORK' ? 'Tagging needs signal.' : e.message); }
  };
}
$('asBack').onclick = () => { A.edit = null; renderAssets(); };
$('asAdd').onclick = () => openAsset(null);
$('asPhoto').onchange = async () => {
  const f = $('asPhoto').files[0];
  if (!f) return;
  try {
    A.photo = { full: await shrinkImage(f, 1280, 0.72), thumb: await shrinkImage(f, 160, 0.6) };
    $('asPhotoPrev').innerHTML = `<img src="${A.photo.thumb}" style="width:100%;height:100%;object-fit:cover" alt="Photo">`;
    msg('asMsg', 'Photo added. Press Save to keep it.', true);
  } catch (e) { toast(e.message); }
  $('asPhoto').value = '';
};
async function saveAsset(andPrint) {
  const isNew = A.edit === 'new';
  const v = { id: isNew ? '' : A.edit, name: $('asName').value.trim(), kind: $('asKind').value, dept: $('asDept').value,
    qty: $('asKind').value === 'Tracked' && !isNew ? 1 : $('asQty').value, loc: $('asLoc').value, cond: $('asCond').value, notes: $('asNotes').value.trim(), photo: A.photo };
  if (!v.name) { msg('asMsg', 'Give the item a name.'); return; }
  const btns = [$('asSave'), $('asSavePrint')], labels = btns.map(b => b.textContent);
  btns.forEach(b => { b.disabled = true; }); (andPrint ? btns[1] : btns[0]).textContent = 'Saving…';
  try {
    const r = await post('assetSave', v);
    setAssets(r.assets);
    A.edit = r.id;   // saved: a retry from here edits it, never adds it twice
    const ids = r.ids || [r.id];
    if (andPrint) {
      let t;
      try { t = await post('assetTagMany', ids); }
      catch (e) { openAsset(r.id); msg('asInfoMsg', `Saved, but not tagged yet: ${e.code === 'NETWORK' ? 'no signal' : e.message}. Press Print a sticker now when you can.`); btns.forEach(b => { b.disabled = false; }); return; }
      setAssets(t.assets);
      printAssetStickers(ids.map(id => ({ code: t.codes[id], name: (assetById(id) || {}).name, dept: v.dept })).filter(x => x.code));
      toast(ids.length > 1 ? `${ids.length} items added and tagged.` : `Added and tagged ${t.codes[ids[0]]}.`);
    } else toast(isNew ? (ids.length > 1 ? `${ids.length} items added.` : 'Added.') : 'Saved.');
    openAsset(r.id);
  } catch (e) { msg('asMsg', e.code === 'NETWORK' ? 'Saving needs signal.' : e.message); }
  // openAsset sets the right labels for a saved item; only a failed new item needs its labels back.
  btns.forEach((b, i) => { b.disabled = false; if (A.edit === 'new') b.textContent = labels[i]; });
}
$('asSave').onclick = () => saveAsset(false);
$('asSavePrint').onclick = () => saveAsset(true);
$('asMvBtn').onclick = async () => {
  const a = assetById(A.edit); if (!a) return;
  const to = $('asMvTo').value; if (!to) { msg('asMvMsg', 'Choose where it is going.'); return; }
  const qty = a.kind === 'Counted' ? $('asMvQty').value : '';
  const b = $('asMvBtn'); b.disabled = true;
  try {
    const r = await post('assetMove', a.id, to, qty, $('asMvNote').value.trim());
    setAssets(r.assets);
    toast(a.kind === 'Counted' && +qty < a.qty ? `${qty} moved to ${placeName(to)}. ${a.qty - qty} stay at ${placeName(a.loc)}.` : `Moved to ${placeName(to)}.`);
    // A whole untagged group joins the same item there, so its own row may be gone: show the row it joined.
    openAsset(assetById(a.id) ? a.id : r.destId);
  } catch (e) { msg('asMvMsg', e.code === 'NETWORK' ? 'Moving needs signal.' : e.message); }
  b.disabled = false;
};

/* Lend & Return (QM team): lending to a person (from a storeroom or at camp), or to another camp.
   Words are "Lend out" and "Return", so it is never mixed up with the bag-drop Check-in. */
const loans = () => (S.boot && S.boot.assetLoans) || [];
function setLoans(list) { if (!S.boot || !list) return; S.boot.assetLoans = list; saveBoot(); }
const isOver = l => !!l.due && l.due < Date.now();
const loansOf = id => loans().filter(l => l.assetId === id);
const personOut = id => loansOf(id).filter(l => l.type === 'Person').reduce((n, l) => n + l.out, 0);
const freeOf = a => a.kind === 'Tracked' ? (loansOf(a.id).some(l => l.type === 'Person') ? 0 : 1) : Math.max(0, a.qty - personOut(a.id));
const campOpts = () => Object.values(S.locs).filter(l => l.active && l.kind === 'Camp site').map(l => [l.id, l.name]);
const localInput = ms => { const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60000); return d.toISOString().slice(0, 16); };
function nine(days) { const d = new Date(); d.setHours(21, 0, 0, 0); d.setDate(d.getDate() + days); return d.getTime(); }
const L = { panel: 'out', sel: '', picked: {}, rep: null, err: '', loading: false };

/** Opens Lend & Return on a tab: 'out' (lend), 'ret' (return) or 'rep' (report). */
async function openLend(panel) {
  stopLendCam();
  L.panel = panel || L.panel || 'out'; L.sel = ''; L.picked = {}; L.rep = null;
  $('lnQ').value = ''; $('lnRQ').value = '';
  go('lend');
  L.loading = true; renderLend();
  try {
    const r = await post('assetBoot');
    setAssets(r.assets, r.prefixes); setLoans(r.loans || []); L.err = '';
  } catch (e) { L.err = e.code === 'NETWORK' ? 'No signal: showing the lists from the last update.' : e.message; }
  L.loading = false; renderLend();
}

function renderLend() {
  if (S.view !== 'lend') return;
  $('lnErr').innerHTML = L.err ? `<div class="msg err" style="margin-bottom:10px">${esc(L.err)}</div>` : '';
  document.querySelectorAll('#lnTabs [data-p]').forEach(b => b.classList.toggle('on', b.dataset.p === L.panel));
  const over = loans().filter(isOver).length;
  $('lnRetN').textContent = over || '';
  ['out', 'ret', 'rep'].forEach(p => $({ out: 'lnOut', ret: 'lnRet', rep: 'lnRep' }[p]).classList.toggle('hidden', L.panel !== p));
  if (L.panel === 'out') {
    $('lnPick').classList.toggle('hidden', !!L.sel); $('lnForm').classList.toggle('hidden', !L.sel);
    if (!L.sel) renderLendFound();
  } else if (L.panel === 'ret') renderReturnList();
  else renderLoanReport();
}
document.querySelectorAll('#lnTabs [data-p]').forEach(b => b.onclick = () => {
  stopLendCam(); L.panel = b.dataset.p; L.sel = ''; if (L.panel === 'rep') L.rep = null; renderLend(); window.scrollTo(0, 0);
});
function stopLendCam() {
  if (Cam.videoId === 'video4' || Cam.videoId === 'video5') Cam.stop();
  $('lnCamBox').classList.add('hidden'); $('lnRCamBox').classList.add('hidden');
  $('lnCam').textContent = 'Scan'; $('lnRCam').textContent = 'Scan';
}

/* Return: everything still to collect, with a search and a scan. */
function renderReturnList(openOne) {
  const all = loans(), f = $('lnF').value, q = $('lnRQ').value.trim(), over = all.filter(isOver);
  const code = normaliseCode(q), a = q ? assetByCode(code) : null, s = q.toLowerCase();
  const rows = all.filter(l => (!f || (f === 'over' ? isOver(l) : l.type === f)) &&
      (!q || (code && l.code === code) || (a && l.assetId === a.id) || [l.name, l.code, l.who, l.dept].join(' ').toLowerCase().indexOf(s) >= 0))
    .sort((x, y) => (isOver(y) - isOver(x)) || ((x.due || 9e15) - (y.due || 9e15)) || x.outAt - y.outAt);
  $('lnSum').innerHTML = (L.loading ? 'Updating… ' : '') + (all.length ? `${all.length} to collect back${over.length ? ` · <b style="color:var(--bad)">${over.length} overdue</b>` : ''}${q || f ? ` · ${rows.length} shown` : ''}` : 'Nothing is lent out.');
  $('lnRows').innerHTML = rows.map(loanRow).join('') || `<li class="muted">${all.length ? 'Nothing lent out matches.' : 'Nothing is lent out right now.'}</li>`;
  wireLoanRows($('lnRows'), () => { $('lnRQ').value = ''; renderLend(); });
  if (openOne && rows.length === 1) $('lnRows').querySelector('[data-ci]').click();
}
$('lnF').onchange = () => renderReturnList();
$('lnRQ').oninput = () => renderReturnList();
$('lnRCam').onclick = () => toggleLendCam('lnRCamBox', 'lnRCam', 'video5', 'camMsg5', raw => {
  const code = normaliseCode(raw), a = assetByCode(code);
  const hit = loans().some(l => l.code === code || (a && l.assetId === a.id));
  feedback(hit ? 'OK' : 'Refused');
  if (!hit) { toast(`${a ? a.name : code} is not lent out.`); return; }
  stopLendCam(); $('lnRQ').value = code; renderReturnList(true);
});
function toggleLendCam(boxId, btnId, videoId, msgId, onCode) {
  if (Cam.running && Cam.videoId === videoId) { stopLendCam(); return; }
  stopLendCam();
  $(boxId).classList.remove('hidden'); $(btnId).textContent = 'Stop';
  Cam.start(videoId, msgId, onCode);
}

/* Lend out: pick the item, then who, how many and when it is due. */
function renderLendFound() {
  fillSel($('lnFD'), deptOpts(), 'All departments');
  fillSel($('lnFL'), placeOpts(), 'All places');
  const q = $('lnQ').value.trim().toLowerCase(), d = $('lnFD').value, pl = $('lnFL').value;
  const rows = assets().filter(a => a.cond !== 'Retired' && a.cond !== 'Missing' && (!d || a.dept === d) && (!pl || a.loc === pl) &&
      (!q || [a.name, a.code, a.dept, a.oldId].join(' ').toLowerCase().indexOf(q) >= 0))
    .sort((x, y) => x.dept.localeCompare(y.dept) || x.name.localeCompare(y.name, undefined, { numeric: true }));
  const shown = rows.slice(0, 200);
  $('lnCount').textContent = (L.loading ? 'Updating… ' : '') + `${rows.length} item${rows.length === 1 ? '' : 's'}. Tick the ones to lend, then press Next.` + (rows.length > shown.length ? ` Showing the first ${shown.length}: search to narrow.` : '');
  $('lnFound').innerHTML = shown.map(a => {
    const f = freeOf(a), on = !!L.picked[a.id];
    return `<li class="lnpick${on ? ' on' : ''}${f ? '' : ' none'}" data-pick="${esc(a.id)}"><span class="ck">${on ? '✓' : ''}</span><span class="grow"><span class="nm2">${esc(a.name)}</span>
      <div class="sub">${esc(a.dept)} · ${esc(placeName(a.loc))}${a.code ? ' · ' + esc(a.code) : ''}</div></span>
      <span style="flex:none;font-size:13px;font-weight:700;text-align:right;color:${f ? '#1f7a3a' : 'var(--bad)'}">${f ? (a.kind === 'Counted' ? f + ' of ' + a.qty + ' free' : 'Free') : 'All lent'}</span></li>`;
  }).join('') || `<li class="muted">${assets().length ? 'Nothing matches. Use "+ Something not in the register".' : 'The register is empty. Add items in Assets first.'}</li>`;
  $('lnFound').querySelectorAll('[data-pick]').forEach(li => li.onclick = () => togglePick(li.dataset.pick));
  renderLendBar();
}
function renderLendBar() {
  const n = Object.keys(L.picked).length;
  $('lnBar').classList.toggle('hidden', !n);
  $('lnBarN').textContent = `${n} item${n === 1 ? '' : 's'} chosen`;
}
/** Ticks or unticks an item in the Lend out list. */
function togglePick(id, onlyAdd) {
  const a = assetById(id);
  if (!a) return false;
  if (L.picked[id]) { if (!onlyAdd) delete L.picked[id]; renderLendFound(); return true; }
  if (!freeOf(a)) { toast(a.kind === 'Counted' ? `All ${a.qty} of ${a.name} are lent out.` : `${a.name} is already lent out.`); return false; }
  if (Object.keys(L.picked).length >= 50) { toast('Lend at most 50 items at once.'); return false; }
  L.picked[id] = 1;
  renderLendFound();
  return true;
}
['lnFD', 'lnFL'].forEach(id => $(id).onchange = renderLendFound);
$('lnQ').oninput = renderLendFound;
$('lnCam').onclick = () => toggleLendCam('lnCamBox', 'lnCam', 'video4', 'camMsg4', raw => {
  const code = normaliseCode(raw), a = assetByCode(code);
  if (!a) { feedback('Refused'); toast(`${code} is not an item in the register.`); return; }
  if (L.picked[a.id]) { feedback('Repeat'); toast(`${a.name} is already chosen.`); return; }
  if (togglePick(a.id, true)) { feedback('OK'); toast(`Added ${a.name}. Scan the next one, or press Next.`); } else feedback('Refused');
});
$('lnAdhoc').onclick = () => openLendForm('adhoc');
$('lnNext').onclick = () => openLendForm('list');
$('lnBarX').onclick = () => { L.picked = {}; renderLendFound(); };
$('lnChange').onclick = () => { L.sel = ''; renderLend(); };

/** The form: who, when and how many, for the chosen items (or one thing not in the register). */
function openLendForm(mode) {
  const items = mode === 'adhoc' ? [] : Object.keys(L.picked).map(assetById).filter(Boolean);
  if (mode !== 'adhoc' && !items.length) return;
  stopLendCam();
  L.sel = mode; renderLend(); window.scrollTo(0, 0);
  const o = [];
  if (Date.now() < nine(0)) o.push(['t', 'Today, 9 pm']);
  o.push(['m', 'Tomorrow, 9 pm'], ['n', 'No due time'], ['p', 'Pick a time…']);
  fillSel($('lnDue'), o); $('lnDue').value = o[0][0];
  $('lnDueAtBox').classList.add('hidden'); $('lnDueAt').value = '';
  fillSel($('lnDept'), deptOpts(), 'No department'); $('lnDept').value = '';
  ['lnWho', 'lnNote', 'lnItem'].forEach(i => { $(i).value = ''; });
  $('lnQty').value = 1; msg('lnMsg', '');
  $('lnChange').textContent = mode === 'adhoc' ? '‹ Back' : '‹ Change items';
  $('lnItemBox').classList.toggle('hidden', mode !== 'adhoc');
  $('lnQtyBox').classList.toggle('hidden', mode !== 'adhoc');
  $('lnQtyLbl').textContent = 'How many';
  renderLendItems();
  const one = items.length === 1 ? items[0] : null;
  const atCamp = one && one.loc && S.locs[one.loc] && S.locs[one.loc].kind === 'Camp site';
  const camps = !atCamp || loansOf(one.id).some(l => l.type === 'Camp') ? [] : campOpts().filter(c => c[0] !== one.loc).map(c => [c[0], `Lend to ${c[1]} (another camp)`]);
  fillSel($('lnTo'), [['person', 'A person']].concat(camps)); $('lnTo').value = 'person';
  $('lnToBox').classList.toggle('hidden', !camps.length);
  lendToChanged();
  setTimeout(() => $(mode === 'adhoc' ? 'lnItem' : 'lnWho').focus(), 60);
}
/** The chosen items at the top of the form, with how many of each. */
function renderLendItems() {
  if (L.sel === 'adhoc') { $('lnSelH').textContent = 'Something not in the register'; $('lnSel').innerHTML = '<div class="sub">Type what it is below.</div>'; return; }
  const items = Object.keys(L.picked).map(assetById).filter(Boolean);
  $('lnSelH').textContent = `${items.length} item${items.length === 1 ? '' : 's'}`;
  $('lnSel').innerHTML = `<ul class="list" id="lnSelList" style="margin-top:6px">` + items.map(a => {
    const f = freeOf(a);
    if (a.kind === 'Counted') L.picked[a.id] = Math.max(1, Math.min(L.picked[a.id] || 1, f));   // what the box shows is what is lent
    return `<li class="lnsel" data-id="${esc(a.id)}"><span class="grow" style="min-width:0"><span class="nm2">${esc(a.name)}</span><div class="sub">${esc(a.dept)} · ${esc(placeName(a.loc))}</div></span>
      ${a.kind === 'Counted' ? `<input type="number" min="1" max="${f}" value="${L.picked[a.id]}" aria-label="How many ${esc(a.name)}" data-q><span class="sub" style="flex:none">of ${f}</span>` : '<span class="sub" style="flex:none">1</span>'}
      <button class="btn sm" data-x aria-label="Remove ${esc(a.name)}" style="flex:none">✕</button></li>`;
  }).join('') + '</ul>';
  $('lnSelList').querySelectorAll('[data-id]').forEach(li => {
    const id = li.dataset.id, q = li.querySelector('[data-q]');
    if (q) q.oninput = () => { L.picked[id] = parseInt(q.value, 10) || 0; };   // 0 or blank is caught on Lend out, not silently made 1
    li.querySelector('[data-x]').onclick = () => {
      delete L.picked[id];
      if (!Object.keys(L.picked).length) { L.sel = ''; renderLend(); return; }
      renderLendItems(); $('lnToBox').classList.add('hidden'); $('lnTo').value = 'person'; lendToChanged();
    };
  });
  const n = items.length;
  $('lnBtn').dataset.n = n;
}
function lendToChanged() {
  const person = $('lnTo').value === 'person';
  $('lnWhoBox').classList.toggle('hidden', !person);
  const n = L.sel === 'list' ? Object.keys(L.picked).length : 1;
  $('lnBtn').textContent = person ? (n > 1 ? `Lend out ${n} items` : 'Lend out') : 'Lend to ' + placeName($('lnTo').value);
}
$('lnTo').onchange = lendToChanged;
$('lnDue').onchange = () => {
  const pick = $('lnDue').value === 'p';
  $('lnDueAtBox').classList.toggle('hidden', !pick);
  if (pick && !$('lnDueAt').value) $('lnDueAt').value = localInput(nine(1));
};
function lendDue() {
  const v = $('lnDue').value;
  if (v === 't') return nine(0);
  if (v === 'm') return nine(1);
  if (v === 'p') { const x = Date.parse($('lnDueAt').value); return isNaN(x) ? null : x; }
  return '';
}
$('lnBtn').onclick = async () => {
  const adhoc = L.sel === 'adhoc', items = adhoc ? [] : Object.keys(L.picked).map(assetById).filter(Boolean);
  const person = adhoc || $('lnTo').value === 'person', due = lendDue();
  const o = { to: adhoc ? 'person' : $('lnTo').value, who: person ? $('lnWho').value.trim() : '', dept: person ? $('lnDept').value : '', due: due, note: $('lnNote').value.trim() };
  if (adhoc && !$('lnItem').value.trim()) { msg('lnMsg', 'What are they taking? Type the item.'); $('lnItem').focus(); return; }
  if (!adhoc && !items.length) { msg('lnMsg', 'Choose at least one item.'); return; }
  if (person && !o.who) { msg('lnMsg', 'Who is taking it? Type their name.'); $('lnWho').focus(); return; }
  if (due === null) { msg('lnMsg', 'Pick the due time.'); return; }
  const bad = items.find(a => a.kind === 'Counted' && !(L.picked[a.id] >= 1 && L.picked[a.id] <= freeOf(a)));
  if (bad) { msg('lnMsg', `${bad.name}: choose between 1 and ${freeOf(bad)}.`); return; }
  const b = $('lnBtn'); b.disabled = true;
  try {
    if (adhoc) {
      const r = await post('assetCheckOut', Object.assign(o, { id: '', item: $('lnItem').value.trim(), qty: $('lnQty').value }));
      setAssets(r.assets); setLoans(r.loans);
      const l = r.loans.find(x => x.id === r.loanId) || {};
      toast(`${l.name}${l.qty > 1 ? ' ×' + l.qty : ''} lent to ${l.who}.`);
    } else {
      const r = await post('assetCheckOutMany', o, items.map(a => ({ id: a.id, qty: a.kind === 'Counted' ? L.picked[a.id] : 1 })));
      setAssets(r.assets); setLoans(r.loans);
      const done = r.loanIds.length;
      if (r.failed) {
        items.slice(0, done).forEach(a => { delete L.picked[a.id]; });
        b.disabled = false; renderLendItems(); lendToChanged();
        msg('lnMsg', `${done} lent. Not lent: ${r.failed.name}: ${r.failed.message} Fix it and press the button again, or remove it.`);
        return;
      }
      const to = r.loans.find(x => x.id === r.loanIds[0]) || {};
      toast(person ? `${done} item${done > 1 ? 's' : ''} lent to ${o.who}.` : `Lent to ${placeName(to.to)}. Press Return when it comes back.`);
      L.picked = {};
    }
    L.sel = ''; $('lnQ').value = ''; renderLend(); window.scrollTo(0, 0);
  } catch (e) { msg('lnMsg', e.code === 'NETWORK' ? 'Lending needs signal.' : e.message); }
  b.disabled = false;
};

function loanRow(l) {
  const over = isOver(l), camp = l.type === 'Camp';
  const qty = l.qty > 1 ? ` ×${l.out}${l.out !== l.qty ? ' of ' + l.qty : ''}` : '';
  const who = camp ? `<span class="k">Camp:</span> <b>${esc(placeName(l.from))} → ${esc(placeName(l.to))}</b>`
    : `<span class="k">Person:</span> <b>${esc(l.who)}</b>${l.dept ? ' (' + esc(l.dept) + ')' : ''}`;
  const due = l.due ? (over ? `Overdue · was due ${dayTime(l.due)}` : `Due ${dayTime(l.due)}`) : 'No due time';
  return `<li class="lnrow${over ? ' over' : ''}" data-ln="${esc(l.id)}"><div class="top"><div class="grow">
      <div class="it">${esc(l.name)}${qty}${l.code ? ` <span class="code4" style="font-size:11px">${esc(l.code)}</span>` : ''}</div>
      <div class="wh">${who}</div>
      <div class="due">${due}</div>${l.note ? `<div class="sub">${esc(l.note)}</div>` : ''}</div>
      <button class="btn sm primary" data-ci style="flex:none;align-self:center">Return</button></div><div class="ret hidden"></div></li>`;
}

/** The item's details and lending status (Assets). Lending itself happens in Lend & Return. */
/** Where a checked-in box is now, in words: "Checked in at Northwest", "On Lorry 2 to Murni", "At Murni, Mess Hall", "Back at Central". */
function boxWhere(l) {
  if (l.free) return 'Box not checked in yet';
  const st = lineStage(l), k = st[1], s = S.states[l.tag] || {};
  if (k === 'lorry') { const t = S.trips[s.onTrip] || {}; return `On ${t.name || 'a lorry'}${t.direction === 'Home' ? ', going home to ' + locName(l.returnTo) : ', going to ' + locName(l.to)}`; }
  if (k === 'camp') return `At ${locName(s.unloadStop || l.to)}${l.zone ? ', ' + l.zone : ''}`;
  if (k === 'home') return `Back at ${locName(s.unloadStop || l.returnTo)}`;
  return `Checked in at ${locName(l.from)}, waiting for a lorry to ${locName(l.to)}`;
}
/** The box (lorry tag) an asset is packed in, on its page. Admin and Quartermaster can put it in a box or take it out. */
function boxOfAsset(id) {
  const l = Object.values(S.lines).find(l => l.status === 'Checked in' && l.tag && (l.assets || []).some(x => x.id === id));
  if (l) return l;
  const code = Object.keys(S.tagBoxes || {}).find(c => S.tagBoxes[c].assets.some(x => x.id === id));
  return code ? freeTagBox(code) : null;
}
function renderAssetBox(a) {
  const el = $('asBox'); if (!el) return;
  const box = boxOfAsset(a.id), qm = canQM();
  if (!box && !qm) { el.innerHTML = ''; return; }
  const x = box ? box.assets.find(y => y.id === a.id) : null;
  el.innerHTML = `<div class="asboxcard">
    <div class="sub" style="font-weight:700;text-transform:uppercase;letter-spacing:.5px;font-size:11px">Box</div>
    ${box ? `<div class="row" style="align-items:center;gap:8px;margin-top:4px"><span class="tagchip ${esc(codeSite(box.tag))}" style="flex:none">${esc(box.tag)}</span>
        <span class="grow">${esc(box.dept || (box.free ? locName(box.to) + ' tag' : ''))}${a.kind === 'Counted' ? ' · ×' + x.qty + ' in this box' : ''}</span></div>
      <div style="margin-top:6px;font-weight:700">${esc(boxWhere(box))}</div>
      ${qm ? `<div class="row" style="margin-top:8px"><button class="btn sm" id="abOpen">Open box</button><button class="btn sm" id="abOut">Take out of box</button></div>` : ''}`
    : `<p class="sub" style="margin:4px 0 0">Not in a box.</p>
      <div class="row" style="margin-top:8px;align-items:center"><input id="abCode" placeholder="Box tag, e.g. MRN-0001" autocapitalize="characters" autocomplete="off">
        ${a.kind === 'Counted' ? `<input id="abN" type="number" min="1" max="${a.qty}" value="${freeOf(a)}" style="width:70px;flex:none" aria-label="How many">` : ''}
        <button class="btn sm" id="abGo" style="flex:none">Put in</button><button class="btn sm" id="abCam" style="flex:none">Scan</button></div>
      <div class="camsm hidden" id="abBox" style="margin-top:8px"><video id="abVid" playsinline muted></video><div class="camMsg hidden" id="abVidm" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#fff;text-align:center;padding:12px"></div></div>`}
    <div id="abMsg"></div></div>`;
  const stopAb = () => { if (Cam.videoId === 'abVid') Cam.stop(); if ($('abBox')) $('abBox').classList.add('hidden'); if ($('abCam')) $('abCam').textContent = 'Scan'; };
  const save = async (line, list, done) => {
    try {
      const r = line.free ? await post('tagBox', line.tag, { assets: list }) : await post('lineBox', line.id, { assets: list });
      stopAb(); await refresh(true);
      toast(r.moved && r.moved.length ? `${done} (moved out of ${r.moved[0].from})` : done);
      renderAssetInfo(assetById(a.id) || a);
    } catch (e) { msg('abMsg', e.code === 'NETWORK' ? 'Needs signal.' : e.message); }
  };
  if ($('abOpen')) $('abOpen').onclick = () => { if (box.free) { T.sub = 'reg'; T.pendingEdit = box.tag; openView('tags'); } else openSheet(box.tag); };
  if ($('abOut')) $('abOut').onclick = async () => {
    if (!await ask(`Take ${a.code || a.name} out of box ${box.tag}?`, { ok: 'Take out', cancel: 'Keep it in' })) return;
    save(box, box.assets.filter(y => y.id !== a.id).map(y => ({ id: y.id, qty: y.qty })), `Taken out of ${box.tag}`);
  };
  const putIn = raw => {
    const code = normaliseCode(raw || '');
    if (!code) { msg('abMsg', 'Type or scan the box tag.'); return; }
    const line = S.lineByTag[code] || (S.tags[code] && S.tags[code].status !== 'Retired' ? freeTagBox(code) : null);
    if (!line) { feedback('Refused'); msg('abMsg', `${code} is not a box tag in the register.`); return; }
    feedback('OK');
    const n = a.kind === 'Counted' ? Math.min(a.qty, Math.max(1, Math.floor(Number($('abN').value)) || 1)) : 1;
    save(line, (line.assets || []).filter(y => y.id !== a.id).map(y => ({ id: y.id, qty: y.qty })).concat([{ id: a.id, qty: n }]), `Put in ${code}`);
  };
  if ($('abGo')) $('abGo').onclick = () => putIn($('abCode').value);
  if ($('abCode')) $('abCode').onkeydown = e => { if (e.key === 'Enter') putIn(e.target.value); };
  if ($('abCam')) $('abCam').onclick = () => {
    if (Cam.running && Cam.videoId === 'abVid') { stopAb(); return; }
    $('abBox').classList.remove('hidden'); $('abCam').textContent = 'Stop';
    Cam.start('abVid', 'abVidm', raw => { stopAb(); putIn(raw); });
  };
}

function renderAssetInfo(a) {
  if (!a) { $('asInfo').innerHTML = ''; $('asActs').innerHTML = ''; return; }
  const mine = loansOf(a.id), people = mine.filter(l => l.type === 'Person');
  const outN = people.reduce((n, l) => n + l.out, 0), free = freeOf(a), over = mine.some(isOver);
  const fact = (k, v, cls) => `<div><small>${k}</small><span${cls ? ` class="${cls}"` : ''}>${v}</span></div>`;
  const inBox = boxOfAsset(a.id);
  const status = !mine.length ? (inBox ? `<b>Packed in ${esc(inBox.tag)}</b> · ${esc(boxWhere(inBox))}` : a.kind === 'Counted' ? `<b>All ${a.qty} in</b> at ${esc(placeName(a.loc))}` : `<b>In</b> at ${esc(placeName(a.loc))}`)
    : (a.kind === 'Counted' ? `<b>${outN} lent out · ${free} in</b>` : people.length ? '<b>Lent out</b>' : `<b>At ${esc(placeName(a.loc))}</b>`) + (over ? ' · <b style="color:var(--bad)">Overdue</b>' : '');
  const who = mine.map(l => l.type === 'Camp'
    ? `Lent by ${esc(placeName(l.from))} to ${esc(placeName(l.to))}${l.due ? ' · due ' + dayTime(l.due) : ''}`
    : `${esc(l.who)}${l.dept ? ' (' + esc(l.dept) + ')' : ''}${a.kind === 'Counted' ? ' ×' + l.out : ''} · ${l.due ? (isOver(l) ? 'was due ' : 'due ') + dayTime(l.due) : 'no due time'}`).join('<br>');
  $('asInfo').innerHTML = `<div class="row" style="align-items:flex-start;gap:12px">
      ${a.photo ? `<div class="photo" data-photo="${esc(a.id)}" style="width:72px;height:72px;border-radius:10px;overflow:hidden;flex:none">${thumbImg(a.id)}</div>` : ''}
      <div class="grow" style="min-width:0"><div class="sub">${esc(a.dept)} · ${a.kind === 'Tracked' ? 'Tracked (one item)' : 'Counted (a group)'}</div></div></div>
    <div class="asfacts">${fact('Place', esc(placeName(a.loc)))}${fact('Quantity', a.kind === 'Counted' ? a.qty : '1')}
      ${fact('Condition', esc(a.cond), a.cond === 'OK' ? '' : 'cond bad')}${fact(a.oldId ? 'Old ID' : 'Tag', a.oldId ? esc(a.oldId) : (a.code ? esc(a.code) : 'No tag yet'))}</div>
    ${a.notes ? `<p class="muted" style="margin:8px 0 0">${esc(a.notes)}</p>` : ''}
    <div class="asstat${over ? ' over' : mine.length ? ' out' : ''}">${status}${who ? `<div class="who">${who}</div>` : ''}</div>
    <div id="asBox"></div>`;
  if (a.photo) wirePhotos($('asInfo'));
  renderAssetBox(a);
  const camp = mine.find(l => l.type === 'Camp');
  $('asActs').innerHTML = (!camp ? `<button class="btn" data-p="move">Move</button>` : '') + `<button class="btn" data-p="edit">Edit details</button>`
    + (a.kind === 'Tracked' && canQM() ? `<button class="btn" id="asCopyBtn">Add copies</button>
      <div class="card hidden" id="asCopy" style="background:#f7fafb;margin:0;grid-column:1/-1">
        <label class="f" for="asCopyN">How many more of this?</label>
        <input id="asCopyN" type="number" min="1" max="50" value="1" style="max-width:120px">
        <p class="sub" style="margin:6px 0 0">Same department, place, notes and photo. Items with this name are numbered 001, 002, …, each gets its own sticker.</p>
        <div class="row" style="margin-top:10px"><button class="btn" id="asCopyGo">Add</button><button class="btn primary" id="asCopyPrint">Add and print stickers</button></div>
        <div id="asCopyMsg"></div></div>` : '');
  $('asActs').querySelectorAll('[data-p]').forEach(b => b.onclick = () => openAsset(a.id, b.dataset.p));
  if ($('asCopyBtn')) {
    $('asCopyBtn').onclick = () => $('asCopy').classList.toggle('hidden');
    const go = async andPrint => {
      const n = Math.floor(Number($('asCopyN').value));
      if (!(n >= 1 && n <= 50)) { msg('asCopyMsg', 'Choose 1 to 50.'); return; }
      const btns = [$('asCopyGo'), $('asCopyPrint')]; btns.forEach(b => { b.disabled = true; });
      try {
        const r = await post('assetCopy', a.id, n);
        setAssets(r.assets);
        if (andPrint) {
          let t;
          try { t = await post('assetTagMany', r.ids); }
          catch (e) { openAsset(a.id); toast(`${n} added, but not tagged yet: ${e.code === 'NETWORK' ? 'no signal' : e.message}.`); return; }
          setAssets(t.assets);
          printAssetStickers(r.ids.map(id => ({ code: t.codes[id], name: (assetById(id) || {}).name, dept: a.dept })).filter(x => x.code));
          toast(`${n} added and tagged.`);
        } else toast(n === 1 ? '1 copy added.' : `${n} copies added.`);
        openAsset(a.id);
      } catch (e) { btns.forEach(b => { b.disabled = false; }); msg('asCopyMsg', e.code === 'NETWORK' ? 'Adding needs signal.' : e.message); }
    };
    $('asCopyGo').onclick = () => go(false);
    $('asCopyPrint').onclick = () => go(true);
  }
}
document.querySelectorAll('#asEdit .asClose').forEach(b => b.onclick = () => openAsset(A.edit));

/** Opens the return form under a loan; after() runs once it is returned. */
function wireLoanRows(root, after) {
  root.querySelectorAll('[data-ln]').forEach(li => {
    const l = loans().find(x => x.id === li.dataset.ln), ret = li.querySelector('.ret'), btn = li.querySelector('[data-ci]');
    if (!l) return;
    btn.onclick = e => {
      e.stopPropagation();
      if (!ret.classList.contains('hidden')) { ret.classList.add('hidden'); return; }
      const camp = l.type === 'Camp';
      ret.innerHTML = (l.out > 1
        ? `<div class="row"><div><label class="f">Back now</label><input type="number" data-back min="0" max="${l.out}" value="${l.out}" aria-label="Back now"></div><div><label class="f">Lost</label><input type="number" data-lost min="0" max="${l.out}" value="0" aria-label="Lost"></div></div>`
        : `<label class="ckrow" style="margin:0;font-weight:400"><input type="checkbox" data-lost1 style="width:auto"> Lost: it is not coming back</label>`) +
        `<label class="f">Condition</label><select data-cond aria-label="Condition"><option>OK</option><option>Needs repair</option><option>Broken</option></select>` +
        (camp ? `<label class="ckrow" style="margin:8px 0 0;font-weight:400"><input type="checkbox" data-keep style="width:auto"> Keep it at ${esc(placeName(l.to))} for good</label>` : '') +
        `<label class="f">Note (optional)</label><input data-note maxlength="200" aria-label="Note" placeholder="e.g. Strap torn">
        <button class="btn primary" data-go style="margin-top:10px;width:100%">${camp ? 'Back at ' + esc(placeName(l.from)) : 'Confirm return'}</button><div data-msg></div>`;
      ret.classList.remove('hidden');
      const keep = ret.querySelector('[data-keep]'), go = ret.querySelector('[data-go]');
      if (keep) keep.onchange = () => { go.textContent = keep.checked ? 'Keep at ' + placeName(l.to) : 'Back at ' + placeName(l.from); };
      go.onclick = async () => {
        const lost1 = ret.querySelector('[data-lost1]');
        const lost = lost1 ? (lost1.checked ? 1 : 0) : +ret.querySelector('[data-lost]').value || 0;
        const back = lost1 ? 1 - lost : +ret.querySelector('[data-back]').value || 0;
        const say = t => { ret.querySelector('[data-msg]').innerHTML = `<div class="msg err">${esc(t)}</div>`; };
        if (back + lost < 1 || back + lost > l.out) { say(`Back and lost together: between 1 and ${l.out}.`); return; }
        go.disabled = true;
        try {
          const r = await post('assetCheckIn', l.id, { qty: back, lost: lost, cond: ret.querySelector('[data-cond]').value, note: ret.querySelector('[data-note]').value.trim(), keep: !!(keep && keep.checked) });
          setAssets(r.assets); setLoans(r.loans);
          toast(keep && keep.checked ? `${l.name} stays at ${placeName(l.to)}.` : r.done ? `${l.name} returned.` : `${back} returned; ${l.out - back - lost} still to collect.`);
          after();
        } catch (e) { say(e.code === 'NETWORK' ? 'Returning needs signal.' : e.message); go.disabled = false; }
      };
    };
  });
}


/* The lending report: what was lent in a period, what came back, and what is still to collect. */
function repSince() { const d = +$('lnRepP').value; if (!d) return 0; const t = new Date(); t.setHours(0, 0, 0, 0); return t.getTime() - (d - 1) * 86400000; }
async function loadLoanReport() {
  const key = $('lnRepP').value;
  L.rep = { key: key, loading: true, loans: loans() };
  renderLoanReport();
  try { const r = await post('assetLoanReport', repSince()); L.rep = { key: key, loans: r.loans }; }
  catch (e) { L.rep = { key: key, loans: loans(), err: e.code === 'NETWORK' ? 'No signal: showing only what is still to collect.' : e.message }; }
  if (L.panel === 'rep' && S.view === 'lend') renderLoanReport();
}
function reportRows() {
  const since = repSince(), byWho = $('lnRepG').value === 'who', onlyOpen = $('lnRepOpen').checked;
  const list = (L.rep ? L.rep.loans : []).filter(l => (l.status === 'Out' || l.outAt >= since || l.backAt >= since) && (!onlyOpen || l.out > 0));
  const groups = {};
  list.forEach(l => {
    const k = byWho ? (l.type === 'Camp' ? 'camp:' + l.to : 'p:' + l.who.toLowerCase() + '|' + l.dept) : (l.assetId || 'x:' + l.name.toLowerCase());
    const g = groups[k] || (groups[k] = { label: byWho ? (l.type === 'Camp' ? placeName(l.to) + ' (camp)' : l.who + (l.dept ? ' · ' + l.dept : '')) : l.name,
      code: byWho ? '' : l.code, n: 0, qty: 0, back: 0, lost: 0, left: 0, over: false, still: [] });
    g.n++; g.qty += l.qty; g.back += l.returned; g.lost += l.lost; g.left += l.out;
    if (l.out) { g.over = g.over || isOver(l); g.still.push(byWho ? `${l.name}${l.out > 1 ? ' ×' + l.out : ''}` : `${l.type === 'Camp' ? placeName(l.to) : l.who}${l.out > 1 ? ' ×' + l.out : ''}${l.due ? (isOver(l) ? ' · overdue' : ' · due ' + dayTime(l.due)) : ''}`); }
  });
  return { list: list, groups: Object.values(groups).sort((x, y) => (y.over - x.over) || (y.left - x.left) || x.label.localeCompare(y.label)) };
}
function renderLoanReport() {
  if (!L.rep || L.rep.key !== $('lnRepP').value) { loadLoanReport(); return; }
  const { list, groups } = reportRows(), sum = k => groups.reduce((n, g) => n + g[k], 0);
  $('lnRepTot').innerHTML = [['Lent', sum('qty')], ['Returned', sum('back')], ['Lost', sum('lost')], ['To collect', sum('left')]].map(t => `<div><b${t[0] === 'To collect' && t[1] ? ' style="color:#b35c00"' : ''}>${t[1]}</b>${t[0]}</div>`).join('');
  const head = $('lnRepG').value === 'who' ? 'Person or camp' : 'Item';
  $('lnRepBody').innerHTML = (L.rep.loading ? '<p class="muted">Updating…</p>' : '') + (L.rep.err ? `<div class="msg err">${esc(L.rep.err)}</div>` : '') +
    (groups.length ? `<table class="rpt"><thead><tr><th>${head}</th><th>Lent</th><th>Back</th><th>Lost</th><th>To collect</th></tr></thead><tbody>` +
      groups.map(g => `<tr><td><b>${esc(g.label)}</b>${g.code ? ` <span class="code4" style="font-size:10px">${esc(g.code)}</span>` : ''}${g.still.length ? `<div class="who">${g.still.map(esc).join('<br>')}</div>` : ''}</td>
        <td>${g.qty}</td><td>${g.back}</td><td>${g.lost || ''}</td><td class="left${g.over ? ' bad' : ''}">${g.left || '✓'}</td></tr>`).join('') + '</tbody></table>'
      : `<p class="muted">${L.rep.loading ? '' : 'Nothing was lent in this period.'}</p>`);
  $('lnRepCsv').disabled = !list.length;
}
['lnRepP', 'lnRepG', 'lnRepOpen'].forEach(id => $(id).onchange = renderLoanReport);
$('lnRepCsv').onclick = () => {
  const { list } = reportRows();
  const cell = v => { let t = String(v == null ? '' : v); if (/^[=+\-@]/.test(t)) t = "'" + t; return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
  const when = ms => ms ? new Date(ms).toLocaleString() : '';
  const rows = [['Loan', 'Item', 'Code', 'Type', 'Borrower', 'Department', 'From', 'To', 'Quantity', 'Back', 'Lost', 'To collect', 'Lent at', 'Lent by', 'Due', 'Status', 'Back at', 'Back by', 'Note']]
    .concat(list.map(l => [l.id, l.name, l.code, l.type === 'Camp' ? 'Other camp' : 'Person', l.who, l.dept, l.from ? placeName(l.from) : '', l.to ? placeName(l.to) : '', l.qty, l.returned, l.lost, l.out, when(l.outAt), l.outBy, when(l.due), l.status, when(l.backAt), l.backBy, l.note]));
  const blob = new Blob(['﻿' + rows.map(r => r.map(cell).join(',')).join('\r\n')], { type: 'text/csv' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'WWSC lending ' + new Date().toISOString().slice(0, 10) + '.csv';
  document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
};

$('asDel').onclick = async () => {
  const a = assetById(A.edit); if (!a) return;
  if (!await ask(`Delete ${a.name}${a.code ? ' (' + a.code + ')' : ''}?\n\nOnly for an item added by mistake. If it was thrown away or lost, set its condition to Retired or Missing instead, so its history stays.`, { ok: 'Delete', cancel: 'Keep it' })) return;
  try {
    const r = await post('assetDelete', a.id);
    setAssets(r.assets); setLoans(r.loans); A.edit = null; toast(`${a.name} deleted.`); renderAssets();
  } catch (e) { msg('asMsg', e.code === 'NETWORK' ? 'Deleting needs signal.' : e.message); }
};

/* Scanning asset stickers */
function startAssetCam() {
  const a = A.tagFor && assetById(A.tagFor);
  $('asScanHint').innerHTML = a ? `Scan the sticker for <b>${esc(a.name)}</b>.` : 'Scan an asset sticker to see the item, move it, or link a blank sticker to an item.';
  $('asScanRes').innerHTML = '';
  Cam.start('video3', 'camMsg3', c => onAssetCode(c));
  $('asCamBtn').textContent = 'Stop camera';
}
$('asCamBtn').onclick = () => { if (Cam.running && Cam.videoId === 'video3') { Cam.stop(); $('asCamBtn').textContent = 'Start camera'; } else startAssetCam(); };
$('asCodeGo').onclick = () => onAssetCode($('asCode').value);
$('asCode').onkeydown = e => { if (e.key === 'Enter') onAssetCode($('asCode').value); };
async function onAssetCode(raw) {
  const code = normaliseCode(raw);
  if (!code) return;
  $('asCode').value = '';
  const res = (cls, html) => { $('asScanRes').innerHTML = `<div class="msg ${cls}" style="margin-top:10px">${html}</div>`; };
  if (A.tagFor) {
    const a = assetById(A.tagFor);
    if (!isAssetCode(code)) { res('err', `${esc(code)} is not an asset sticker. Asset codes start with a department prefix, like ${esc(assetPrefixes()[a.dept] || 'QM')}-0012.`); feedback('Refused'); return; }
    const other = assetByCode(code);
    if (other && other.id !== a.id) { res('err', `${esc(code)} is already on ${esc(other.name)}.`); feedback('Refused'); return; }
    Cam.stop();
    try {
      const r = await post('assetTag', a.id, code);
      setAssets(r.assets); A.tagFor = ''; feedback('OK'); toast(`${code} is now on ${a.name}.`); openAsset(a.id);
    } catch (e) { res('err', esc(e.code === 'NETWORK' ? 'Tagging needs signal.' : e.message)); feedback('Refused'); }
    return;
  }
  const a = assetByCode(code);
  if (a) {
    feedback('OK'); Cam.stop();
    openAsset(a.id); return;
  }
  if (isAssetCode(code)) {
    feedback('Repeat'); Cam.stop();
    A.link = code; A.tab = 'list';
    $('asFDept').value = deptOfPrefix(code.split('-')[0]); $('asFTag').value = 'no'; $('asQ').value = '';
    renderAssets(); return;
  }
  feedback('Refused');
  res('err', S.tags[code] ? `${esc(code)} is a lorry tag, not an asset sticker. Use Scan > Look up for lorry tags.` : `${esc(code)} is not an asset sticker this app knows.`);
}

/* Import */
const AS_COLS = [['oldId', /^(item ?id|old ?id|asset ?id|id|no\.?)$/i], ['name', /^(item ?name|name|item|asset|description)/i], ['kind', /^(kind|track)/i],
  ['qty', /^(qty|quantity|count|pcs|amount)/i], ['dept', /^dep/i], ['loc', /^(loc|place|store|venue|where)/i], ['cond', /^(cond|status|state)/i], ['notes', /^(note|remark|comment)/i]];
const TRACK_WORDS = /walkie|radio|flood ?light|lantern|torch|hailer|megaphone|speaker|amplifier|mixer|microphone|projector|laptop|camera|generator|compressor|electric|rechargeable|cordless|jig ?saw|drill|grinder|karcher|pressure washer|measuring wheel|inverter|240v|first aid|aed|defib/i;
/** A guess when the spreadsheet has no Kind column: electronics and powered tools are tracked one by one. */
function suggestKind(name) { return TRACK_WORDS.test(name) ? 'Tracked' : 'Counted'; }
function readAssetTable(table) {
  if (!table.length) return [];
  const map = {};
  table[0].forEach((h, i) => { const k = AS_COLS.find(c => map[c[0]] === undefined && c[1].test(String(h).trim())); if (k) map[k[0]] = i; });
  if (map.name === undefined) return [{ problem: 'No "Name" column found. Keep the heading row when you copy.' }];
  return table.slice(1).map(r => {
    const g = k => map[k] === undefined ? '' : String(r[map[k]] == null ? '' : r[map[k]]).trim();
    const kindRaw = g('kind').toLowerCase();
    const row = { name: g('name'), kind: /^t/.test(kindRaw) ? 'Tracked' : /^c/.test(kindRaw) ? 'Counted' : suggestKind(g('name')), guessed: !/^[tc]/.test(kindRaw),
      qty: g('qty'), dept: g('dept'), loc: g('loc'), cond: g('cond'), notes: g('notes'), oldId: g('oldId') };
    return row;
  }).filter(r => r.name || r.dept || r.qty);
}
function showAssetImport(rows) {
  A.imp = rows.filter(r => !r.problem);
  const prob = rows.find(r => r.problem);
  const noName = A.imp.filter(r => !r.name).length;
  const tracked = A.imp.filter(r => r.kind === 'Tracked'), guessed = A.imp.filter(r => r.guessed).length;
  $('asPrev').innerHTML = prob ? `<div class="msg err">${esc(prob.problem)}</div>` : A.imp.length ? `
    <p style="margin:10px 0 0">${A.imp.length} row${A.imp.length > 1 ? 's' : ''}: ${tracked.length} tracked, ${A.imp.length - tracked.length} counted${guessed ? ` <span class="muted">(${guessed} kinds guessed from the name, marked *)</span>` : ''}${noName ? `. <b style="color:var(--bad)">${noName} without a name</b>` : ''}.</p>
    <div style="overflow-x:auto"><table class="uptable"><tr><th>Name</th><th>Kind</th><th>Qty</th><th>Dept</th><th>Place</th><th>Condition</th></tr>
    ${A.imp.slice(0, 200).map(r => `<tr><td>${esc(r.name) || '<span class="bad">?</span>'}</td><td>${esc(r.kind)}${r.guessed ? '*' : ''}</td><td>${esc(r.qty || 1)}</td><td>${esc(r.dept)}</td><td>${esc(r.loc)}</td><td>${esc(r.cond)}</td></tr>`).join('')}</table></div>
    ${A.imp.length > 200 ? `<p class="muted">…and ${A.imp.length - 200} more.</p>` : ''}` : '<p class="muted">Nothing found to import.</p>';
  $('asImpBtn').disabled = !A.imp.length || !!noName || !!prob;
  $('asImpBtn').textContent = A.imp.length ? `Import ${A.imp.length} row${A.imp.length > 1 ? 's' : ''}` : 'Import';
  msg('asImpMsg', '');
}
$('asPaste').oninput = () => showAssetImport(readAssetTable(parseTable($('asPaste').value)));
$('asFile').onchange = async () => {
  const f = $('asFile').files[0]; if (!f) return;
  try {
    let text;
    if (/\.xlsx?$/i.test(f.name)) {
      await loadScript('xlsx.mini.min.js', 'XLSX');
      const wb = XLSX.read(await f.arrayBuffer(), { type: 'array' });
      text = XLSX.utils.sheet_to_csv(wb.Sheets[wb.SheetNames[0]]);
    } else text = await f.text();
    $('asPaste').value = text;
    showAssetImport(readAssetTable(parseTable(text)));
  } catch (e) { msg('asImpMsg', 'Could not read that file: ' + e.message); }
  $('asFile').value = '';
};
$('asImpBtn').onclick = async () => {
  const b = $('asImpBtn'); b.disabled = true; b.textContent = 'Importing…';
  try {
    const r = await post('assetImport', A.imp.map(x => ({ name: x.name, kind: x.kind, qty: x.qty, dept: x.dept, loc: x.loc, cond: x.cond, notes: x.notes, oldId: x.oldId })));
    setAssets(r.assets);
    $('asPaste').value = ''; $('asPrev').innerHTML = ''; A.imp = [];
    toast(`${r.added} item${r.added === 1 ? '' : 's'} added${r.skipped ? `, ${r.skipped} already in the register` : ''}.`);
    assetTab('list');
  } catch (e) { msg('asImpMsg', e.code === 'NETWORK' ? 'Importing needs signal.' : e.message); b.disabled = false; b.textContent = 'Import'; }
};

/* Blank stickers */
$('asBBtn').onclick = async () => {
  const dept = $('asBDept').value, qty = +$('asBQty').value;
  if (!dept) { msg('asBMsg', 'Choose the department.'); return; }
  if (!await ask(`Set aside ${qty} ${assetPrefixes()[dept]} code${qty > 1 ? 's' : ''} and print them?`)) return;
  const b = $('asBBtn'); b.disabled = true;
  try {
    const r = await post('assetCodes', dept, qty);
    msg('asBMsg', `${r.codes[0]} to ${r.codes[r.codes.length - 1]} set aside.`, true);
    printAssetStickers(r.codes.map(c => ({ code: c, name: '' })));
  } catch (e) { msg('asBMsg', e.code === 'NETWORK' ? 'This needs signal.' : e.message); }
  b.disabled = false;
};

/** Asset sticker sizes. The choice is kept on this device, so the laptop with the printer remembers it. */
const ASSET_SIZES = {
  T: { page: 'T', scale: 0.62, dept: false, lines: 2, roll: 'For <b>3 × 5 cm hang tags</b>. Load the <b>DK-22210</b> roll (29 mm continuous), paper <b>29 × 38 mm</b>, scale 100%. Stick it with the top edge at the tag\'s far end, so the hole stays clear.' },
  S: { page: 'B', scale: 0.8, dept: false, lines: 2, roll: 'Load the <b>DK-22210</b> roll (29 mm continuous). In the print window choose paper <b>29 × 45 mm</b>, scale 100%.' },
  M: { page: 'C', scale: 1, dept: false, lines: 3, roll: 'Load <b>DK-11209</b> labels (29 × 62 mm), or the <b>DK-22210</b> roll with paper <b>29 × 62 mm</b>. Scale 100%.' },
  L: { page: 'A', scale: 1.35, dept: false, lines: 3, roll: 'Load the <b>DK-22223</b> roll (50 mm continuous). In the print window choose paper <b>50 × 65 mm</b>, scale 100%.' }
};
function showSizeHint() { document.querySelectorAll('.asSizeHint').forEach(el => { el.innerHTML = ASSET_SIZES[assetSize()].roll; }); }
function assetSize() { const z = LS.get('assetSize', 'M'); return ASSET_SIZES[z] ? z : 'M'; }
function setAssetSize(z) {
  if (!ASSET_SIZES[z]) return;
  LS.set('assetSize', z);
  document.querySelectorAll('.asSize').forEach(el => { el.value = z; });
  showSizeHint();
  if (A.edit) renderStkPrev();
}
document.querySelectorAll('.asSize').forEach(el => { el.value = assetSize(); el.onchange = () => setAssetSize(el.value); });
showSizeHint();

/** An asset sticker: QR, code, the item's name in bold (lines to write on if blank) and its department. */
function assetSticker(code, name, dept, size) {
  const z = ASSET_SIZES[size] ? size : assetSize(), cfg = ASSET_SIZES[z];
  const el = document.createElement('div');
  const n = String(name || '');
  const fs = (n.length <= 18 ? 3.6 : n.length <= 36 ? 3.1 : n.length <= 60 ? 2.7 : 2.3) * cfg.scale;
  el.className = 'stk stka ' + z;
  el.innerHTML = `${stickerTitle('QM', z === 'L' ? 'A' : 'B', false)}<div class="qr"></div><div class="cd">${esc(code)}</div>` +
    (n ? `<div class="anm" style="font-size:${fs.toFixed(2)}mm">${esc(n)}</div>` : `<div class="wl">${'<i></i>'.repeat(cfg.lines)}</div>`) +
    (cfg.dept ? `<div class="adp">${esc(dept || deptOfPrefix(String(code).split('-')[0]) || '')}</div>` : '');
  if (window.QRCode) new QRCode(el.querySelector('.qr'), { text: code, width: 256, height: 256, correctLevel: QRCode.CorrectLevel.M });
  return el;
}
function printAssetStickers(items) {
  if (!items.length) return;
  const z = assetSize();
  setPage(ASSET_SIZES[z].page);
  const area = $('print-area'); area.innerHTML = '';
  items.forEach(x => area.appendChild(assetSticker(x.code, x.name, x.dept || (assetByCode(x.code) || {}).dept, z)));
  setTimeout(() => window.print(), 300);
}

/** Look up (Scan tab) for an asset sticker: works without signal from the last update. */
function lookUpAsset(code) {
  const a = assetByCode(code), el = $('result');
  if (!a) {
    el.className = 'result Repeat';
    el.innerHTML = `<div class="head"><span class="code">${esc(code)}</span><span class="res">Blank sticker</span></div><div class="why">A ${esc(deptOfPrefix(code.split('-')[0]))} asset sticker not on any item yet. Link it in Assets > Scan.</div>`;
    feedback('Repeat'); return;
  }
  const lent = loansOf(a.id), out = personOut(a.id);
  const qty = a.kind === 'Counted' ? `${a.qty} in total${out ? ` · ${a.qty - out} here · ${out} lent out` : ''}` : (lent.some(l => l.type === 'Person') ? 'Lent out' : 'Not lent out');
  el.className = 'result lk st-' + (a.cond === 'OK' ? 'camp' : 'lorry');
  el.innerHTML = `<div class="lkhead"><span class="tagchip big asset">${esc(code)}</span><span class="pill">${esc(a.cond)}</span></div>
    <div class="lktitle"><div><div class="dept">${esc(a.name)}</div><div class="items">${esc(a.dept)} asset</div></div></div>
    ${lkGroup('Where', [['Location', placeName(a.loc)], [a.kind === 'Counted' ? 'Quantity' : 'Status', qty],
      ['Packed in', (b => b ? b.tag + (a.kind === 'Counted' ? ' ×' + b.assets.find(y => y.id === a.id).qty : '') : '')(boxOfAsset(a.id))],
      ['Box is now', (b => b ? boxWhere(b) : '')(boxOfAsset(a.id))]])}
    ${lkGroup('Lent out', lent.map(l => [l.type === 'Camp' ? 'Camp' : l.who + (l.dept ? ' (' + l.dept + ')' : ''),
      (l.type === 'Camp' ? placeName(l.from) + ' → ' + placeName(l.to) : '') + (l.qty > 1 ? ' ×' + l.out : '') + (l.due ? (isOver(l) ? ' · overdue ' : ' · due ') + dayTime(l.due) : '')]))}
    ${lkGroup('Notes', [['Notes', a.notes || '']])}
    ${canQM() ? '<div class="lkact"><button class="btn sm" id="lkAsset">Open in Assets</button><button class="btn sm" id="lkLend">Lend or return</button></div>' : ''}`;
  if ($('lkAsset')) $('lkAsset').onclick = () => { openView('assets'); openAsset(a.id); };
  if ($('lkLend')) $('lkLend').onclick = () => openLend(lent.length ? 'ret' : 'out');
  feedback('Repeat');
}

/* ---------- Settings (Admin) ---------- */

const ST = { admin: null, team: [], locs: [], zoneSite: '', editDept: null, editSite: null, editZone: null };
async function loadSettings() {
  try {
    ST.admin = await post('getAdmin');
    ST.team = await post('teamList');
    ST.locs = await post('locationList');
  } catch (e) { toast(e.message); return; }
  if (!ST.zoneSite || !ST.admin.sites.some(s => s.prefix === ST.zoneSite)) ST.zoneSite = (ST.admin.sites[0] || {}).prefix || '';
  $('stCamp').value = ST.admin.camp.camp; $('stPack').checked = ST.admin.camp.packingList;
  renderSettings();
}
function renderSettings() {
  if (!ST.admin) return;
  const a = ST.admin;
  $('stDepts').innerHTML = a.depts.map((d, i) => ST.editDept === i ? `<li class="deptedit">
      <div style="width:100%">
        <label class="f" for="deName">Name</label><input id="deName" maxlength="40" value="${esc(d.name)}">
        <div class="row">
          <div><label class="f" for="deCode">Check-in code</label>
            <div class="row" style="gap:6px"><input id="deCode" inputmode="numeric" maxlength="8" value="${esc(d.code)}"><button class="btn sm" id="deRand" style="flex:none">Random</button></div></div>
          <div style="flex:0 0 32%"><label class="f" for="dePre">Sticker prefix</label><input id="dePre" maxlength="5" value="${esc(d.prefix || '')}" autocapitalize="characters"></div>
        </div>
        <p class="muted" style="margin:6px 0 0">A new name or code signs out anyone using this department's check-in. A new name is carried over to its packing list, tags and assets. The prefix can't change once its stickers are in use.</p>
        <div class="row" style="margin-top:10px"><button class="btn primary" id="deSave">Save</button><button class="btn" id="deCancel">Cancel</button></div>
      </div></li>` : `<li class="${d.active ? '' : 'off'}"><span class="grow nm">${esc(d.name)}
      <div class="sub" style="margin-top:3px">Code <span class="code4" title="Check-in code">${esc(d.code || '----')}</span> · Prefix <span class="notag" title="Asset sticker prefix">${esc(d.prefix || '—')}</span></div></span>
    <button class="btn sm" data-dedit="${i}">Edit</button><button class="btn sm" data-dtog="${i}">${d.active ? 'Hide' : 'Show'}</button></li>`).join('');
  $('stDepts').querySelectorAll('[data-dedit]').forEach(b => b.onclick = () => { ST.editDept = +b.dataset.dedit; msg('stDeptMsg', ''); renderSettings(); $('deName').focus(); });
  if ($('deSave')) {
    const d = a.depts[ST.editDept];
    $('deRand').onclick = () => { $('deCode').value = String(Math.floor(100000 + Math.random() * 900000)); };
    $('dePre').oninput = () => { $('dePre').value = $('dePre').value.toUpperCase().replace(/[^A-Z]/g, ''); };
    $('deCode').oninput = () => { $('deCode').value = $('deCode').value.replace(/\D/g, ''); };
    $('deCancel').onclick = () => { ST.editDept = null; renderSettings(); };
    $('deSave').onclick = async () => {
      const v = { name: $('deName').value.trim(), code: $('deCode').value.trim(), prefix: $('dePre').value.trim() };
      if (!v.name) { msg('stDeptMsg', 'Type a department name.'); return; }
      if (!/^\d{6,8}$/.test(v.code)) { msg('stDeptMsg', 'The check-in code must be 6 to 8 digits.'); return; }
      if (v.name !== d.name && !await ask(`Rename ${d.name} to ${v.name}?\n\nIts packing list, tags and assets move to the new name.`)) return;
      $('deSave').disabled = true;
      const before = ST.admin;
      await stSave('stDeptMsg', 'saveDepartment', d.name, v);
      if (ST.admin !== before) ST.editDept = null;
      renderSettings();
    };
  }
  $('stDepts').querySelectorAll('[data-dtog]').forEach(b => b.onclick = () => { const d = a.depts[+b.dataset.dtog]; stSave('stDeptMsg', 'setDepartmentActive', d.name, !d.active); });
  // Camp sites
  $('stSites').innerHTML = a.sites.map((st, i) => ST.editSite === i ? `<li class="deptedit"><div style="width:100%">
      <div class="row">
        <div><label class="f" for="seName">Name</label><input id="seName" maxlength="40" value="${esc(st.name)}"></div>
        <div style="flex:0 0 26%"><label class="f" for="sePre">Letters</label><input id="sePre" maxlength="4" value="${esc(st.prefix)}" autocapitalize="characters"></div>
      </div>
      <label class="f" for="seCol">Sticker colour</label><select id="seCol">${a.colours.map(c => `<option ${c === st.colour ? 'selected' : ''}>${c}</option>`).join('')}</select>
      <div class="row" style="margin-top:10px"><button class="btn primary" id="seSave">Save</button><button class="btn" id="seCancel">Cancel</button></div>
    </div></li>` : `<li class="${st.active ? '' : 'off'}"><span class="grow nm"><span class="sitesw" style="background:${siteColour(st.colour)}"></span><b class="mono">${esc(st.prefix)}</b> ${esc(st.name)}<span class="pilltag">${st.zones.length} zone${st.zones.length === 1 ? '' : 's'}</span></span>
    <button class="btn sm" data-sedit="${i}">Edit</button>${st.active ? `<button class="btn sm" data-srm="${i}">Remove</button>` : `<button class="btn sm" data-son="${i}">Show</button>`}</li>`).join('') || '<li class="muted">No camp sites yet.</li>';
  fillSel($('snCol'), a.colours.map(c => [c, c]));
  $('stSites').querySelectorAll('[data-sedit]').forEach(b => b.onclick = () => { ST.editSite = +b.dataset.sedit; msg('stSiteMsg', ''); renderSettings(); });
  $('stSites').querySelectorAll('[data-srm]').forEach(b => b.onclick = async () => {
    const st = a.sites[+b.dataset.srm];
    if (!await ask(`Remove ${st.name} (${st.prefix})?\n\nIf tags, items or trips already use it, it is hidden instead, so its history stays.`)) return;
    try { const r = await post('removeSite', st.prefix); ST.admin = r; renderSettings(); msg('stSiteMsg', r.hidden ? `${st.name} is hidden: it already has tags or history. Tap Show to bring it back.` : `${st.name} removed.`, true); T.settings = null; T.loaded = false; refresh(true); loadPublic(); loadSettings(); }
    catch (e) { msg('stSiteMsg', e.message); }
  });
  $('stSites').querySelectorAll('[data-son]').forEach(b => b.onclick = () => stSave('stSiteMsg', 'setSiteActive', a.sites[+b.dataset.son].prefix, true));
  if ($('seSave')) {
    const st = a.sites[ST.editSite];
    $('sePre').oninput = () => { $('sePre').value = $('sePre').value.toUpperCase().replace(/[^A-Z]/g, ''); };
    $('seCancel').onclick = () => { ST.editSite = null; renderSettings(); };
    $('seSave').onclick = async () => {
      const v = { name: $('seName').value.trim(), prefix: $('sePre').value.trim(), colour: $('seCol').value };
      const before = ST.admin;
      await stSave('stSiteMsg', 'saveSite', st.prefix, v);
      if (ST.admin !== before) { ST.editSite = null; if (ST.zoneSite === st.prefix) ST.zoneSite = v.prefix; loadSettings(); }
      renderSettings();
    };
  }
  // Drop-off zones (only for sites in use)
  if (!a.sites.some(s => s.active && s.prefix === ST.zoneSite)) ST.zoneSite = (a.sites.find(s => s.active) || {}).prefix || '';
  $('stZoneSite').innerHTML = a.sites.filter(s => s.active).map(s => `<button class="chip ${s.prefix === ST.zoneSite ? 'on' : ''}" data-zs="${esc(s.prefix)}">${esc(s.name)} (${s.zones.length})</button>`).join('');
  $('stZoneSite').querySelectorAll('[data-zs]').forEach(b => b.onclick = () => { ST.zoneSite = b.dataset.zs; ST.editZone = null; renderSettings(); });
  const zones = (a.sites.find(s => s.prefix === ST.zoneSite) || { zones: [] }).zones;
  $('stZones').innerHTML = zones.map((z, i) => ST.editZone === i ? `<li class="deptedit"><div class="row" style="width:100%"><input id="zeName" maxlength="40" value="${esc(z)}"></div><div class="row" style="margin-top:8px"><button class="btn primary sm" id="zeSave">Save</button><button class="btn sm" id="zeCancel">Cancel</button><button class="btn sm" id="zeRemove" style="color:var(--bad)">Remove</button></div></li>` : `<li><span class="grow">${esc(z)}</span>
    <button class="btn sm" data-zedit="${i}">Edit</button><button class="btn sm" data-up="${i}" aria-label="Move ${esc(z)} up" ${i ? '' : 'disabled'}>↑</button><button class="btn sm" data-down="${i}" aria-label="Move ${esc(z)} down" ${i < zones.length - 1 ? '' : 'disabled'}>↓</button></li>`).join('') || '<li class="muted">No zones yet.</li>';
  $('stZones').querySelectorAll('[data-zedit]').forEach(b => b.onclick = () => { ST.editZone = +b.dataset.zedit; renderSettings(); $('zeName').focus(); });
  if ($('zeSave')) {
    const from = zones[ST.editZone];
    $('zeCancel').onclick = () => { ST.editZone = null; renderSettings(); };
    $('zeRemove').onclick = async () => { if (await ask(`Remove "${from}"?`)) { ST.editZone = null; sz(zones.filter(z => z !== from)); } };
    $('zeSave').onclick = async () => {
      const to = $('zeName').value.trim();
      if (!to || to === from) { ST.editZone = null; renderSettings(); return; }
      const before = ST.admin;
      await stSave('stZoneMsg', 'renameZone', ST.zoneSite, from, to);
      if (ST.admin !== before) ST.editZone = null;
      renderSettings();
    };
  }
  const sz = l => stSave('stZoneMsg', 'saveZones', ST.zoneSite, l);
  $('stZones').querySelectorAll('[data-up]').forEach(b => b.onclick = () => { const l = zones.slice(), i = +b.dataset.up; [l[i - 1], l[i]] = [l[i], l[i - 1]]; sz(l); });
  $('stZones').querySelectorAll('[data-down]').forEach(b => b.onclick = () => { const l = zones.slice(), i = +b.dataset.down; [l[i + 1], l[i]] = [l[i], l[i + 1]]; sz(l); });
  $('stTeam').innerHTML = ST.team.map((m, i) => `<li class="${m.active ? '' : 'off'}"><span class="grow nm">${esc(m.name)}<span class="pilltag">${esc(m.role)}</span>${m.locked ? '<span class="pilltag warn">Locked</span>' : ''}${m.hasPin ? '' : '<span class="pilltag warn">No PIN</span>'}</span><button class="btn sm" data-tedit="${i}">Edit</button></li>`).join('');
  $('stTeam').querySelectorAll('[data-tedit]').forEach(b => b.onclick = () => {
    const m = ST.team[+b.dataset.tedit];
    $('tmName').value = m.name; $('tmName').readOnly = true; $('tmRole').value = m.role; $('tmPin').value = ''; $('tmActive').checked = m.active;
    $('tmPin').placeholder = 'Leave blank to keep'; msg('stTeamMsg', m.locked ? 'Set a new PIN to unlock ' + m.name + '.' : '', true);
    $('tmSum').textContent = 'Editing ' + m.name; $('stTeamAdd').open = true;
    $('tmName').scrollIntoView({ block: 'center', behavior: 'smooth' });
  });
  $('stLocs').innerHTML = ST.locs.map((l, i) => `<li class="${l.active ? '' : 'off'}"><span class="grow nm"><b class="mono">${esc(l.id)}</b> ${esc(l.name)}<span class="pilltag">${esc(l.kind)}</span></span>
    <button class="btn sm" data-ledit="${i}">Edit</button><button class="btn sm" data-ltog="${i}">${l.active ? 'Hide' : 'Show'}</button></li>`).join('');
  $('stLocs').querySelectorAll('[data-ledit]').forEach(b => b.onclick = () => {
    const l = ST.locs[+b.dataset.ledit];
    $('plId').value = l.id; $('plId').readOnly = true; $('plName').value = l.name; $('plKind').value = l.kind;
    $('plSum').textContent = 'Editing ' + l.name; $('stLocAdd').open = true; $('plName').focus();
  });
  $('stLocs').querySelectorAll('[data-ltog]').forEach(b => b.onclick = () => { const l = ST.locs[+b.dataset.ltog]; saveLoc(Object.assign({}, l, { active: !l.active })); });
}
/** Saves one setting, shows the result, and refreshes what the rest of the app knows. */
async function stSave(msgEl, action, ...args) {
  try {
    const r = await post(action, ...args);
    if (r && r.depts) ST.admin = r;
    renderSettings(); msg(msgEl, 'Saved.', true);
    T.settings = null; T.loaded = false;
    refresh(true); loadPublic();
  } catch (e) { msg(msgEl, e.message); }
}
$('stCampSave').onclick = () => stSave('stCampMsg', 'saveCamp', { camp: $('stCamp').value, packingList: $('stPack').checked });
$('stAddDept').onclick = () => { const v = $('stNewDept').value.trim(); if (!v) return; $('stNewDept').value = ''; $('stDeptAdd').open = false; stSave('stDeptMsg', 'addDepartment', v); };
$('snPre').oninput = () => { $('snPre').value = $('snPre').value.toUpperCase().replace(/[^A-Z]/g, ''); };
$('snSave').onclick = async () => {
  const v = { name: $('snName').value.trim(), prefix: $('snPre').value.trim(), colour: $('snCol').value };
  if (!v.name || !v.prefix) { msg('stSiteMsg', 'Type the name and its letters.'); return; }
  const before = ST.admin;
  await stSave('stSiteMsg', 'saveSite', '', v);
  if (ST.admin !== before) { $('snName').value = ''; $('snPre').value = ''; $('stSiteAdd').open = false; ST.zoneSite = v.prefix; loadSettings(); }
};
$('stAddZone').onclick = () => {
  const v = $('stNewZone').value.trim(); if (!v) return;
  const zones = (ST.admin.sites.find(s => s.prefix === ST.zoneSite) || { zones: [] }).zones;
  $('stNewZone').value = ''; $('stZoneAdd').open = false; stSave('stZoneMsg', 'saveZones', ST.zoneSite, zones.concat(v));
};
function clearTeam() { $('tmSum').textContent = '+ Add a team member'; $('tmName').value = ''; $('tmName').readOnly = false; $('tmRole').value = 'Scanner'; $('tmPin').value = ''; $('tmActive').checked = true; $('tmPin').placeholder = 'Required for someone new'; }
$('tmClear').onclick = () => { clearTeam(); msg('stTeamMsg', ''); $('stTeamAdd').open = false; };
$('tmSave').onclick = async () => {
  try {
    ST.team = await post('teamSave', { name: $('tmName').value, role: $('tmRole').value, pin: $('tmPin').value || null, active: $('tmActive').checked });
    msg('stTeamMsg', 'Saved ' + $('tmName').value + '.', true); clearTeam(); $('stTeamAdd').open = false; renderSettings();
  } catch (e) { msg('stTeamMsg', e.message); }
};
async function saveLoc(l) {
  try { ST.locs = await post('locationSave', l); renderSettings(); msg('stLocMsg', 'Saved.', true); refresh(true); return true; }
  catch (e) { msg('stLocMsg', e.message); return false; }
}
function clearLoc() { $('plId').value = ''; $('plId').readOnly = false; $('plName').value = ''; $('plKind').value = 'Storeroom'; $('plSum').textContent = '+ Add a place'; $('stLocAdd').open = false; }
$('plCancel').onclick = () => { clearLoc(); msg('stLocMsg', ''); };
$('plSave').onclick = async () => { if (await saveLoc({ id: $('plId').value, name: $('plName').value, kind: $('plKind').value, active: true })) clearLoc(); };

/* ---------- Demo (used when config.js has no app link) ---------- */

/*
 * The demo runs the real server code (demo-server.js, built from the .gs files)
 * against a pretend Sheet held in memory. Nothing is saved; a reload starts afresh.
 */
const Demo = {
  handle(token, action, args) {
    return new Promise((ok, bad) => setTimeout(() => {
      try {
        if (!window.WWSC_DEMO_SERVER) throw Object.assign(new Error('Demo files are missing.'), { code: 'SERVER' });
        ok(JSON.parse(JSON.stringify(window.WWSC_DEMO_SERVER.call(token, action, args))));
      } catch (e) { if (e.code === 'SIGN_IN') signOut(e.message); bad(e); }
    }, 120));
  }
};

/* ---------- Start ---------- */

if (DEMO) $('demoNote').classList.remove('hidden');
/** Before sign-in: is online check-in open, and for which departments? */
async function loadPublic() {
  try {
    const r = await post('publicInfo');
    S.pub = r;
    $('dDept').innerHTML = r.depts.map(d => `<option>${esc(d)}</option>`).join('');
    $('deptEntry').classList.toggle('hidden', !r.packingList);
  } catch (e) { $('deptEntry').classList.add('hidden'); }
}
loadPublic();
if (S.auth && S.auth.expires && S.auth.expires < Date.now()) { S.auth = null; LS.del('auth'); }
derive();
if (S.auth && S.auth.role === 'Department') { go('dept'); deptRefresh(); }
else if (S.auth) { go('home'); refresh(true); flush(); }
else go('login');
setInterval(() => { if (S.auth && S.auth.role !== 'Department' && !document.hidden) { flush(); refresh(); } }, 8000);
window.addEventListener('online', () => { S.online = true; flush(true); });
if ('serviceWorker' in navigator && location.protocol === 'https:' && !/claude|anthropic/.test(location.hostname)) {
  navigator.serviceWorker.register('sw.js').catch(() => { });
}
