// ==UserScript==
// @name         AdminScheduleBackup
// @namespace    maywood.oscar.daysheet
// @version      1.3.0
// @description  Keeps a rolling backup of the Oscar "Doctors" group day sheet (today + the next few days) so the clinic can still see who is booked, with phone numbers, when Oscar is down.
// @match        https://maywoodmedicalclinic.openosp.ca/oscar/provider/providercontrol.jsp*
// @match        https://maywoodmedicalclinic.openosp.ca/oscar/provider/appointmentprovideradminday.jsp*
// @noframes
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_download
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// @updateURL    https://github.com/maywoodmedical/Oscar/raw/refs/heads/main/AdminScheduleBackup.user.js
// @downloadURL  https://github.com/maywoodmedical/Oscar/raw/refs/heads/main/AdminScheduleBackup.user.js
// ==/UserScript==

 /* INSTALL NOTE =======================================
One-time setup so the offline file saves on its own (Firefox):
- In the Tampermonkey Dashboard, go to Settings and set Config mode to Advanced.
- Under Downloads BETA, set Download Mode to Browser API. In the whitelisted file extensions box, add /\.html$/. Firefox will ask once to allow downloads; approve it.
- In Firefox settings, turn off "Always ask you where to save files". If you leave it on, you'll get a save prompt every time the file updates.
======================================================== */

