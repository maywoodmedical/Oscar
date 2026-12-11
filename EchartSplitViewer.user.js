// ==UserScript==
// @name         EchartSplitViewer
// @namespace    https://maywoodmedicalclinic.openosp.ca/
// @version      2.5.1
// @description  eChart on the left; labs, documents, eForms and other modules open as tabs in a resizable pane on the right that appears only when something is open.
// @match        https://maywoodmedicalclinic.openosp.ca/oscar/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

/*
 * How it works
 * - When an eChart window opens, the script replaces it with a two-pane shell:
 *     left  = the same eChart URL in an iframe (#osv-echart)
 *     right = a tab strip + toolbar, and one iframe per open tab (tabs stay loaded while you
 *             switch). The pane is hidden until something is opened and again when the last tab closes.
 * - Inside the eChart iframe, window.open() and link clicks for labs, documents and
 *   eForms are redirected to the viewer. Everything else still opens as a popup.
 * - Ctrl/Shift/Cmd-click on any item opens it the normal popup way.
 * - Inside the viewer, window.close() clears the pane and window.opener points at
 *   the eChart, so Close / Acknowledge / Submit buttons behave like they do in a popup.
 * - Settings (split width, right-column state, pane hidden) live in this browser's
 *   localStorage only. No patient data is stored.
 */

