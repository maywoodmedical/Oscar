// ==UserScript==
// @name         EchartResizeWindow
// @namespace    https://github.com/maywoodmedical/Oscar
// @description  Resizes the Echart window and waits for the case note textarea to load before focusing.
// @include      */casemgmt/forward.jsp?action=view&demographic*
// @require      https://ajax.googleapis.com/ajax/libs/jquery/2.1.0/jquery.min.js
// @require      https://gist.github.com/raw/2625891/waitForKeyElements.js
// @updateURL    https://github.com/maywoodmedical/Oscar/raw/refs/heads/main/EchartResizeWindow.user.js
// @downloadURL  https://github.com/maywoodmedical/Oscar/raw/refs/heads/main/EchartResizeWindow.user.js
// @grant        GM_addStyle
// @grant        GM.getValue
// @version      1.7
// ==/UserScript==
//- The @grant directives are needed to restore the proper sandbox.
/* global $, waitForKeyElements */

(function() {
    'use strict';

    var inFrame = window !== window.top;                   // eChart inside the Split Viewer
    var isSplitShell = !inFrame && !!document.getElementById('osv-wrap'); // Split Viewer outer window

    // Function to maximize window height and set width (75% normally, full width with the Split Viewer)
    function maximizeWindow() {
        var screenWidth = window.screen.availWidth;
        var newWidth = screenWidth * (isSplitShell ? 1.0 : 0.75);
        var leftPosition = window.screen.left || 0;
        window.resizeTo(newWidth, window.screen.availHeight);
        window.moveTo(leftPosition, 0);
    }

    // Function to handle the textbox once waitForKeyElements finds it
    function handleTextArea(jNode) {
        // jNode is already the jQuery object for '#caseNote_note0'
        var strLength = jNode.val().length;
        
        jNode.focus();
        
        // Put cursor at the end
        jNode[0].setSelectionRange(strLength, strLength);
        
        // Backup trick to force cursor to the end
        var val = jNode.val();
        jNode.val('').val(val);
    }

    // Maximize window immediately on document ready
    $(document).ready(function() {
        if (!inFrame) maximizeWindow();
    });

    // Dynamically watch the DOM and wait for the textarea to load (not in the Split Viewer shell, which has no note)
    if (!isSplitShell) waitForKeyElements("#caseNote_note0", handleTextArea);

})();