(function () {
  'use strict';

  /* ======================= SETTINGS ======================= */
  const CONFIG = {
    GROUP_NAME: 'Doctors',      // only cache when this group is selected
    DAYS_AHEAD: 3,              // also pre-cache the next N days (3 covers Fri -> Mon)
    REFRESH_MINUTES: 20,        // background re-fetch interval while an Oscar schedule tab is open
    KEEP_PAST_DAYS: 1,          // keep yesterday's sheet, delete anything older
    AUTO_SAVE_FILE: true,       // also write an offline HTML file into Downloads
    FILE_NAME: 'Oscar_DaySheet_Backup.html',
    FILE_SAVE_MIN_MINUTES: 10,  // don't rewrite the file more often than this
    STALE_HOURS: 2,             // viewer shows a warning when a sheet is older than this
  };
  /* ======================================================== */

  const P = 'ds:';
  const KEY = {
    day: (d) => `${P}day:${d}`,
    css: `${P}css`,
    tmpl: `${P}template`,
    lastBg: `${P}lastBg`,
    fileHash: `${P}fileHash`,
    fileAt: `${P}fileAt`,
  };
  const TIME_RE = /^\s*(\d{1,2}):(\d{2})\s*$/;
  const APPT_RE = /appointment_?no=(\d+)|appointmentNo=(\d+)/i;
  const PHONE_RE = /(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g;
  const UI_ID = 'ds-backup-ui';

  const pad = (n) => String(n).padStart(2, '0');
  const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = (...a) => console.log('[DaySheet backup]', ...a);

  /* ---------------- page inspection ---------------- */

  function docDate(doc, url) {
    try {
      const u = new URL(url, location.href);
      const y = u.searchParams.get('year'), m = u.searchParams.get('month'), d = u.searchParams.get('day');
      if (y && m && d) return `${y}-${pad(m)}-${pad(d)}`;
    } catch (e) { /* ignore */ }
    const head = (doc.body ? doc.body.textContent : '').slice(0, 3000);
    const m2 = head.match(/\b(20\d\d)-(\d\d)-(\d\d)\b/);
    return m2 ? `${m2[1]}-${m2[2]}-${m2[3]}` : ymd(new Date());
  }

  function groupName(doc) {
    const sel = doc.querySelector('select[name="mygroup_no"]') ||
      [...doc.querySelectorAll('select')].find((s) => [...s.options].some((o) => o.text.trim() === CONFIG.GROUP_NAME));
    if (!sel) return null;
    const opt = sel.options[sel.selectedIndex] || [...sel.options].find((o) => o.hasAttribute('selected'));
    return opt ? opt.text.trim() : null;
  }

  function isSingleProviderView(url) {
    try { return new URL(url, location.href).searchParams.get('view') === '1'; } catch (e) { return false; }
  }

  // A schedule time cell: Oscar marks them class="scheduleTime00" / "scheduleTimeNot00".
  // Fall back to plain "08:30" text in case the class is missing.
  const TIME_START_RE = /^\s*(\d{1,2}):(\d{2})(?!\d)/;
  function cellTime(td) {
    const t = td.textContent.replace(/ /g, ' ').trim();
    if (/scheduleTime/i.test(td.className || '')) { const m = t.match(TIME_START_RE); if (m) return `${pad(m[1])}:${m[2]}`; }
    if (TIME_RE.test(t)) { const m = t.match(TIME_START_RE); return `${pad(m[1])}:${m[2]}`; }
    return null;
  }

  // Find the time label (e.g. "08:30") on the same schedule row as an element.
  function timeOfRow(el) {
    let tr = el.closest('tr');
    while (tr) {
      for (const td of tr.cells) {
        const time = cellTime(td);
        if (time) return { time, table: tr.closest('table') };
      }
      tr = tr.parentElement ? tr.parentElement.closest('tr') : null;
    }
    return null;
  }

  function cleanProv(t) {
    t = (t || '').replace(/\s+/g, ' ').trim();
    t = t.replace(/^W\s*S\s*/, '').replace(/\[not on schedule\]/i, '').trim()
      .replace(/\(\d+\)\s*\*?\s*$/, '').replace(/\*\s*$/, '').trim();
    if (!t || t.length > 60 || TIME_RE.test(t) || /^\d+$/.test(t)) return '';
    return t;
  }

  // Best-effort: find the doctor's name heading above a schedule table.
  function providerLabel(table, idx) {
    let el = table;
    for (let depth = 0; el && depth < 6; depth++, el = el.parentElement) {
      let sib = el.previousElementSibling;
      while (sib) {
        const t = cleanProv(sib.textContent);
        if (t) return t;
        sib = sib.previousElementSibling;
      }
      if (el.tagName === 'TD' && el.parentElement) {
        let row = el.parentElement.previousElementSibling;
        while (row) {
          const c = row.cells && row.cells[el.cellIndex];
          if (c) { const t = cleanProv(c.textContent); if (t) return t; }
          row = row.previousElementSibling;
        }
      }
    }
    return `Doctor column ${idx + 1}`;
  }

  function normPhone(p) {
    const d = p.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
    return d.length === 10 ? `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}` : p.trim();
  }

  function parseCell(td) {
    const clone = td.cloneNode(true);
    clone.querySelectorAll('script,style').forEach((n) => n.remove());
    const text = clone.textContent.replace(/\s+/g, ' ').trim();
    const parts = text.split('|').map((s) => s.trim()).filter(Boolean);
    const name = parts[0] || '';
    const detail = parts.slice(1).filter((p) => !/^-?(E|B|M|Rx)$/i.test(p)).join(' | ');
    const titles = [...td.querySelectorAll('[title]')].map((e) => e.getAttribute('title') || '').join(' ');
    const phones = [...new Set(((text + ' ' + titles).match(PHONE_RE) || []).map(normPhone))];
    // Oscar puts a hidden cake icon in every booking; it is only real when the birthday matches the day.
    const status = [...td.querySelectorAll('img')]
      .filter((i) => {
        const cake = i.closest('.birthday-cake');
        return !cake || cake.getAttribute('data-month') === cake.getAttribute('data-bday');
      })
      .map((i) => (i.getAttribute('title') || i.getAttribute('alt') || '').trim())
      .filter(Boolean).join(', ');
    return { name, detail, phones, status, title: titles.replace(/\s+/g, ' ').trim().slice(0, 400) };
  }

  function extract(doc, url, source) {
    const date = docDate(doc, url);
    const group = groupName(doc);
    if (group && group !== CONFIG.GROUP_NAME) return { skip: `group is "${group}", not "${CONFIG.GROUP_NAME}"` };
    if (isSingleProviderView(url)) return { skip: 'single-provider view' };
    const timeCells = [...doc.querySelectorAll('td')].filter((td) => cellTime(td)).length;
    if (timeCells < 5) return { skip: 'no schedule grid found (logged out or Oscar error page?)' };

    // Oscar marks each booking cell <td class="appt">. Fallback: group links by appointment number.
    const found = []; // [id, td]
    const apptTds = [...doc.querySelectorAll('td.appt')];
    if (apptTds.length) {
      apptTds.forEach((td, i) => {
        const m = td.innerHTML.match(APPT_RE);
        found.push([m ? (m[1] || m[2]) : `cell${i}`, td]);
      });
    } else {
      const byAppt = new Map();
      doc.querySelectorAll('a').forEach((a) => {
        const s = (a.getAttribute('href') || '') + ' ' + (a.getAttribute('onclick') || '');
        const m = s.match(APPT_RE);
        if (!m) return;
        const id = m[1] || m[2];
        if (!byAppt.has(id)) byAppt.set(id, []);
        byAppt.get(id).push(a);
      });
      for (const [id, anchors] of byAppt) {
        let td = anchors[0].closest('td');
        while (td && !anchors.every((a) => td.contains(a))) td = td.parentElement ? td.parentElement.closest('td') : null;
        if (td) found.push([id, td]);
      }
    }

    const tables = [];
    const appts = [];
    for (const [id, td] of found) {
      const row = timeOfRow(td);
      if (!row) continue;
      let idx = tables.indexOf(row.table);
      if (idx < 0) { tables.push(row.table); idx = tables.length - 1; }
      appts.push({ id, time: row.time, col: idx, ...parseCell(td) });
    }
    const providers = tables.map((t, i) => providerLabel(t, i));
    appts.forEach((a) => { a.provider = providers[a.col]; delete a.col; });
    appts.sort((a, b) => a.time.localeCompare(b.time) || a.provider.localeCompare(b.provider));
    return { date, group, source, savedAt: Date.now(), providers, appts };
  }

  /* ---------------- snapshot of the original layout ---------------- */

  function collectCss() {
    let out = '';
    for (const sh of document.styleSheets) {
      if (sh.ownerNode && sh.ownerNode.tagName === 'STYLE') continue; // inline <style> stays in the snapshot
      try { out += [...sh.cssRules].map((r) => r.cssText).join('\n') + '\n'; } catch (e) { /* cross-origin */ }
    }
    return out;
  }

  function buildSnapshot(doc, css) {
    const root = doc.documentElement.cloneNode(true);
    root.querySelectorAll(`#${UI_ID}, script, noscript, iframe, object, embed, link, meta[http-equiv]`).forEach((n) => n.remove());
    root.querySelectorAll('img').forEach((img) => {
      const t = (img.getAttribute('title') || img.getAttribute('alt') || '').slice(0, 20);
      const s = doc.createElement('span');
      if (t) { s.textContent = `[${t}]`; s.style.fontSize = '9px'; }
      img.replaceWith(s);
    });
    root.querySelectorAll('*').forEach((el) => {
      for (const a of [...el.attributes]) if (/^on/i.test(a.name)) el.removeAttribute(a.name);
      if (el.tagName === 'A') el.removeAttribute('href');
      if (el.tagName === 'FORM') el.removeAttribute('action');
    });
    let head = root.querySelector('head');
    if (!head) { head = doc.createElement('head'); root.prepend(head); }
    const style = doc.createElement('style');
    style.textContent = css || '';
    head.prepend(style);
    const html = '<!DOCTYPE html>' + root.outerHTML;
    return html.length > 4e6 ? '' : html;
  }

  /* ---------------- storage ---------------- */

  function saveDay(rec, snapshot) {
    rec.snapshot = rec.appts.length ? snapshot : '';
    GM_setValue(KEY.day(rec.date), JSON.stringify(rec)); // stored as text: Firefox/Tampermonkey mangles nested lists
    log(`saved ${rec.date}: ${rec.appts.length} appointments (${rec.source})`);
  }

  // Accepts records saved by any version: whole record as text, or lists that came back as text.
  function normalizeRec(r) {
    try {
      if (typeof r === 'string') r = JSON.parse(r);
      if (!r || typeof r !== 'object') return null;
      for (const k of ['appts', 'providers']) {
        if (typeof r[k] === 'string') r[k] = JSON.parse(r[k]);
        if (!Array.isArray(r[k])) r[k] = r[k] ? Object.values(r[k]) : [];
      }
      r.appts = r.appts.map((a) => {
        if (typeof a === 'string') a = JSON.parse(a);
        if (typeof a.phones === 'string') { try { a.phones = JSON.parse(a.phones); } catch (e) { a.phones = [a.phones]; } }
        if (!Array.isArray(a.phones)) a.phones = a.phones ? Object.values(a.phones) : [];
        return a;
      });
      return r;
    } catch (e) { log('unreadable cached record', e); return null; }
  }

  function loadDays() {
    const cutoff = ymd(addDays(new Date(), -CONFIG.KEEP_PAST_DAYS));
    return GM_listValues()
      .filter((k) => k.startsWith(P + 'day:'))
      .map((k) => normalizeRec(GM_getValue(k)))
      .filter((r) => r && r.date >= cutoff)
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  function prune() {
    const cutoff = ymd(addDays(new Date(), -CONFIG.KEEP_PAST_DAYS));
    GM_listValues().filter((k) => k.startsWith(P + 'day:') && k.slice((P + 'day:').length) < cutoff)
      .forEach((k) => GM_deleteValue(k));
  }

  /* ---------------- capture + background refresh ---------------- */

  // Read-only day-view URL. Only these parameters are kept, so a status-change link that is
  // sitting in the address bar (dboperation=updateapptstatus...) is never re-sent.
  function scheduleUrl(base, dateStr) {
    const src = new URL(base, location.href);
    const u = new URL(src.origin + src.pathname.replace(/[^/]*$/, 'providercontrol.jsp'));
    const [y, m, d] = dateStr.split('-').map(Number);
    u.searchParams.set('year', y);
    u.searchParams.set('month', m);
    u.searchParams.set('day', d);
    u.searchParams.set('view', '0');
    u.searchParams.set('displaymode', 'day');
    u.searchParams.set('dboperation', 'searchappointmentday');
    u.searchParams.set('viewall', src.searchParams.get('viewall') || '0');
    const tok = src.searchParams.get('CSRF-TOKEN');
    if (tok) u.searchParams.set('CSRF-TOKEN', tok);
    return u.href;
  }

  async function fetchDay(dateStr, source) {
    const url = scheduleUrl(GM_getValue(KEY.tmpl) || location.href, dateStr);
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) return { skip: `HTTP ${res.status}` };
    const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
    const rec = extract(doc, url, source);
    if (!rec.skip) rec.doc = doc;
    return rec;
  }

  // The layout copy comes from the page on screen. The call list is read from Oscar's own
  // HTML for the same day, because Cortico and other add-ons change the page after it loads.
  async function captureLive() {
    const live = extract(document, location.href, 'opened in Oscar');
    if (live.skip) { log('not cached:', live.skip); return false; }
    const css = collectCss();
    if (css) GM_setValue(KEY.css, css);
    GM_setValue(KEY.tmpl, location.href);
    let rec = live;
    try {
      const server = await fetchDay(live.date, 'opened in Oscar');
      if (!server.skip && server.appts.length >= live.appts.length) { delete server.doc; rec = server; }
    } catch (e) { log('server copy failed, using on-screen page', e); }
    const snap = buildSnapshot(document, css);
    rec.snapshot = snap;
    GM_setValue(KEY.day(rec.date), JSON.stringify(rec)); // stored as text: Firefox/Tampermonkey mangles nested lists
    log(`saved ${rec.date}: ${rec.appts.length} appointments (${rec.source})`);
    return true;
  }

  async function bgRefresh(force) {
    const now = Date.now();
    if (!force && now - GM_getValue(KEY.lastBg, 0) < CONFIG.REFRESH_MINUTES * 60e3) return;
    GM_setValue(KEY.lastBg, now); // acts as a lock so several open tabs don't all fetch
    if (!GM_getValue(KEY.tmpl)) { log('no schedule URL learned yet; open the Schedule once'); return; }
    const css = GM_getValue(KEY.css, '');
    let ok = 0;
    for (let i = 0; i <= CONFIG.DAYS_AHEAD; i++) {
      const d = addDays(new Date(), i);
      try {
        const rec = await fetchDay(ymd(d), 'auto-refreshed');
        if (rec.skip) { log(`${ymd(d)} not cached:`, rec.skip); continue; }
        const doc = rec.doc; delete rec.doc;
        saveDay(rec, buildSnapshot(doc, css));
        ok++;
      } catch (e) {
        log(`fetch ${ymd(d)} error`, e);
      }
      await sleep(1500);
    }
    prune();
    if (ok) maybeSaveFile(false);
    updateBadge();
  }

  /* ---------------- offline viewer (self-contained HTML) ---------------- */

  function buildViewerHtml(days) {
    const data = JSON.stringify({ days, staleHours: CONFIG.STALE_HOURS, builtAt: Date.now() }).replace(/</g, '\\u003c');
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Oscar day sheet backup</title>
<style>
*{box-sizing:border-box}body{margin:0;font:14px/1.4 system-ui,Segoe UI,Arial,sans-serif;color:#1d2433;background:#f5f6f8}
header{position:sticky;top:0;z-index:2;background:#1f3a68;color:#fff;padding:10px 16px}
h1{font-size:17px;margin:0 0 6px}#meta{font-size:12px;opacity:.9}
.bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:8px}
button{font:inherit;border:1px solid #b9c3d6;background:#fff;color:#1d2433;border-radius:6px;padding:4px 10px;cursor:pointer}
button.on{background:#ffd45c;border-color:#e0b100;font-weight:600}
input[type=search]{font:inherit;padding:4px 8px;border-radius:6px;border:1px solid #b9c3d6;min-width:240px}
label{font-size:13px}.warn{background:#fff3cd;color:#664d03;padding:8px 16px;border-bottom:1px solid #f0d68a}
main{padding:12px 16px}table{border-collapse:collapse;width:100%;background:#fff}
th,td{border-bottom:1px solid #e3e6ec;padding:5px 8px;text-align:left;vertical-align:top}
th{background:#eef1f6;position:sticky;top:0}td.t{font-variant-numeric:tabular-nums;white-space:nowrap;font-weight:600}
td.ph a{white-space:nowrap;color:#0b57d0;font-weight:600}tr.x td{color:#8a8f99;text-decoration:line-through}
.st{font-size:12px;color:#5b6475}.count{font-size:12px;margin:0 0 8px;color:#5b6475}
iframe{width:100%;height:calc(100vh - 150px);border:1px solid #ccd;background:#fff}
select{font:inherit;padding:4px 6px;border-radius:6px;border:1px solid #b9c3d6;max-width:280px}
section.doc{margin:0 0 22px}section.doc h2{font-size:16px;margin:0 0 6px;color:#1f3a68}section.doc h2 small{font-weight:400;color:#5b6475;font-size:12px}
@media print{header,.warn,.count{display:none}main{padding:0}body{background:#fff}th{position:static}
section.doc+section.doc{break-before:page}td.ph a{color:#000;text-decoration:none}tr{break-inside:avoid}iframe{height:auto}}
</style></head><body>
<header><h1>Oscar day sheet backup (read-only)</h1><div id="meta"></div>
<div class="bar" id="tabs"></div>
<div class="bar"><button id="vList">Call list</button><button id="vLayout">Original layout</button>
<label>Doctor: <select id="doc"></select></label>
<input type="search" id="q" placeholder="Filter: patient, phone, doctor, reason">
<label><input type="checkbox" id="hideX" checked> Hide cancelled / no-show</label>
<button onclick="print()">Print</button></div></header>
<div id="warn"></div><main id="main"></main>
<script>
const D=${data};
const days=D.days.map(d=>{for(const k of ['appts','providers']){if(typeof d[k]==='string'){try{d[k]=JSON.parse(d[k])}catch(e){d[k]=[]}}if(!Array.isArray(d[k]))d[k]=[]}d.appts.forEach(a=>{if(!Array.isArray(a.phones))a.phones=a.phones?[String(a.phones)]:[]});return d});const today=new Date();const p=n=>String(n).padStart(2,'0');
const todayStr=today.getFullYear()+'-'+p(today.getMonth()+1)+'-'+p(today.getDate());
let cur=(days.find(d=>d.date>=todayStr)||days[days.length-1]||{}).date, view='list', docSel='__group';
const esc=s=>String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const fmtDate=s=>{const [y,m,d]=s.split('-').map(Number);return new Date(y,m-1,d).toLocaleDateString(undefined,{weekday:'short',month:'short',day:'numeric'})};
const isX=a=>/cancel|no.?show/i.test(a.status+' '+a.title);
function render(){const m=document.getElementById('main');m.innerHTML='';try{draw()}catch(e){m.innerHTML='<p>Could not show this view: '+esc(e.message)+'</p>'}}
function draw(){
  const tabs=document.getElementById('tabs');
  tabs.innerHTML=days.map(d=>'<button data-d="'+d.date+'" class="'+(d.date===cur?'on':'')+'">'+fmtDate(d.date)+(d.date===todayStr?' (today)':'')+' · '+d.appts.length+'</button>').join('')||'No cached days.';
  tabs.querySelectorAll('button').forEach(b=>b.onclick=()=>{cur=b.dataset.d;render()});
  document.getElementById('vList').className=view==='list'?'on':'';
  document.getElementById('vLayout').className=view==='layout'?'on':'';
  const day=days.find(d=>d.date===cur);const main=document.getElementById('main');const warn=document.getElementById('warn');
  if(!day){main.innerHTML='<p>Nothing cached yet.</p>';return}
  const age=(Date.now()-day.savedAt)/36e5;
  document.getElementById('meta').textContent='Showing '+fmtDate(day.date)+' · group: '+(day.group||'?')+' · saved '+new Date(day.savedAt).toLocaleString()+' ('+day.source+') · file built '+new Date(D.builtAt).toLocaleString();
  warn.innerHTML=age>D.staleHours?'<div class="warn">This sheet was last saved '+age.toFixed(1)+' hours ago. Bookings made after that are not shown.</div>':'';
  document.getElementById('doc').parentElement.style.display=view==='layout'?'none':'';
  if(view==='layout'){
    if(!day.snapshot){main.innerHTML='<p>No layout snapshot for this day.</p>';return}
    main.innerHTML='<iframe sandbox="" id="snap"></iframe>';document.getElementById('snap').srcdoc=day.snapshot;return;
  }
  const q=document.getElementById('q').value.trim().toLowerCase();const hx=document.getElementById('hideX').checked;
  // doctor menu: grouped / by time / one doctor (kept when switching days if that doctor works that day)
  const docs=[...new Set([...(day.providers||[]),...day.appts.map(a=>a.provider)])].filter(n=>day.appts.some(a=>a.provider===n&&(!hx||!isX(a))));
  if(docSel.indexOf('__')!==0&&!docs.includes(docSel))docSel='__group';
  const sel=document.getElementById('doc');
  sel.innerHTML='<option value="__group">All doctors, grouped by doctor</option><option value="__time">All doctors, by time</option>'+
    docs.map(n=>'<option value="'+esc(n)+'">'+esc(n)+' ('+day.appts.filter(a=>a.provider===n&&(!hx||!isX(a))).length+')</option>').join('');
  sel.value=docSel;
  const rows=day.appts.filter(a=>(!hx||!isX(a))&&(!q||[a.name,a.provider,a.detail,a.phones.join(' '),a.time].join(' ').toLowerCase().includes(q)));
  const saved='saved '+new Date(day.savedAt).toLocaleString();
  const table=(list,showDoc)=>'<table><thead><tr><th>Time</th>'+(showDoc?'<th>Doctor</th>':'')+'<th>Patient</th><th>Phone</th><th>Reason / notes</th><th>Status</th></tr></thead><tbody>'+
   list.map(a=>'<tr class="'+(isX(a)?'x':'')+'"><td class="t">'+esc(a.time)+'</td>'+(showDoc?'<td>'+esc(a.provider)+'</td>':'')+'<td>'+esc(a.name)+'</td><td class="ph">'+
   (a.phones.length?a.phones.map(ph=>'<a href="tel:'+ph.replace(/\\D/g,'')+'">'+esc(ph)+'</a>').join('<br>'):'<span class="st">see chart</span>')+
   '</td><td>'+esc(a.detail)+'</td><td class="st">'+esc(a.status)+'</td></tr>').join('')+'</tbody></table>';
  const section=(title,list,showDoc)=>'<section class="doc"><h2>'+esc(title)+' — '+fmtDate(day.date)+' <small>· '+list.length+' booking'+(list.length===1?'':'s')+' · '+saved+'</small></h2>'+table(list,showDoc)+'</section>';
  let html='<p class="count">'+rows.length+' of '+day.appts.length+' bookings shown</p>';
  if(docSel==='__time') html+=section('All doctors',rows,true);
  else if(docSel==='__group') html+=docs.map(n=>rows.filter(a=>a.provider===n)).filter(l=>l.length).map(l=>section(l[0].provider,l,false)).join('')||'<p>No bookings match.</p>';
  else html+=section(docSel,rows.filter(a=>a.provider===docSel),false);
  main.innerHTML=html;
}
document.getElementById('vList').onclick=()=>{view='list';render()};
document.getElementById('vLayout').onclick=()=>{view='layout';render()};
document.getElementById('q').oninput=render;document.getElementById('doc').onchange=e=>{docSel=e.target.value;render()};document.getElementById('hideX').onchange=render;
render();
<\/script></body></html>`;
  }

  function simpleHash(s) {
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return String(h);
  }

  function anchorDownload(blob) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = CONFIG.FILE_NAME;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  function maybeSaveFile(force) {
    if (!CONFIG.AUTO_SAVE_FILE && !force) return;
    const days = loadDays();
    if (!days.length) { if (force) toast('Nothing cached yet - open the Doctors schedule first.'); return; }
    const hash = simpleHash(JSON.stringify(days.map((d) => [d.date, d.appts])));
    if (!force) {
      if (hash === GM_getValue(KEY.fileHash)) return;
      if (Date.now() - GM_getValue(KEY.fileAt, 0) < CONFIG.FILE_SAVE_MIN_MINUTES * 60e3) return;
    }
    const blob = new Blob([buildViewerHtml(days)], { type: 'text/html' });
    const done = () => { GM_setValue(KEY.fileHash, hash); GM_setValue(KEY.fileAt, Date.now()); };
    try {
      GM_download({
        url: blob,
        name: CONFIG.FILE_NAME,
        conflictAction: 'overwrite',
        saveAs: false,
        onload: () => { done(); log('offline file saved to Downloads'); if (force) toast('Saved ' + CONFIG.FILE_NAME + ' to Downloads'); },
        onerror: (e) => {
          log('GM_download failed', e);
          if (force) { anchorDownload(blob); done(); }
          else toast('Day sheet backup: could not write the offline file (' + (e && e.error) + '). See setup notes.');
        },
      });
    } catch (e) {
      log('GM_download threw', e);
      if (force) { anchorDownload(blob); done(); }
    }
  }

  function openViewer() {
    const days = loadDays();
    if (!days.length) { toast('Nothing cached yet - open the Doctors schedule first.'); return; }
    const url = URL.createObjectURL(new Blob([buildViewerHtml(days)], { type: 'text/html' }));
    window.open(url, '_blank');
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  /* ---------------- small on-page UI ---------------- */

  let badge;
  function toast(msg) {
    const t = document.createElement('div');
    t.textContent = msg;
    Object.assign(t.style, { position: 'fixed', left: '12px', bottom: '56px', zIndex: 99999, background: '#1f3a68', color: '#fff',
      padding: '8px 12px', borderRadius: '6px', font: '13px system-ui,Arial', maxWidth: '420px', boxShadow: '0 2px 8px rgba(0,0,0,.3)' });
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 6000);
  }

  function updateBadge() {
    if (!badge) return;
    const days = loadDays();
    const todayRec = days.find((d) => d.date === ymd(new Date()));
    badge.title = days.length
      ? 'Cached: ' + days.map((d) => `${d.date} (${d.appts.length}, ${new Date(d.savedAt).toLocaleTimeString()})`).join('\n')
      : 'Nothing cached yet';
    badge.textContent = '📋 Backup' + (todayRec ? ` · ${new Date(todayRec.savedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : '');
  }

  function addUi(oscarDown) {
    const wrap = document.createElement('div');
    wrap.id = UI_ID;
    Object.assign(wrap.style, { position: 'fixed', left: '12px', bottom: '12px', zIndex: 99998, display: 'flex', gap: '6px' });
    badge = document.createElement('button');
    Object.assign(badge.style, { font: '12px system-ui,Arial', padding: '5px 10px', borderRadius: '6px', cursor: 'pointer',
      border: '1px solid #8aa0c8', background: oscarDown ? '#ffd45c' : '#fff', boxShadow: '0 1px 4px rgba(0,0,0,.25)' });
    badge.onclick = openViewer;
    wrap.appendChild(badge);
    document.body.appendChild(wrap);
    updateBadge();
    if (oscarDown) {
      badge.textContent = '📋 Oscar schedule unavailable – open cached day sheet';
      badge.style.fontSize = '15px';
    }
  }

  /* ---------------- start ---------------- */

  GM_registerMenuCommand('Open cached day sheet', openViewer);
  GM_registerMenuCommand('Save offline file to Downloads now', () => maybeSaveFile(true));
  GM_registerMenuCommand('Refresh cache now (today + upcoming)', () => bgRefresh(true).then(() => toast('Day sheet cache refreshed')));
  GM_registerMenuCommand('Show what was found on this page', async () => {
    const live = extract(document, location.href, 'test');
    if (live.skip) { alert('Not cached: ' + live.skip); return; }
    let server;
    try { server = await fetchDay(live.date, 'test'); } catch (e) { server = { skip: String(e) }; }
    const r = server.skip ? live : server;
    alert(`Date ${r.date}, group ${r.group}\n` +
      `Bookings read from screen: ${live.appts.length}; from Oscar's HTML: ${server.skip ? 'failed - ' + server.skip : server.appts.length}\n` +
      `Doctors: ${r.providers.join(', ')}\n\nFirst few:\n` +
      r.appts.slice(0, 8).map((a) => `${a.time}  ${a.provider}  ${a.name}  ${a.phones.join(', ')}`).join('\n'));
  });
  GM_registerMenuCommand('Clear cached day sheets', () => {
    if (!confirm('Delete all cached day sheets from this browser?')) return;
    GM_listValues().filter((k) => k.startsWith(P)).forEach((k) => GM_deleteValue(k));
    updateBadge();
  });

  (async () => {
    const captured = await captureLive();
    prune();
    addUi(!captured && loadDays().length > 0 && !document.querySelector('select'));
    if (captured) maybeSaveFile(false);
    setTimeout(() => bgRefresh(false), 5000);
    setInterval(() => bgRefresh(false), 60e3); // checks every minute; only fetches every REFRESH_MINUTES
  })();
})();