(function () {
  'use strict';

  // ---------- config ----------
  const ECHART_RE = /\/oscar\/(casemgmt\/forward\.jsp|oscarEncounter\/IncomingEncounter\.do)/i;
  const VIEW_RULES = [
    { type: 'Lab',   re: /\/lab\/CA\/[A-Z]+\/[^?#]*Display\.jsp/i },
    { type: 'Lab',   re: /\/oscarMDS\/SegmentDisplay\.jsp/i },
    { type: 'Doc',   re: /\/documentManager\/showDocument\.jsp/i },
    { type: 'Doc',   re: /\/dms\/showDocument\.jsp/i },
    { type: 'Doc',   re: /\/dms\/ManageDocument\.do\?[^#]*method=display/i },
    { type: 'eForm', re: /\/eform\/(efmshowform_data|efmformadd_data)\.jsp/i },
    { type: 'Prev',  re: /\/oscarPrevention\/index\.jsp/i },
    { type: 'Rx',    re: /\/oscarRx\/choosePatient\.do/i },
    { type: 'DocMgr', re: /\/documentManager\/documentReport\.jsp/i },
    { type: 'Labs',   re: /\/lab\/DemographicLab\.jsp/i },
    { type: 'Cumul',  re: /\/lab\/CumulativeLabValues\d*\.jsp/i },
    { type: 'eForms', re: /\/eform\/efmformslistadd\.jsp/i },
    { type: 'PtForms', re: /\/eform\/efmpatientformlist\.jsp/i },
    { type: 'Consults', re: /\/oscarConsultationRequest\/DisplayDemographicConsultationRequests\.jsp/i },
    { type: 'Consult', re: /\/oscarConsultationRequest\/ConsultationFormRequest\.jsp/i },
    { type: 'Consult', re: /\/oscarEncounter\/ViewRequest\.do/i },
  ];
  const LS = { split: 'osv.split', eform: 'osv.eformMode' };
  const MOVE_FNS = ['resizeTo', 'resizeBy', 'moveTo', 'moveBy'];
  const SS_OFF = 'osv.off';      // per-tab "split view off" flag
  const SS_FAIL = 'osv.fail';    // one-shot: last shell build failed, load plain eChart
  const RECENT_MAX = 20;          // most tabs kept open; beyond this the least recently used closes
  const SPLIT_MIN = 0.2, SPLIT_MAX = 0.85, SPLIT_DEFAULT = 0.5;

  // ---------- helpers ----------
  function abs(u) { try { return new URL(u, location.href).href; } catch (e) { return null; } }
  function viewType(u) {
    const a = abs(u);
    if (!a) return null;
    try { if (new URL(a).origin !== location.origin) return null; } catch (e) { return null; }
    for (const r of VIEW_RULES) if (r.re.test(a)) return r.type;
    return null;
  }
  function lsGet(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } }
  function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  function clean(s, n) { return String(s || '').replace(/\s+/g, ' ').trim().slice(0, n || 60); }
  // Pages loaded inside the panes must not resize or move the whole eChart window.
  function blockWindowMoves(win) {
    for (const k of MOVE_FNS) { try { win[k] = function () {}; } catch (e) {} }
  }
  function onReady(fn) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn, { once: true });
    else fn();
  }

  // ---------- route ----------
  let frameRole = null;
  if (window !== window.top) {
    try {
      const fe = window.frameElement;
      if (fe) frameRole = fe.id === 'osv-echart' ? 'echart' : fe.getAttribute('data-osv');
    } catch (e) { /* cross-origin */ }
  }

  if (frameRole === 'echart') return innerEchart();
  if (frameRole === 'viewer') return viewerFrame();
  if (window === window.top && ECHART_RE.test(location.pathname)) {
    if (sessionStorage.getItem(SS_FAIL) === '1') {
      // Last attempt to build the split view failed: show the plain eChart this once.
      sessionStorage.removeItem(SS_FAIL);
      console.warn('[OSV] split view failed on last load; showing plain eChart');
      return offButton();
    }
    if (sessionStorage.getItem(SS_OFF) === '1') return offButton();
    try {
      return buildShell();
    } catch (e) {
      console.error('[OSV] could not build split view, reloading plain eChart', e);
      sessionStorage.setItem(SS_FAIL, '1');
      location.reload();
    }
  }
  return;

  // =====================================================================
  // SHELL (top-level eChart window)
  // =====================================================================
  function buildShell() {
    const src = location.href;
    try { window.stop(); } catch (e) {}

    // Build the shell with DOM calls (document.write is blocked at document-start in Firefox).
    const html = document.createElement('html');
    const head = document.createElement('head');
    const body = document.createElement('body');
    head.innerHTML = SHELL_HEAD();
    body.innerHTML = SHELL_BODY();
    html.append(head, body);
    const old = document.documentElement;
    if (old) document.replaceChild(html, old); else document.appendChild(html);
    window.onbeforeunload = null;
    window.onunload = null;

    const $ = (id) => document.getElementById(id);
    if (!$('osv-frames') || !$('osv-echart')) throw new Error('shell DOM missing');
    const echart = $('osv-echart'), frames = $('osv-frames');
    const left = $('osv-left'), right = $('osv-right'), divider = $('osv-div');
    const strip = $('osv-strip'), empty = $('osv-empty'), tab = $('osv-tab');

    let split = clampSplit(lsGet(LS.split, SPLIT_DEFAULT));
    let userHidden = false;   // "Hide pane" pressed while tabs are open
    let tabs = [];            // open tabs, in the order they were opened
    let current = null;       // active tab
    let frameSeq = 0;

    function clampSplit(v) { v = Number(v); return isFinite(v) ? Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, v)) : SPLIT_DEFAULT; }

    // Cortico builds its eChart button in this outer window (it skips the eChart frame).
    // The shell CSS pins that button to the eChart pane; this keeps the pane width in sync.
    function setLeftVar(w) { document.documentElement.style.setProperty('--osv-left', w); }

    // When an eForm loads in the pane, Cortico hides its outer-window button with an inline
    // style, which beats the shell CSS. Put it back the same way (inline !important).
    function keepCorticoVisible() {
      for (const el of document.body.children) {
        if (el.tagName !== 'DIV' || /^osv-/.test(el.id)) continue;
        if (el.style.getPropertyValue('display') !== 'block' || el.style.getPropertyPriority('display') !== 'important') {
          el.style.setProperty('display', 'block', 'important');
        }
        if (el.hasAttribute('hidden')) el.removeAttribute('hidden');
      }
    }
    new MutationObserver(keepCorticoVisible).observe(document.body, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'hidden', 'class'],
    });
    keepCorticoVisible();

    // The pane only shows while at least one tab is open (and "Hide pane" isn't on).
    // Window width follows the pane: eChart alone = the saved eChart share of the screen,
    // pane open = full screen width. Only resized when that state changes.
    let sizedOpen = null;
    function sizeWindowFor(open) {
      if (sizedOpen === open) return;
      sizedOpen = open;
      const sc = window.screen;
      const W = sc.availWidth, H = sc.availHeight;
      const x = sc.availLeft || 0, y = sc.availTop || 0;
      const w = Math.round(open ? W : W * split);
      try { nat.moveTo(x, y); nat.resizeTo(w, H); } catch (e) {}
      geo = { w, h: H, x, y, t: Date.now(), tries: 0 };   // keep the geometry guard in step
    }

    function layout() {
      const open = tabs.length > 0 && !userHidden;
      sizeWindowFor(open);
      if (!open) {
        left.style.width = '100%';
        setLeftVar('100%');
        divider.style.display = 'none';
        right.style.display = 'none';
        tab.style.display = tabs.length > 0 ? 'block' : 'none';
        tab.textContent = 'Viewer (' + tabs.length + ')';
      } else {
        left.style.width = (split * 100) + '%';
        setLeftVar((split * 100) + '%');
        divider.style.display = '';
        right.style.display = '';
        tab.style.display = 'none';
      }
    }

    function setHidden(h) { userHidden = h; layout(); }

    // ----- keep the window at its size while items load in the viewer -----
    const nat = { resizeTo: window.resizeTo.bind(window), moveTo: window.moveTo.bind(window) };
    blockWindowMoves(window);
    let geo = null;
    function snapGeo() {
      geo = { w: window.outerWidth, h: window.outerHeight, x: window.screenX, y: window.screenY, t: Date.now(), tries: 0 };
    }
    function restoreGeo() {
      if (!geo || Date.now() - geo.t > 6000 || geo.tries >= 3) return;
      const off = (a, b) => Math.abs(a - b) > 8;
      if (off(window.outerWidth, geo.w) || off(window.outerHeight, geo.h) || off(window.screenX, geo.x) || off(window.screenY, geo.y)) {
        geo.tries++;
        try { nat.moveTo(geo.x, geo.y); nat.resizeTo(geo.w, geo.h); } catch (e) {}
      }
    }
    let geoT = null;
    window.addEventListener('resize', () => { clearTimeout(geoT); geoT = setTimeout(restoreGeo, 150); });

    // ----- tabs: one iframe per tab, kept alive while you switch between them -----
    function frameUrl(t) {
      try { const h = t.frame.contentWindow.location.href; if (h && h !== 'about:blank') return h; } catch (e) {}
      return t.url;
    }

    function activate(t) {
      if (current && current !== t) {
        current.frame.classList.remove('on');
        current.frame.id = 'osv-vf-' + current.seq;
      }
      current = t;
      t.used = Date.now();
      t.frame.id = 'osv-viewer';   // the active frame keeps the old id other scripts look for
      t.frame.classList.add('on');
      empty.style.display = 'none';
      if (userHidden) userHidden = false;
      layout();
      renderStrip();
    }

    function openTab(url, type, label) {
      snapGeo();
      const seq = ++frameSeq;
      const frame = document.createElement('iframe');
      frame.className = 'osv-vframe';
      frame.setAttribute('data-osv', 'viewer');
      frame.title = 'Viewer';
      frame.id = 'osv-vf-' + seq;
      const t = { url, type, label, frame, seq, used: Date.now() };
      frame.addEventListener('load', () => {
        restoreGeo(); setTimeout(restoreGeo, 800); setTimeout(restoreGeo, 2000);
        try {
          if (!t.label) {
            const title = clean(frame.contentDocument && frame.contentDocument.title, 45);
            if (title) { t.label = title; renderStrip(); }
          }
        } catch (e) {}
      });
      frames.appendChild(frame);
      frame.src = url;
      tabs.push(t);
      trimTabs(t);
      activate(t);
      return t;
    }

    // Too many tabs: close the least recently used ones (eForms are kept, to protect unsaved work).
    function trimTabs(keep) {
      while (tabs.length > RECENT_MAX) {
        const victims = tabs.filter((x) => x !== keep && x.type !== 'eForm' && x.type !== 'Consult').sort((a, b) => a.used - b.used);
        if (!victims.length) break;
        removeTab(victims[0]);
      }
    }

    function removeTab(t) {
      const i = tabs.indexOf(t);
      if (i < 0) return;
      tabs.splice(i, 1);
      try { t.frame.src = 'about:blank'; } catch (e) {}
      t.frame.remove();
      if (current === t) {
        current = null;
        const next = tabs.slice().sort((a, b) => b.used - a.used)[0];
        if (next) { activate(next); return; }
        empty.style.display = 'flex';
        userHidden = false;
      }
      layout();
      renderStrip();
    }

    let lastViewerClose = 0;
    // Close a tab: the active one, or the one whose page is `win` (a page calling window.close()).
    function closeTab(target, ask) {
      let t = target;
      if (!t || !t.frame) {
        t = target ? tabs.find((x) => { try { return x.frame.contentWindow === target; } catch (e) { return false; } }) : current;
      }
      if (!t) return;
      if (ask && (t.type === 'eForm' || t.type === 'Consult') && !window.confirm('Close this ' + (t.type === 'Consult' ? 'consultation request' : 'eForm') + '?\nAny unsaved changes on it will be lost.')) return;
      lastViewerClose = Date.now();
      removeTab(t);
    }

    function show(url, label) {
      url = abs(url);
      const type = viewType(url) || 'Item';
      label = clean(label, 45);
      let t = tabs.find((x) => x.url === url);
      if (t) {
        if (label) t.label = label;
        activate(t);            // already open: just switch to it, no reload
      } else {
        t = openTab(url, type, label);
      }
      return t.frame.contentWindow; // lets popupPage() call .focus() etc. without errors
    }

    let dragTab = null;
    let suppressClick = false;

    // Live tab dragging: the pressed tab moves with the pointer and the tabs it passes
    // slide out of the way; the new order is kept when the button is released.
    function startTabDrag(e, chip, t) {
      if (e.button !== 0 || (e.target && e.target.closest && e.target.closest('.osv-x'))) return;
      const chips = Array.from(strip.querySelectorAll('.osv-chip'));
      const from = chips.indexOf(chip);
      if (from < 0) return;
      const startX = e.clientX, startScroll = strip.scrollLeft;
      const gap = parseFloat(getComputedStyle(strip).columnGap) || 4;
      const step = chip.offsetWidth + gap;
      const centers = chips.map((c) => c.offsetLeft + c.offsetWidth / 2);
      let to = from, dragging = false;

      function onMove(ev) {
        const dx = ev.clientX - startX;
        if (!dragging) {
          if (Math.abs(dx) < 5) return;
          dragging = true;
          dragTab = t;
          hideTip();
          chip.classList.add('osv-lifted');
          chips.forEach((c) => { if (c !== chip) c.classList.add('osv-sliding'); });
          document.body.classList.add('osv-drag-tabs');
        }
        // nudge the strip when dragging near its edges
        const sr = strip.getBoundingClientRect();
        if (ev.clientX < sr.left + 24) strip.scrollLeft -= 12;
        else if (ev.clientX > sr.right - 24) strip.scrollLeft += 12;
        const moved = dx + (strip.scrollLeft - startScroll);
        chip.style.transform = 'translateX(' + moved + 'px) translateY(-1px)';
        const myCenter = centers[from] + moved;
        to = 0;
        for (let k = 0; k < centers.length; k++) if (k !== from && centers[k] < myCenter) to++;
        chips.forEach((c, k) => {
          if (c === chip) return;
          let shift = 0;
          if (from < to && k > from && k <= to) shift = -step;
          else if (from > to && k >= to && k < from) shift = step;
          c.style.transform = shift ? 'translateX(' + shift + 'px)' : '';
        });
      }

      function onUp() {
        document.removeEventListener('pointermove', onMove, true);
        document.removeEventListener('pointerup', onUp, true);
        document.removeEventListener('pointercancel', onUp, true);
        document.body.classList.remove('osv-drag-tabs');
        if (!dragging) return;
        dragTab = null;
        suppressClick = true;
        setTimeout(() => { suppressClick = false; }, 0);
        if (to !== from) {
          tabs.splice(tabs.indexOf(t), 1);
          tabs.splice(to, 0, t);
        }
        renderStrip();
      }

      document.addEventListener('pointermove', onMove, true);
      document.addEventListener('pointerup', onUp, true);
      document.addEventListener('pointercancel', onUp, true);
    }
    // Instant tooltip with a tab's full name (the browser's own tooltip waits ~1 s).
    const tip = $('osv-tip');
    function showTip(chip, t) {
      if (dragTab) return;
      tip.textContent = t.label || '(untitled)';
      tip.style.display = 'block';
      const r = chip.getBoundingClientRect();
      const left = Math.max(4, Math.min(r.left, window.innerWidth - tip.offsetWidth - 4));
      tip.style.left = left + 'px';
      tip.style.top = (r.bottom + 4) + 'px';
    }
    function hideTip() { tip.style.display = 'none'; }
    function renderStrip() {
      hideTip();
      strip.textContent = '';
      for (const t of tabs) {
        const chip = document.createElement('div');
        chip.className = 'osv-chip' + (current === t ? ' on' : '');
        const badge = document.createElement('span');
        badge.className = 'osv-badge osv-' + t.type.toLowerCase();
        badge.textContent = t.type;
        const txt = document.createElement('span');
        txt.className = 'osv-chip-txt';
        txt.textContent = t.label || '(untitled)';
        const x = document.createElement('span');
        x.className = 'osv-x';
        x.textContent = '×';
        x.title = 'Close tab';
        x.addEventListener('click', (e) => { e.stopPropagation(); closeTab(t, true); });
        chip.append(badge, txt, x);
        chip.addEventListener('click', () => { if (!suppressClick) activate(t); });
        chip.addEventListener('mouseenter', () => showTip(chip, t));
        chip.addEventListener('mouseleave', hideTip);
        chip.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); closeTab(t, true); } });
        // press and drag to reorder (the tab follows the pointer, the others slide aside)
        chip.addEventListener('pointerdown', (e) => startTabDrag(e, chip, t));
        strip.appendChild(chip);
        if (current === t) setTimeout(() => {
          // bring the active tab into view
          const l = chip.offsetLeft - strip.offsetLeft, r = l + chip.offsetWidth;
          if (l < strip.scrollLeft) strip.scrollLeft = l;
          else if (r > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = r - strip.clientWidth;
          updateArrows();
        }, 0);
      }
      updateArrows();
    }

    // ----- tab strip scrolling: arrows when tabs overflow, mouse wheel scrolls sideways -----
    const bar = $('osv-bar');
    function updateArrows() {
      bar.classList.toggle('osv-overflow', strip.scrollWidth > strip.clientWidth + 1);
    }
    $('osv-sl').addEventListener('click', () => { strip.scrollLeft -= Math.max(120, strip.clientWidth * 0.6); });
    $('osv-sr').addEventListener('click', () => { strip.scrollLeft += Math.max(120, strip.clientWidth * 0.6); });
    strip.addEventListener('wheel', (e) => {
      if (strip.scrollWidth <= strip.clientWidth) return;
      e.preventDefault();
      strip.scrollLeft += (Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY : e.deltaX);
    }, { passive: false });
    window.addEventListener('resize', updateArrows);

    // ----- divider drag -----
    divider.addEventListener('mousedown', (e) => {
      e.preventDefault();
      document.body.classList.add('osv-drag');
      const move = (ev) => { split = clampSplit(ev.clientX / window.innerWidth); left.style.width = (split * 100) + '%'; setLeftVar((split * 100) + '%'); };
      const up = () => {
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        document.body.classList.remove('osv-drag');
        lsSet(LS.split, split);
      };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
    divider.addEventListener('dblclick', () => { split = SPLIT_DEFAULT; lsSet(LS.split, split); layout(); });

    // ----- toolbar -----
    $('osv-reload').addEventListener('click', () => {
      if (!current) return;
      try { current.frame.contentWindow.location.reload(); } catch (e) { current.frame.src = current.url; }
    });
    $('osv-pop').addEventListener('click', () => {
      if (!current) return;
      const url = frameUrl(current);
      window.open(url, '_blank', 'width=1100,height=900,resizable=yes,scrollbars=yes');
      closeTab(current, false);
    });
    $('osv-hide').addEventListener('click', () => setHidden(true));
    tab.addEventListener('click', () => setHidden(false));
    const btnEf = $('osv-ef');
    let eformMode = lsGet(LS.eform, 'pane') === 'popup' ? 'popup' : 'pane';
    function setEfButton() {
      btnEf.textContent = eformMode === 'pane' ? 'eForms: pane' : 'eForms: popup';
      btnEf.classList.toggle('on', eformMode === 'popup');
    }
    btnEf.addEventListener('click', () => {
      eformMode = eformMode === 'pane' ? 'popup' : 'pane';
      lsSet(LS.eform, eformMode);
      setEfButton();
    });
    setEfButton();

    $('osv-exit').addEventListener('click', () => {
      sessionStorage.setItem(SS_OFF, '1');
      location.reload();
    });

    // ----- protect the window from top.close() calls made inside the viewer -----
    // (e.g. EchartEformQuickSave calls window.close() and then top.close() after saving)
    const nativeClose = window.close.bind(window);
    window.close = function () {
      if (Date.now() - lastViewerClose < 3000) return; // a viewer tab just closed itself
      if (current) { closeTab(current, false); return; } // something in the viewer asked to close
      nativeClose();
    };

    // ----- API used by the inner frames -----
    window.OSV = {
      show,
      wants: (type) => type !== 'eForm' || eformMode === 'pane',
      close: (win) => closeTab(win || null, false),
      closeWindow: () => nativeClose(),
      echartWin: () => echart.contentWindow,
      setTitle: (t) => { if (t) document.title = t; },
    };

    // ----- close the whole window when the eChart pane loads a "close me" page -----
    // Sign & Save submits the note and Oscar answers with a small page whose script calls
    // window.close(). That script can run before the pane's close() fix is in place, and
    // a frame can't close itself, so the pane just goes white. Detect that page and finish
    // the job: re-run its scripts with the fix in place, then close the window if needed.
    let closing = false;
    echart.addEventListener('load', () => {
      if (closing) return;
      let doc, win;
      try { doc = echart.contentDocument; win = echart.contentWindow; } catch (e) { return; }
      if (!doc || !doc.body || ECHART_RE.test(win.location.pathname)) return;
      const scripts = Array.from(doc.scripts).filter((sc) => !sc.src).map((sc) => sc.textContent || '');
      const closes = scripts.filter((t) => /\b(window|self|top|parent)\s*\.\s*close\s*\(|(^|[^.\w])close\s*\(\s*\)/.test(t));
      const textLen = (doc.body.innerText || '').trim().length;
      if (!closes.length || textLen > 300) return;
      closing = true;
      console.info('[OSV] eChart pane loaded a close page; closing the window');
      try { for (const code of closes) win.eval(code); } catch (e) { console.warn('[OSV] close-page script error', e); }
      setTimeout(() => { try { nativeClose(); } catch (e) {} }, 600);
    });

    // ----- Cortico "Copy to Encounter" bridge -----
    // Cortico's button lives in this outer window, and Cortico writes into the first
    // textarea[name="caseNote_note"] it finds in its own page. The real note is in the
    // eChart pane, so give Cortico a hidden stand-in here and pass the text through.
    const proxy = $('osv-casenote');
    const toast = $('osv-toast');
    let toastT = null;
    function showToast(msg) {
      toast.textContent = msg;
      toast.style.display = 'block';
      clearTimeout(toastT);
      toastT = setTimeout(() => { toast.style.display = 'none'; }, 6000);
    }
    proxy.addEventListener('input', () => {
      const text = proxy.value;
      proxy.value = '';
      if (!text) return;
      let doc = null;
      try { doc = echart.contentDocument; } catch (e) {}
      const note = doc && (doc.querySelector('textarea[name="caseNote_note"]') || doc.getElementById('caseNote_note0'));
      if (!note) {
        showToast('Copy to Encounter: no open note found in the eChart. Open a note, then copy again.');
        console.warn('[OSV] Copy to Encounter: note textarea not found in eChart pane');
        return;
      }
      note.value = note.value + text;
      note.dispatchEvent(new Event('input', { bubbles: true }));
      note.dispatchEvent(new Event('change', { bubbles: true }));
      note.dispatchEvent(new Event('keyup', { bubbles: true }));
      // Same as Cortico does in a normal eChart: save the note after inserting.
      setTimeout(() => {
        try { doc.getElementById('saveImg') && doc.getElementById('saveImg').click(); } catch (e) {}
      }, 0);
    });

    // Cortico focuses the note after inserting; send that focus to the real note so typing
    // never lands in the hidden stand-in.
    proxy.addEventListener('focus', () => {
      setTimeout(() => {
        try {
          const doc = echart.contentDocument;
          const note = doc && (doc.querySelector('textarea[name="caseNote_note"]') || doc.getElementById('caseNote_note0'));
          if (note) {
            echart.contentWindow.focus();
            note.focus();
            note.setSelectionRange(note.value.length, note.value.length);
          } else {
            proxy.blur();
          }
        } catch (e) { proxy.blur(); }
      }, 0);
    });

    layout();
    echart.src = src;
  }

  function SHELL_HEAD() {
    return `<meta charset="utf-8"><title>Encounter</title>
<style>
body > :not(#osv-wrap):not(#osv-tab){display:none!important}
body > div:not(#osv-wrap):not(#osv-tab){display:block!important;position:fixed!important;left:0!important;top:0!important;width:var(--osv-left,50%)!important;height:100vh!important;transform:translateZ(0)!important;pointer-events:none!important;background:transparent!important;overflow:visible!important;z-index:2147483000!important;margin:0!important}
body > div:not(#osv-wrap):not(#osv-tab) *{pointer-events:auto}
html,body{margin:0;height:100%;overflow:hidden;font:12px Arial,Helvetica,sans-serif;background:#e9e9e9}
#osv-wrap{display:flex;height:100vh;width:100vw}
#osv-left{flex:0 0 auto;height:100%;min-width:0}
#osv-echart{width:100%;height:100%;border:0;display:block;background:#fff}
#osv-div{flex:0 0 6px;cursor:col-resize;background:#b9c4d0}
#osv-div:hover,.osv-drag #osv-div{background:#1d9e75}
#osv-right{flex:1 1 auto;display:flex;flex-direction:column;min-width:0;height:100%;background:#fff}
#osv-bar{display:flex;align-items:center;gap:6px;padding:4px 6px;background:#f3f5f7;border-bottom:1px solid #cfd6dd}
#osv-strip{display:flex;gap:4px;padding-top:2px;flex:1 1 auto;min-width:0;overflow-x:auto;overflow-y:hidden;scrollbar-width:thin;padding-bottom:2px}
.osv-arrow{display:none;flex:0 0 auto;padding:3px 5px!important}
#osv-bar.osv-overflow .osv-arrow{display:block}
#osv-tools{display:flex;gap:4px;flex:0 0 auto}
#osv-bar button{font:12px Arial,sans-serif;border:1px solid #b9c4d0;background:#fff;border-radius:4px;padding:3px 7px;cursor:pointer;white-space:nowrap}
#osv-bar button:hover{background:#e6f1fb}
#osv-bar button.on{background:#e1f5ee;border-color:#1d9e75}
.osv-chip{box-sizing:border-box;display:flex;align-items:center;gap:4px;flex:0 1 130px;min-width:80px;max-width:130px;font:12px Arial,sans-serif;border:1px solid #b9c4d0;background:#fff;border-radius:4px;padding:3px 4px 3px 6px;cursor:pointer;white-space:nowrap}
.osv-chip:hover{background:#e6f1fb}
.osv-x{flex:0 0 auto;visibility:hidden;width:14px;height:14px;line-height:13px;text-align:center;border-radius:3px;font-size:14px;color:#555}
.osv-chip:hover .osv-x{visibility:visible}
.osv-x:hover{background:#d85a30;color:#fff}
.osv-chip.on{background:#e6f1fb!important;border-color:#378add!important;font-weight:bold}
.osv-chip-txt{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.osv-badge{font-size:10px;padding:0 4px;border-radius:3px;color:#fff;flex:0 0 auto}
.osv-lab,.osv-labs,.osv-cumul{background:#a0509c}.osv-doc,.osv-docmgr{background:#476bb3}.osv-eform,.osv-eforms,.osv-ptforms{background:#008000}.osv-prev{background:#009999}.osv-rx{background:#7d2252}.osv-consults,.osv-consult{background:#6c2dc7}.osv-item{background:#777}
.osv-sep{width:1px;align-self:stretch;background:#cfd6dd;margin:0 2px}
#osv-menu{position:relative}
#osv-tip{display:none;position:fixed;z-index:2147483600;max-width:420px;background:#2c2c2a;color:#fff;font:12px Arial,sans-serif;padding:4px 8px;border-radius:4px;pointer-events:none;white-space:normal}
#osv-gear,.osv-ico{font-size:14px!important;padding:1px 7px!important;line-height:18px}
#osv-dd{display:none;position:absolute;right:0;top:100%;padding-top:4px;z-index:50;flex-direction:column;gap:2px;min-width:140px}
#osv-dd::before{content:"";position:absolute;inset:4px 0 0 0;background:#fff;border:1px solid #b9c4d0;border-radius:6px;box-shadow:0 4px 12px rgba(0,0,0,.15);z-index:-1}
#osv-menu:hover #osv-dd{display:flex}
#osv-dd button{border:0!important;background:transparent;text-align:left;margin:0 4px;border-radius:4px}
#osv-dd button:first-child{margin-top:4px}#osv-dd button:last-child{margin-bottom:4px}
#osv-dd button:hover{background:#e6f1fb}
#osv-dd button.on{background:#e1f5ee}
.osv-chip{position:relative;user-select:none;touch-action:none}
.osv-chip.osv-sliding{transition:transform .15s ease}
.osv-chip.osv-lifted{z-index:5;cursor:grabbing;box-shadow:0 3px 8px rgba(0,0,0,.25);background:#fff}
.osv-drag-tabs,.osv-drag-tabs *{cursor:grabbing!important}
#osv-frames{flex:1 1 auto;position:relative;min-height:0}
.osv-vframe{position:absolute;left:0;top:0;width:100%;height:100%;border:0;visibility:hidden;z-index:0;background:#fff}
.osv-vframe.on{visibility:visible;z-index:1}
#osv-empty{position:absolute;left:0;top:0;right:0;bottom:0;display:flex;align-items:center;justify-content:center;color:#666;font-size:14px;text-align:center;padding:20px;line-height:1.6}
#osv-tab{display:none;position:fixed;right:0;top:45%;z-index:10;writing-mode:vertical-rl;background:#1d9e75;color:#fff;padding:10px 4px;border-radius:6px 0 0 6px;cursor:pointer;font:bold 12px Arial,sans-serif}
.osv-drag iframe,.osv-drag-tabs iframe{pointer-events:none}
.osv-drag{cursor:col-resize;user-select:none}
</style>`;
  }

  function SHELL_BODY() {
    return `<div id="osv-wrap">
  <textarea name="caseNote_note" id="osv-casenote" tabindex="-1" aria-hidden="true"
    style="position:fixed;left:-10000px;top:0;width:10px;height:10px;opacity:0"></textarea>
  <div id="osv-toast" style="display:none;position:fixed;left:12px;bottom:12px;z-index:2147483600;background:#a32d2d;color:#fff;padding:8px 12px;border-radius:6px;font:13px Arial,sans-serif;max-width:420px"></div>
  <div id="osv-tip"></div>
  <div id="osv-left"><iframe id="osv-echart" title="eChart"></iframe></div>
  <div id="osv-div" title="Drag to resize. Double-click to reset to 50/50."></div>
  <div id="osv-right">
    <div id="osv-bar">
      <button id="osv-sl" class="osv-arrow" title="Scroll tabs left">&#8249;</button>
      <div id="osv-strip"></div>
      <button id="osv-sr" class="osv-arrow" title="Scroll tabs right">&#8250;</button>
      <div id="osv-tools">
        <button id="osv-reload" class="osv-ico" title="Reload this tab" aria-label="Reload this tab">&#10227;</button>
        <button id="osv-pop" class="osv-ico" title="Pop out: open this tab as a normal popup window" aria-label="Pop out">&#10697;</button>
        <div id="osv-menu">
          <button id="osv-gear" title="Settings" aria-label="Settings">&#9881;</button>
          <div id="osv-dd">
            <button id="osv-ef" title="Open eForms in this pane, or as a normal popup window (popup keeps the Cortico button)">eForms: pane</button>
            <button id="osv-hide" title="Hide the viewer pane (tabs stay open; it reopens when you click an item)">Hide pane</button>
            <button id="osv-exit" title="Turn split view off for this window">Exit split</button>
          </div>
        </div>
      </div>
    </div>
    <div id="osv-frames">
    <div id="osv-empty">Click a lab, document, eForm, or module link in the eChart to view it here.<br>Ctrl-click opens it as a normal popup instead.</div>
    </div>
  </div>
</div>
<div id="osv-tab" title="Show viewer">Viewer</div>`;
  }

  // =====================================================================
  // eChart inside the left iframe
  // =====================================================================
  function innerEchart() {
    const shell = window.top;
    blockWindowMoves(window);
    const nativeOpen = window.open;
    installOpenRedirect(shell, nativeOpen, true);

    // Exit / Sign & Exit should close the whole window, not the iframe.
    window.close = function () {
      try { if (shell.OSV && shell.OSV.closeWindow) return shell.OSV.closeWindow(); } catch (e) {}
      shell.close();
    };
    try {
      Object.defineProperty(window, 'opener', { configurable: true, get() { return shell.opener; }, set() {} });
    } catch (e) {}

    onReady(() => {
      try { shell.OSV && shell.OSV.setTitle(document.title); } catch (e) {}
    });
  }

  // Send window.open() calls and links for pane-viewable pages to the viewer pane.
  // anyLink: also catch plain same-window links (eChart); otherwise only links with a target.
  function installOpenRedirect(shell, nativeOpen, anyLink) {
    let bypass = false, lastLabel = '', resetT = null;

    // Remember modifier keys + the clicked item's text for the label.
    document.addEventListener('mousedown', (e) => {
      bypass = e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0;
      const t = (e.target && e.target.closest) ? (e.target.closest('a') || e.target) : e.target;
      lastLabel = clean((t && (t.textContent || t.title)) || '', 60);
      clearTimeout(resetT);
      resetT = setTimeout(() => { bypass = false; }, 1500);
    }, true);

    // popupPage() and friends end up here.
    window.open = function (url) {
      try {
        const t = url && viewType(url);
        if (!bypass && t && shell.OSV && shell.OSV.wants(t)) return shell.OSV.show(url, lastLabel);
      } catch (e) { console.warn('[OSV] open redirect failed', e); }
      return nativeOpen.apply(window, arguments);
    };

    // Plain <a href="..."> links to labs/docs/eForms.
    document.addEventListener('click', (e) => {
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const a = e.target && e.target.closest && e.target.closest('a[href]');
      if (!a) return;
      const raw = a.getAttribute('href') || '';
      if (!anyLink) {
        const tg = (a.getAttribute('target') || '').toLowerCase();
        if (!tg || tg === '_self' || tg === '_parent' || tg === '_top') return;
      }
      if (!raw || raw === '#' || /^javascript:/i.test(raw)) return;
      const t = viewType(a.href);
      if (!t || !shell.OSV || !shell.OSV.wants(t)) return;
      e.preventDefault();
      e.stopPropagation();
      shell.OSV.show(a.href, clean(a.textContent || a.title, 60));
    }, true);
  }

  // =====================================================================
  // Lab / document / eForm inside the viewer iframe
  // =====================================================================
  function viewerFrame() {
    const shell = window.top;
    blockWindowMoves(window);
    // Items opened from a page in the pane (e.g. a lab from Lab Reports, a form from the
    // eForms list) also open in the pane.
    installOpenRedirect(shell, window.open, false);
    window.close = function () { try { shell.OSV && shell.OSV.close(window); } catch (e) {} };
    try {
      Object.defineProperty(window, 'opener', {
        configurable: true,
        get() { try { return shell.OSV ? shell.OSV.echartWin() : null; } catch (e) { return null; } },
        set() {},
      });
    } catch (e) {}
  }

  // =====================================================================
  // Split view turned off for this tab: offer a button to turn it back on
  // =====================================================================
  function offButton() {
    onReady(() => {
      const b = document.createElement('button');
      b.textContent = 'Split view';
      b.title = 'Turn split view back on for this window';
      b.style.cssText = 'position:fixed;left:6px;bottom:6px;z-index:99999;font:12px Arial,sans-serif;padding:4px 8px;border:1px solid #1d9e75;background:#e1f5ee;border-radius:4px;cursor:pointer';
      b.addEventListener('click', () => { sessionStorage.removeItem(SS_OFF); location.reload(); });
      document.body.appendChild(b);
    });
  }
})();
