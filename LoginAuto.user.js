// ==UserScript==
// @name         LoginAuto
// @namespace    http://tampermonkey.net/
// @version      1.2
// @description  Automatically clicks "Keep other sessions signed in" on Oscar login page (once, after the page has fully parsed)
// @author       Your Name
// @match        https://maywoodmedicalclinic.openosp.ca/oscar/login.do*
// @grant        none
// @run-at       document-end
// @updateURL    https://github.com/maywoodmedical/Oscar/raw/refs/heads/main/LoginAuto.user.js
// @downloadURL  https://github.com/maywoodmedical/Oscar/raw/refs/heads/main/LoginAuto.user.js
// ==/UserScript==

(function () {
    'use strict';

    const BUTTON_SELECTOR = 'button[name="sessionChoice"][value="keep"]';
    const GUARD_KEY = 'oscarLoginAutoClickedAt';
    const GUARD_MS = 10000; // don't auto-click again within 10 s (prevents a click loop if the server bounces back here)

    let clicked = false;

    function clickOnce() {
        if (clicked) return;

        const keepButton = document.querySelector(BUTTON_SELECTOR);
        if (!keepButton) return;

        // If we auto-clicked moments ago and landed back here, stop and let the user handle it.
        try {
            const last = Number(sessionStorage.getItem(GUARD_KEY) || 0);
            if (Date.now() - last < GUARD_MS) {
                console.warn('[Oscar Script] Already auto-clicked recently; not clicking again.');
                return;
            }
            sessionStorage.setItem(GUARD_KEY, String(Date.now()));
        } catch (e) { /* sessionStorage unavailable; carry on */ }

        clicked = true;
        console.log('[Oscar Script] Clicking "Keep sessions" once.');
        keepButton.click();
    }

    // Only act once the whole HTML document (including every hidden form field) has been parsed.
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', clickOnce, { once: true });
    } else {
        clickOnce();
    }
})();
