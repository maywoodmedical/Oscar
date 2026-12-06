// ==UserScript==
// @name         AdminSystemReportsDemoNo
// @namespace    maywoodmedicalclinic
// @version      2.0
// @description  In Administration > System Reports (Security Log / Log Admin Report), turns each Demo number into a link that opens that patient's eChart as the logged-in provider.
// @match        https://maywoodmedicalclinic.openosp.ca/oscar/administration/*
// @match        https://maywoodmedicalclinic.openosp.ca/oscar/admin/*
// @updateURL    https://github.com/maywoodmedical/Oscar/raw/refs/heads/main/AdminSystemReportsDemoNo.user.js
// @downloadURL  https://github.com/maywoodmedical/Oscar/raw/refs/heads/main/AdminSystemReportsDemoNo.user.js
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    const OSCAR = location.origin + '/oscar';
    const REASON = 'Tel-Progress Note';
    const STORE_KEY = 'logReportEchart.provider';

    // ---------- Who is logged in? ----------------------------------------
    // 1) Ask Oscar's own REST service for the logged-in provider.
    // 2) If that fails, ask the user once and remember it in this browser.
    let providerPromise = null;

    function getProvider() {
        if (providerPromise) return providerPromise;
        providerPromise = (async () => {
            try {
                const r = await fetch(OSCAR + '/ws/rs/providerService/provider/me', {
                    credentials: 'same-origin',
                    headers: { Accept: 'application/json' }
                });
                if (r.ok) {
                    let j = await r.json();
                    if (j && j.provider) j = j.provider;
                    if (j && j.providerNo) {
                        const p = {
                            no: String(j.providerNo),
                            name: [j.firstName, j.lastName].filter(Boolean).join(' ')
                        };
                        try { localStorage.setItem(STORE_KEY, JSON.stringify(p)); } catch (e) {}
                        return p;
                    }
                }
            } catch (e) { /* fall through */ }

            try {
                const saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
                if (saved && saved.no) return saved;
            } catch (e) {}

            const no = (prompt('eChart links: enter YOUR Oscar provider number\n(asked once, saved in this browser):') || '').trim();
            if (!/^\d+$/.test(no)) { providerPromise = null; return null; }
            const p = { no, name: '' };
            try { localStorage.setItem(STORE_KEY, JSON.stringify(p)); } catch (e) {}
            return p;
        })();
        return providerPromise;
    }

    // ---------- Open the eChart -----------------------------------------
    // Goes through IncomingEncounter.do (the same entry point Oscar's
    // schedule/search screens use) so the encounter session is set up
    // properly for each patient.
    function echartUrl(demo, prov) {
        const d = new Date();
        const curDate = d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
        const p = new URLSearchParams({
            providerNo: prov.no,
            appointmentNo: '',
            demographicNo: demo,
            curProviderNo: prov.no,
            reason: REASON,
            encType: '',
            userName: prov.name,
            curDate: curDate,
            appointmentDate: '',
            startTime: '',
            status: '',
            apptProvider_no: prov.no,
            providerview: prov.no
        });
        return OSCAR + '/oscarEncounter/IncomingEncounter.do?' + p.toString();
    }

    async function openEchart(demo) {
        const prov = await getProvider();
        if (!prov) return;
        window.open(echartUrl(demo, prov), 'encounter' + demo,
            'width=1100,height=850,scrollbars=yes,resizable=yes');
    }

    // ---------- Find the log report table and link the Demo column -------
    function isLogReportTable(headerCells) {
        const names = headerCells.map(h => h.textContent.trim().toLowerCase());
        return ['time', 'action', 'content', 'demo'].every(n => names.includes(n));
    }

    function linkify() {
        document.querySelectorAll('table:not([data-echart-done])').forEach(table => {
            const headerRow = table.querySelector('thead tr') || table.querySelector('tr');
            if (!headerRow) return;
            const headers = Array.from(headerRow.children);
            if (!isLogReportTable(headers)) return;
            const demoIdx = headers.findIndex(h => h.textContent.trim().toLowerCase() === 'demo');

            table.querySelectorAll('tr').forEach(row => {
                if (row === headerRow) return;
                const cell = row.children[demoIdx];
                if (!cell || cell.querySelector('a')) return;
                const demo = cell.textContent.trim();
                if (!/^\d+$/.test(demo)) return;

                const a = document.createElement('a');
                a.href = '#';
                a.textContent = demo;
                a.title = 'Open eChart for demographic ' + demo;
                a.addEventListener('click', e => { e.preventDefault(); openEchart(demo); });
                cell.textContent = '';
                cell.appendChild(a);
            });
            table.setAttribute('data-echart-done', '1');
        });
    }

    // The report loads without the URL changing, so re-check when the page changes.
    linkify();
    let timer = null;
    new MutationObserver(() => {
        clearTimeout(timer);
        timer = setTimeout(linkify, 400);
    }).observe(document.body, { childList: true, subtree: true });
})();
