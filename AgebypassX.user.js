// ==UserScript==
// @name         AgebypassX
// @namespace    https://github.com/Saganaki22/AgebypassX
// @version      2.5.3
// @description  Age/sensitive-media bypass for X.com via initial-state and JSON feature-switch patching (Alt+. toggles the dot indicator; click it for diagnostics)
// @author       Saganaki22
// @license      MIT
// @match        https://x.com/*
// @match        https://twitter.com/*
// @run-at       document-start
// @grant        none
// @homepageURL  https://github.com/Saganaki22/AgebypassX
// @supportURL   https://github.com/Saganaki22/AgebypassX/issues
// NOTE: update these URLs if you republish under a new slug
// @updateURL    https://greasyfork.org/scripts/547244-agebypassx-tampermonkey-edition/code/AgebypassX.user.js
// @downloadURL  https://greasyfork.org/scripts/547244-agebypassx-tampermonkey-edition/code/AgebypassX.user.js
// @noframes
// ==/UserScript==

(function() {
    'use strict';

    // GM_info stays available under @grant none in Tampermonkey and
    // Violentmonkey; the typeof guard covers managers where it isn't.
    let VERSION = '2.5.3';
    try {
        if (typeof GM_info !== 'undefined' && GM_info && GM_info.script && GM_info.script.version) {
            VERSION = GM_info.script.version;
        }
    } catch (e) {}

    // Where the diagnostics panel's version link goes. Same caveat as the
    // header URLs: update if you republish under a new slug.
    const RELEASES_URL = 'https://github.com/Saganaki22/AgebypassX/releases';

    // -----------------------------------------------------------------------
    // Target flags
    // -----------------------------------------------------------------------
    const flags = {
        'rweb_age_assurance_flow_enabled': false,
        'age_verification_gate_enabled': false,
        'sensitive_tweet_warnings_enabled': false,
        'sensitive_media_settings_enabled': true,
        'grok_settings_age_restriction_enabled': false,
        'rweb_mvr_blurred_media_interstitial_enabled': false
    };

    const flagNames = Object.keys(flags);
    const hasOwn = Object.prototype.hasOwnProperty;

    // Spoofed birthdate (any 18+ date is functionally equivalent)
    const BIRTHDATE = { year: 1990, month: 1, day: 1 };

    // Structural pre-scan depth for Response.json and XMLHttpRequest
    // payloads. Deliberately generous: a false negative here silently
    // skips patching, while a false positive only costs one walk.
    const JSON_SCAN_DEPTH = 5;
    const MEDIA_WARNING_RE = /sensitive_media_warning|blurred_image_interstitial/;
    // Keys behind X's one-click "View" blur. display_sensitive_media is the
    // account preference (a "true"/"false" string in account/settings.json);
    // possibly_sensitive sits on a post's `legacy` object and gates the same
    // blur per post. The identical key on a USER object is the separate
    // profile warning and is deliberately not touched (see clearContentBlur).
    const CONTENT_KEYS = ['display_sensitive_media', 'possibly_sensitive'];
    const CONTENT_KEY_SET = new Set(CONTENT_KEYS);
    const MAX_RESPONSE_TEXT_LENGTH = 4 * 1024 * 1024;

    const MAX_ERROR_LOG = 20;
    // Candidate related keys kept for review, across loads. The newest are
    // kept when the list is full, so a later rename always gets in.
    const MAX_RELATED_KEYS = 200;
    const RELATED_KEYS_LS = 'nox-related-keys-v1';

    // Node budgets for one walk, one node per object visited. A payload past
    // its budget is left partly unpatched rather than allowed to hold the
    // main thread; the cut is counted (stats.overBudget) so it shows in
    // diagnostics instead of passing as a complete patch.
    const MAX_WALK_NODES = { media: 50000, full: 200000 };

    // Page-local aggregates only. Read the clock twice per walk and reuse the
    // node budget counter, so there is no timing or allocation per node.
    const SLOW_WALK_MS = 50;
    function emptyWalkMetrics() {
        return { walks: 0, nodes: 0, totalMs: 0, lastMs: 0, maxMs: 0, slowWalks: 0 };
    }
    const walkMetrics = { full: emptyWalkMetrics(), media: emptyWalkMetrics() };

    function walkNow() {
        try {
            const value = typeof performance === 'undefined' ? Date.now() : performance.now();
            return Number.isFinite(value) ? value : NaN;
        } catch (e) { return NaN; }
    }

    function recordWalk(kind, started, remaining) {
        const elapsed = walkNow() - started;
        const ms = Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0;
        const data = walkMetrics[kind];
        data.walks++;
        // A negative remaining count is the first node we did not process.
        data.nodes += MAX_WALK_NODES[kind] - Math.max(0, remaining);
        data.totalMs += ms;
        data.lastMs = ms;
        data.maxMs = Math.max(data.maxMs, ms);
        if (ms >= SLOW_WALK_MS) data.slowWalks++;
    }

    // Round only when displaying/exporting. Do not give the console live
    // references to the counters, which would change after the click.
    function walkPerformanceSnapshot() {
        const round = ms => Math.round(ms * 100) / 100;
        const snapshot = kind => {
            const data = walkMetrics[kind];
            return { ...data, totalMs: round(data.totalMs), lastMs: round(data.lastMs),
                maxMs: round(data.maxMs), budgetStops: stats.overBudget[kind] };
        };
        return { full: snapshot('full'), media: snapshot('media') };
    }

    // -----------------------------------------------------------------------
    // The dot describes the script's health on this page. A successful
    // traversal cannot confirm whether a particular post rendered.
    // -----------------------------------------------------------------------
    const HEALTH_LABELS = { waiting: 'Waiting', ok: 'Active', warn: 'Degraded', err: 'Error' };
    const status = {
        state: 'waiting', errors: 0, internalError: false, observed: false,
        walkIssue: '', quoteIssue: '', quoteLimit: false, lastErrorSource: '',
        previousMatches: 0, previousFailures: 0
    };

    function zeroFlagCounts() {
        const o = {};
        for (let i = 0; i < flagNames.length; i++) o[flagNames[i]] = 0;
        return o;
    }

    const stats = {
        contentChecks: 0, contentWriteFailed: 0,
        mediaWarningsRemoved: 0,
        contentBlurCleared: { possiblySensitive: 0, displaySetting: 0 },
        // Experimental quote resolution. omittedQuotes counts withheld quotes
        // seen in payloads; fetched/rendered/failed count resolutions.
        experimental: { omittedQuotes: 0, requests: 0, fetched: 0, rendered: 0, failed: 0, gone: 0, templateSeen: false, templateDetailSeen: false, stopped: false, lastError: null, detailFallbacks: 0 },
        gateHits:    { state: 0, assign: 0, parse: 0, json: 0, xhr: 0 },
        overBudget:  { media: 0, full: 0 },   // walks cut off at MAX_WALK_NODES
        found:       zeroFlagCounts(),  // per flag: times encountered (pre-seeded so zeros are visible)
        changed:     zeroFlagCounts(),  // per flag: value actually moved AND read back correct
        writeFailed: zeroFlagCounts(),  // per flag: couldn't be processed/written (throw on access,
                                        // write threw, or read-back mismatch)
        birthdate:   { seen: 0, changed: 0, failed: 0 },
        unknown:     [],                // candidate related keys — NOT verified flags; kept across loads
        errors:      []                 // ring buffer of recent {where, message}
    };

    let lastErrLog = 0;

    function markError(e, where) {
        status.internalError = true;
        status.lastErrorSource = 'script';
        status.errors++;

        stats.errors.push({
            where: where,
            message: (e && e.message) ? e.message : String(e)
        });
        if (stats.errors.length > MAX_ERROR_LOG) stats.errors.shift();

        refreshHealth();

        const now = Date.now();
        if (now - lastErrLog > 1000) {
            lastErrLog = now;
            console.warn('[Nox] ' + where + ' failed', e);
        }
    }

    function refreshHealth() {
        const state = status.internalError ? 'err'
            : stats.experimental.stopped || status.quoteLimit || status.walkIssue || status.quoteIssue ? 'warn'
            : status.observed ? 'ok' : 'waiting';
        if (state === status.state) return;
        status.state = state;
        setIndicatorState(state);
    }

    function healthNote() {
        if (status.internalError) return 'An internal error interrupted the script. See Last error.';
        if (stats.experimental.stopped) return 'X rate-limited quote requests. New requests are paused until reload.';
        if (status.quoteLimit) return 'Quote requests reached the limit for this page.';
        if (status.quoteIssue || status.walkIssue) return status.quoteIssue || status.walkIssue;
        return status.observed
            ? 'Relevant data observed. This does not confirm that a particular post is visible.'
            : 'Waiting for relevant data on this page.';
    }

    function matchCount() {
        return flagNames.reduce((sum, key) => sum + stats.found[key],
            stats.birthdate.seen + stats.contentChecks + stats.experimental.omittedQuotes);
    }

    function writeFailures() {
        return flagNames.reduce((sum, key) => sum + stats.writeFailed[key],
            stats.birthdate.failed + stats.contentWriteFailed);
    }

    // Use changes in actual matches, not gate hits. A state assignment or
    // an unrelated API response must neither turn the dot green nor clear red.
    function updateWalkHealth(complete, mediaOnly) {
        const matches = matchCount(), failures = writeFailures();
        const relevant = matches > status.previousMatches;
        const failed = failures > status.previousFailures;
        status.previousMatches = matches;
        status.previousFailures = failures;
        if (!complete) {
            status.walkIssue = (mediaOnly ? 'Media scan' : 'Full scan') + ' did not finish.';
        } else if (failed) {
            status.walkIssue = 'Some fields could not be read or written.';
        } else if (relevant) {
            status.walkIssue = '';
            status.internalError = false;
            status.observed = true;
        } else return;
        refreshHealth();
    }

    // Quote failures recover independently. A successful walk cannot undo a
    // rate limit, and a successful fetch cannot clear a traversal error.
    function updateQuoteHealth(outcome) {
        if (outcome === 'reset') {
            status.observed = false;
            status.previousMatches = matchCount();
            if (status.lastErrorSource === 'quote') status.lastErrorSource = '';
        }
        if (outcome === 'failed') {
            status.lastErrorSource = 'quote';
            status.quoteIssue = 'A quote request or card failed. See Last error.';
        } else if (outcome === 'limit') {
            status.quoteLimit = true;
        } else {
            status.quoteIssue = '';
        }
        refreshHealth();
    }

    // -----------------------------------------------------------------------
    // Gates
    // -----------------------------------------------------------------------
    const GATE_RE = new RegExp(
        flagNames.join('|') + '|birthdate|featureSwitch|' + MEDIA_WARNING_RE.source
        + '|' + CONTENT_KEYS.join('|')
    );

    function textMayContainFlags(text) {
        return typeof text === 'string' && GATE_RE.test(text);
    }

    function objectMayContainFlags(obj, depth, seen = new WeakMap()) {
        if (!obj || typeof obj !== 'object' || depth < 0) return false;

        // Revisit shared objects only when this route has more scan depth
        // left. A WeakSet alone could miss flags on a later, shorter route.
        if (seen.has(obj) && seen.get(obj) >= depth) return false;
        seen.set(obj, depth);

        // A Map or Set has no enumerable keys: its values are its children.
        if (obj instanceof Map || obj instanceof Set) {
            try {
                for (const v of obj.values()) {
                    if (v && typeof v === 'object' && objectMayContainFlags(v, depth - 1, seen)) return true;
                }
            } catch (e) { return false; }
            return false;
        }

        let keys;
        try { keys = Object.keys(obj); } catch (e) { return false; }

        for (let i = 0; i < keys.length; i++) {
            if (hasOwn.call(flags, keys[i]) || keys[i] === 'birthdate' || keys[i] === 'featureSwitch'
                    || CONTENT_KEY_SET.has(keys[i])) {
                return true;
            }
        }

        // The flag name is a value, not a key, in GraphQL feature arrays.
        try {
            if (typeof obj.feature === 'string' && hasOwn.call(flags, obj.feature) && 'enabled' in obj) {
                return true;
            }
        } catch (e) {}

        if (depth === 0) return false;

        for (let j = 0; j < keys.length; j++) {
            let child;
            try { child = obj[keys[j]]; } catch (e) { continue; }

            if (child && typeof child === 'object' && objectMayContainFlags(child, depth - 1, seen)) {
                return true;
            }
        }

        return false;
    }

    // -----------------------------------------------------------------------
    // Indicator
    // -----------------------------------------------------------------------
    const CSS = `
        #nox-indicator{position:fixed;top:20px;right:20px;width:16px;height:16px;box-sizing:content-box;padding:0;border-radius:50%;background:#9099a1;border:2px solid #fff;box-shadow:0 0 10px #9099a1;z-index:9999999;cursor:pointer}
        #nox-indicator[data-state="ok"]{background:#00ff66;box-shadow:0 0 15px #00ff66}
        #nox-indicator[data-state="warn"]{background:#ff9500;box-shadow:0 0 15px #ff9500}
        #nox-indicator[data-state="err"]{background:#ff3333;box-shadow:0 0 15px #ff3333}
        #nox-indicator:focus-visible,#nox-diagnostics :focus-visible{outline:2px solid Highlight;outline-offset:3px}
        #nox-indicator[data-hidden="true"],#nox-diagnostics[hidden]{display:none}
        #nox-diagnostics{position:fixed;top:52px;right:20px;z-index:9999999;width:min(320px,calc(100vw - 40px));max-height:calc(100vh - 72px);overflow:auto;box-sizing:border-box;padding:16px;border:1px solid GrayText;border-radius:12px;color-scheme:light dark;background:Canvas;color:CanvasText;box-shadow:0 8px 24px #0004;font:14px/1.4 system-ui,sans-serif}
        #nox-diagnostics h2{font-size:16px;margin:0;padding-right:28px}
        #nox-diagnostics dl{display:grid;grid-template-columns:1fr;gap:1px;margin:12px 0}
        #nox-diagnostics dt{color:GrayText;font-size:12px}
        #nox-diagnostics dd{margin:0 0 8px;font-variant-numeric:tabular-nums;font-weight:600;overflow-wrap:anywhere}
        #nox-diagnostics dd.nox-err{color:#e0245e}
        #nox-diagnostics .nox-code{display:block;white-space:pre;overflow-x:auto;max-width:100%;box-sizing:border-box;font:12px/1.4 ui-monospace,Consolas,Menlo,monospace;background:rgba(255,255,255,.07);border-radius:6px;padding:6px 8px;cursor:pointer;user-select:text}
        #nox-diagnostics .nox-code:hover,#nox-diagnostics .nox-code:focus-visible{background:rgba(255,255,255,.13)}
        #nox-diagnostics .nox-code[data-copied="true"]::after{content:"Copied";position:sticky;float:right;margin-left:16px;color:#00ba7c;font:600 12px/1.4 system-ui,sans-serif}
        #nox-diagnostics .nox-code[data-copied="manual"]::after{content:"Press Ctrl+C";position:sticky;float:right;margin-left:16px;color:GrayText;font:600 12px/1.4 system-ui,sans-serif}
        #nox-diagnostics button{font:inherit;margin-right:8px;padding:4px 8px;cursor:pointer}
        #nox-health-note{font-size:13px;margin:8px 0 0}
        #nox-report{display:block;box-sizing:border-box;margin-top:8px;width:100%;font:12px/1.45 ui-monospace,monospace;resize:vertical}
        #nox-report[hidden]{display:none}
        .nox-quoted{display:block;border:1px solid rgb(47,51,54);border-radius:16px;margin-top:12px;overflow:hidden;color:inherit;font:15px/20px "TwitterChirp",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:transparent}
        .nox-quoted[data-nox-theme="light"]{border-color:rgb(207,217,222)}
        .nox-quoted .nqx-head{position:relative;display:flex;gap:10px;padding:12px 12px 4px;color:inherit;transition:background-color .15s}
        .nox-quoted .nqx-head-link{position:absolute;inset:0;z-index:0}
        .nox-quoted .nqx-avatar-link{position:relative;z-index:1;display:block;flex:none}
        .nox-quoted .nqx-name,.nox-quoted .nqx-handle{position:relative;z-index:1;text-decoration:none}
        .nox-quoted .nqx-name:hover{text-decoration:underline}   /* the @handle stays plain, as on X */
        .nox-quoted .nqx-head:hover{background:rgba(255,255,255,.055)}
        .nox-quoted[data-nox-theme="light"] .nqx-head:hover{background:rgba(0,0,0,.03)}
        .nox-quoted .nqx-avatar{width:40px;height:40px;border-radius:50%;flex:none;object-fit:cover}
        .nox-quoted .nqx-name{font-weight:700;color:inherit}
        .nox-quoted .nqx-verified{display:inline-flex;vertical-align:middle;margin-left:4px}
        .nox-quoted .nqx-verified svg{display:block}
        .nox-quoted .nqx-handleline{margin-top:1px}
        .nox-quoted .nqx-handle,.nox-quoted .nqx-when{color:rgb(113,118,123)}
        .nox-quoted[data-nox-theme="light"] .nqx-handle,.nox-quoted[data-nox-theme="light"] .nqx-when{color:rgb(83,100,113)}
        .nox-quoted .nqx-text{white-space:pre-wrap;overflow-wrap:anywhere;padding:0 12px;margin:4px 0 12px;cursor:pointer}
        .nox-quoted .nqx-link{color:#1d9bf0;text-decoration:none}
        .nox-quoted .nqx-link:hover{text-decoration:underline}
        .nox-quoted .nqx-head + .nqx-player,.nox-quoted .nqx-head + .nqx-video,.nox-quoted .nqx-head + .nqx-media,.nox-quoted .nqx-head + .nqx-media-link{margin-top:8px}
        .nox-quoted .nqx-media-link{display:block}
        .nox-quoted .nqx-media{display:block;width:100%;height:auto;max-height:420px;object-fit:cover}
        .nox-quoted .nqx-player{position:relative;background:#000;overflow:hidden}
        .nox-quoted .nqx-video{display:block;width:100%;height:auto;max-height:min(600px,calc(100vh - 200px));object-fit:contain}
        .nox-quoted .nqx-player.nqx-fs .nqx-video{width:100%;height:100%;max-height:none;aspect-ratio:auto}
        /* GIF overlay: three small dark segments, bottom-left, always on. */
        .nox-quoted .nqx-gifbar{position:absolute;left:8px;bottom:8px;z-index:5;display:flex;align-items:center;gap:2px;color:#fff;font:700 13px/1 "TwitterChirp",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
        .nox-quoted .nqx-gif-btn{display:flex;align-items:center;height:24px;border-radius:5px;background:rgba(15,20,25,.9);color:#fff;box-sizing:border-box;border:0;width:26px;padding:0;justify-content:center;cursor:pointer}
        .nox-quoted .nqx-gif-label{display:flex;align-items:center;height:24px;padding:0 8px;border-radius:5px;background:rgba(83,89,95,.85);color:#fff;box-sizing:border-box}   /* lighter gray than its neighbours, as on X */
        .nox-quoted .nqx-gif-who{display:flex;align-items:center;gap:5px;height:24px;padding:0 8px;border-radius:5px;background:rgba(15,20,25,.92);color:#fff;text-decoration:none;box-sizing:border-box}   /* the poster's chip: solid */
        .nox-quoted .nqx-gif-btn:hover{background:rgba(39,44,48,.95)}
        .nox-quoted .nqx-gif-who:hover{background:rgba(39,44,48,.95)}
        .nox-quoted .nqx-gif-who img{width:16px;height:16px;border-radius:50%;object-fit:cover}
        .nox-quoted .nqx-gif-who span{white-space:nowrap;max-width:180px;overflow:hidden;text-overflow:ellipsis}
        .nox-quoted .nqx-bigplay{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:72px;height:72px;border:0;border-radius:50%;background:rgba(15,20,25,.77);color:#fff;display:flex;align-items:center;justify-content:center;padding:0;cursor:pointer;z-index:3}
        .nox-quoted .nqx-bigplay svg{margin-left:4px}   /* optical centring: a triangle's weight sits left of its box */
        .nox-quoted .nqx-bigplay:hover{background:rgba(39,44,48,.9)}
        .nox-quoted .nqx-player.nqx-playing .nqx-bigplay{display:none}
        .nox-quoted .nqx-pipph{position:absolute;inset:0;display:none;z-index:2}
        .nox-quoted .nqx-pipph.nqx-on{display:block}
        .nox-quoted .nqx-pipph-bg{position:absolute;inset:0;background-size:cover;background-position:center;filter:grayscale(1) blur(14px) brightness(.45);transform:scale(1.1)}
        .nox-quoted .nqx-pipph span{position:absolute;left:0;right:0;top:14px;text-align:center;color:#fff;font-size:15px}
        /* Always present. Unhovered: bottom-left in one dark box (time + chip) so it
           reads on a light video. Hovered: raised, no box. Pill only on the chip. */
        .nox-quoted .nqx-attrib{position:absolute;left:10px;bottom:9px;z-index:5;display:flex;align-items:center;gap:8px;max-width:calc(100% - 20px);color:#fff;font:14px/1 "TwitterChirp",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
        /* Unhovered: one dark rounded box around the time and the chip together, so it
           reads on a light video. Hovered: no box — the chip stands alone above the bar. */
        .nox-quoted .nqx-player.nqx-idle .nqx-attrib{background:rgba(15,20,25,.82);border-radius:6px;padding:3px 6px 3px 8px;left:8px;bottom:8px}
        .nox-quoted .nqx-player.nqx-idle .nqx-attrib-link{padding:0;margin:0}
        /* Hovered (bar showing): raised above the seek bar, no box, and the bar's
           own time takes over so the standalone time hides. The chip itself stays. */
        .nox-quoted .nqx-player:not(.nqx-idle) .nqx-attrib{bottom:64px}
        .nox-quoted .nqx-player:not(.nqx-playing) .nqx-attrib-time,.nox-quoted .nqx-player:not(.nqx-idle) .nqx-attrib-time{display:none}   /* before play: no 0:00; hovered: the bar's time takes over */
        /* Before play, the box only exists for a video that has an original poster
           to show. Without one there would be nothing to put in it, so no box. */
        .nox-quoted .nqx-player.nqx-noattrib:not(.nqx-playing) .nqx-attrib{display:none}
        .nox-quoted .nqx-attrib-time{font-variant-numeric:tabular-nums;font-weight:400}
        .nox-quoted .nqx-attrib-link{display:flex;align-items:center;gap:6px;min-width:0;padding:3px 8px 3px 3px;margin:-3px 0;border-radius:8px;color:#fff;text-decoration:none;transition:background-color .15s}
        .nox-quoted .nqx-attrib-link:hover{background:rgba(56,60,66,.96);text-shadow:none}   /* only while the chip itself is hovered; X's chip: light, near-solid */
        .nox-quoted .nqx-attrib-link img{width:18px;height:18px;border-radius:50%;object-fit:cover;flex:none}
        .nox-quoted .nqx-attrib-name{font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        .nox-quoted .nqx-attrib-link .nqx-attrib-verified{display:inline-flex;flex:none}
        .nox-quoted .nqx-player:not(.nqx-idle) .nqx-attrib-link .nqx-attrib-verified{display:none}   /* hovered: name only, as on X */
        .nox-quoted .nqx-bar{position:absolute;left:0;right:0;bottom:0;z-index:4;padding:10px 6px 2px;color:#fff;font:13px/1 "TwitterChirp",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:linear-gradient(transparent,rgba(0,0,0,.6));opacity:0;pointer-events:none;transition:opacity .2s}
        .nox-quoted .nqx-bar.nqx-show{opacity:1;pointer-events:auto}
        .nox-quoted .nqx-seek{position:relative;height:18px;margin:0 -6px;cursor:pointer;display:flex;align-items:center;touch-action:none}
        .nox-quoted .nqx-seek::before{content:"";position:absolute;left:0;right:0;height:3px;background:rgba(255,255,255,.3);border-radius:2px}
        .nox-quoted .nqx-seek-fill{position:absolute;left:0;height:3px;background:#fff;width:0;border-radius:2px}
        .nox-quoted .nqx-seek-fill::after{content:"";position:absolute;right:-6px;top:50%;width:12px;height:12px;border-radius:50%;background:#fff;transform:translateY(-50%) scale(0);transition:transform .1s}
        .nox-quoted .nqx-seek:hover .nqx-seek-fill::after{transform:translateY(-50%) scale(1)}
        .nox-quoted .nqx-bar-row{display:flex;align-items:center;height:38px;gap:2px}
        .nox-quoted .nqx-spring{flex:1}
        .nox-quoted .nqx-ctl{background:none;border:0;color:#fff;width:34px;height:34px;display:flex;align-items:center;justify-content:center;cursor:pointer;padding:0;border-radius:50%;flex:none}
        .nox-quoted .nqx-ctl:hover{background:rgba(255,255,255,.12)}
        .nox-quoted .nqx-time{font-variant-numeric:tabular-nums;font-size:13px;color:#fff;margin-right:4px;white-space:nowrap}
        .nox-quoted .nqx-volwrap{position:relative;display:flex;align-items:center}
        .nox-quoted .nqx-vol{position:absolute;right:50%;bottom:100%;transform:translateX(50%);background:rgba(0,0,0,.85);border-radius:10px;padding:14px 7px 10px;display:none;z-index:6}
        .nox-quoted .nqx-vol::after{content:"";position:absolute;left:0;right:0;top:100%;height:6px}   /* bridge to the button, so the hover survives the hand-off */
        .nox-quoted .nqx-volwrap:hover .nqx-vol,.nox-quoted .nqx-volwrap:focus-within .nqx-vol{display:block}
        .nox-quoted .nqx-vol-range{writing-mode:vertical-lr;direction:rtl;width:16px;height:96px;margin:0;accent-color:#fff;cursor:pointer}
        /* Settings menu: mounted on the page body when open, so it is not clipped
           by the card and can drop below the gear. Position is set in JS. */
        .nqx-pop{position:fixed;z-index:9999990;background:rgba(21,32,43,.96);border-radius:14px;color:#fff;min-width:236px;padding:6px;display:none;font:15px/1.2 "TwitterChirp",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;box-shadow:0 0 15px rgba(0,0,0,.5)}
        .nqx-pop.nqx-open{display:block}
        .nqx-pop-item{display:flex;align-items:center;gap:12px;padding:11px 12px;border-radius:10px;cursor:pointer;white-space:nowrap;min-height:44px;box-sizing:border-box}
        .nqx-pop-item:hover{background:rgba(255,255,255,.08)}
        .nqx-pop-item .nqx-dim{color:rgb(113,118,123);margin-left:6px}
        .nqx-pop-head{display:flex;align-items:center;gap:6px;padding:4px 6px;font-weight:700;font-size:17px}
        .nqx-pop-head .nqx-ctl{background:none;border:0;color:#fff;width:34px;height:34px;display:flex;align-items:center;justify-content:center;cursor:pointer;padding:0;border-radius:50%}
        .nqx-pop-head .nqx-ctl:hover{background:rgba(255,255,255,.12)}
        .nqx-pop-item .nqx-spring{flex:1}
        .nqx-pop-list{max-height:min(360px,60vh);overflow:auto}
        .nqx-pop-opt{padding:9px 12px;font-size:15px}
        #nox-diagnostics h2 a{color:inherit;text-decoration:none}
        #nox-diagnostics h2 a:hover,#nox-diagnostics h2 a:focus-visible{text-decoration:underline}
        #nox-diagnostics .nox-sub{margin:2px 0 0;color:GrayText;font-size:12px}
        #nox-diagnostics .nox-x{position:absolute;top:10px;right:10px;width:28px;height:28px;margin:0;padding:0;display:flex;align-items:center;justify-content:center;line-height:0;border-radius:50%;color:inherit}
        #nox-diagnostics .nox-x[hidden]{display:none}
        #nox-diagnostics .nox-foot{margin-top:12px;padding-top:10px;border-top:1px solid GrayText;font-size:13px}
        #nox-diagnostics .nox-foot-row{display:flex;align-items:center;flex-wrap:nowrap;gap:8px}
        #nox-diagnostics .nox-foot-row button{margin-right:0}
        #nox-diagnostics .nox-warn{margin:8px 0 0;color:#e0245e;font-size:12px;font-weight:600}
        #nox-diagnostics .nox-warn[hidden]{display:none}
    `;

    const LS_KEY = 'nox-indicator-hidden';

    // -----------------------------------------------------------------------
    // EXPERIMENTAL (experimental branch only): resolve quoted posts that X
    // withholds from timeline payloads. Implementation is at the bottom of
    // this file. Opt out with localStorage['nox-experimental-quotes'] = '0'.
    // -----------------------------------------------------------------------
    const XQ_LS_KEY = 'nox-experimental-quotes';
    const XQ_TEMPLATE_KEY = 'nox-xq-template';
    const XQ_TEMPLATE_DETAIL_KEY = 'nox-xq-template-detail';
    let experimentalQuotes = true;
    try { experimentalQuotes = localStorage.getItem(XQ_LS_KEY) !== '0'; } catch (e) {}
    let indicatorHidden = false;

    try { indicatorHidden = localStorage.getItem(LS_KEY) === '1'; } catch (e) {}

    function setIndicatorState(state) {
        const dotEl = document.getElementById('nox-indicator');
        if (dotEl) {
            dotEl.dataset.state = state;
            dotEl.title = 'AgebypassX diagnostics — ' + HEALTH_LABELS[state];
            dotEl.setAttribute('aria-label', dotEl.title);
        }
    }

    function applyIndicatorVisibility(closePanel = true) {
        const dotEl = document.getElementById('nox-indicator');
        if (dotEl) dotEl.dataset.hidden = indicatorHidden ? 'true' : 'false';
        if (indicatorHidden && closePanel) closeDiagnostics(false);
        updateDotToggle();
    }

    // Single source of truth for the visibility preference. Used by the
    // hotkey (which closes the panel when hiding) and by the panel's own
    // toggle (which keeps the panel open so it can be undone in place).
    function setIndicatorHidden(hidden, closePanel) {
        indicatorHidden = hidden;
        try { localStorage.setItem(LS_KEY, indicatorHidden ? '1' : '0'); } catch (err) {}
        applyIndicatorVisibility(closePanel !== false);
    }

    // Mirrors the current preference into the panel footer, including the
    // red "how to get it back" warning and the corner ✕ — both exist only
    // while the dot is hidden, since that is when the dot can't be clicked.
    function updateDotToggle() {
        const state = document.getElementById('nox-dot-state');
        if (state) state.textContent = indicatorHidden ? 'Hidden' : 'Shown';
        const toggle = document.getElementById('nox-dot-toggle');
        if (toggle) toggle.textContent = indicatorHidden ? 'Show dot' : 'Hide dot';
        const warn = document.getElementById('nox-dot-warn');
        if (warn) warn.hidden = !indicatorHidden;
        const x = document.getElementById('nox-diagnostics');
        const close = x && x.querySelector('.nox-x');
        if (close) close.hidden = !indicatorHidden;
    }

    function closeDiagnostics(restoreFocus) {
        const panel = document.getElementById('nox-diagnostics');
        if (panel) panel.hidden = true;
        clearInterval(panelTimer);
        const dot = document.getElementById('nox-indicator');
        if (dot) {
            dot.setAttribute('aria-expanded', 'false');
            if (restoreFocus) dot.focus();
        }
    }

    // Export a fixed set of aggregate counters. Never include URLs, account
    // identifiers, discovered keys, response data, or free-form error strings.
    function diagnosticsReport() {
        const q = stats.experimental, perf = walkPerformanceSnapshot();
        return {
            version: typeof VERSION === 'string' && /^\d+(?:\.\d+){1,3}$/.test(VERSION) ? VERSION : 'unknown',
            status: HEALTH_LABELS[status.state].toUpperCase(),
            errors: status.errors, writeFailures: writeFailures(),
            walksOverBudget: stats.overBudget.full + stats.overBudget.media,
            mediaWarningsRemoved: stats.mediaWarningsRemoved,
            contentBlurCleared: stats.contentBlurCleared.possiblySensitive + stats.contentBlurCleared.displaySetting,
            quoteRequests: q.requests, quotesSeen: q.omittedQuotes, quotesShown: q.rendered,
            quotesUnavailable: q.gone, quoteFailures: q.failed,
            walks: perf.full.walks + perf.media.walks,
            slowWalks: perf.full.slowWalks + perf.media.slowWalks,
            maxWalkMs: Math.max(perf.full.maxMs, perf.media.maxMs)
        };
    }

    // Refresh the status announcement only when the reason changes. Frequent
    // timing and counter updates should neither interrupt speech nor steal focus.
    let panelTimer = 0, panelLast = '';
    function updateDiagnosticsPanel(list) {
        const xq = stats.experimental, report = diagnosticsReport();
        const note = document.getElementById('nox-health-note'), reason = healthNote();
        if (note && note.textContent !== reason) note.textContent = reason;
        const error = stats.errors[stats.errors.length - 1];
        const lastErr = !status.internalError && status.lastErrorSource === 'quote' && xq.lastError
            ? xq.lastError.detail : error ? error.where + ': ' + error.message : 'None';
        // One column: label, then value beneath. No column can be squeezed by a
        // long value, however large the counters grow. Thousands are grouped so
        // 12,345 reads at a glance.
        const n = v => v.toLocaleString(undefined, { useGrouping: true });
        const rows = [
            ['Status', HEALTH_LABELS[status.state]],
            ['Media warnings removed', n(report.mediaWarningsRemoved)],
            ['Content blur cleared', n(report.contentBlurCleared)],
            ['Quoted posts', n(xq.omittedQuotes) + ' seen · ' + n(xq.rendered) + ' shown'
                + (xq.gone ? ' · ' + n(xq.gone) + ' unavailable' : '') + (xq.failed ? ' · ' + n(xq.failed) + ' failed' : '')],
            ['Write failures', n(report.writeFailures)],
            ['Walks over budget', n(report.walksOverBudget)],
            ['Walk performance', n(report.walks) + (report.walks === 1 ? ' walk' : ' walks')
                + ' · ' + n(report.slowWalks) + ' slow · ' + n(report.maxWalkMs) + ' ms max'],
            ['Last error', lastErr]
        ];
        const signature = JSON.stringify(rows);
        if (signature === panelLast) return;
        panelLast = signature;
        rows.forEach(([label, value], i) => {
            let detail = list.children[2 * i + 1];
            if (!detail) {
                const term = document.createElement('dt');
                term.textContent = label;
                detail = document.createElement('dd');
                list.append(term, detail);
            } else if (detail.textContent === value) return;
            if (i === rows.length - 1 && value !== 'None') {
                // The full error, in a code block that scrolls sideways rather
                // than overflowing, and copies itself on click — so a report
                // can paste exactly what happened.
                detail.className = 'nox-err';
                const code = detail.querySelector('code') || document.createElement('code');
                if (!code.parentNode) {
                    code.addEventListener('click', () => copyText(code.textContent, code));
                    code.addEventListener('keydown', event => {
                        if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            code.click();
                        }
                    });
                    detail.replaceChildren(code);
                }
                code.className = 'nox-code';
                code.textContent = value;
                code.tabIndex = 0;
                code.setAttribute('role', 'button');
                code.setAttribute('aria-label', 'Copy last error');
                code.title = 'Click to copy';
            } else {
                detail.className = '';
                detail.textContent = String(value);
            }
        });
    }

    // Copy to the clipboard; if the browser refuses, select the text so a
    // manual Ctrl+C works. Either way the block says what happened.
    function copyText(text, el) {
        const flash = state => { el.setAttribute('data-copied', state); setTimeout(() => el.removeAttribute('data-copied'), 1500); };
        const select = () => { const r = document.createRange(); r.selectNodeContents(el); const s = window.getSelection(); s.removeAllRanges(); s.addRange(r); };
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(() => flash('true'), () => { select(); flash('manual'); });
        } else {
            select();
            try { flash(document.execCommand && document.execCommand('copy') ? 'true' : 'manual'); } catch (e) { flash('manual'); }
        }
    }
    function startPanelLive() {
        clearInterval(panelTimer);
        panelTimer = setInterval(() => {
            const panel = document.getElementById('nox-diagnostics');
            if (!panel || panel.hidden) return clearInterval(panelTimer);
            updateDiagnosticsPanel(panel.querySelector('dl'));
        }, 400);
    }

    function createDiagnosticsPanel() {
        const panel = document.createElement('section');
        panel.id = 'nox-diagnostics';
        panel.hidden = true;
        panel.setAttribute('aria-labelledby', 'nox-diagnostics-title');

        const title = document.createElement('h2');
        title.id = 'nox-diagnostics-title';
        const versionLink = document.createElement('a');
        versionLink.href = RELEASES_URL;
        versionLink.target = '_blank';
        versionLink.rel = 'noopener';
        versionLink.textContent = 'AgebypassX v' + VERSION;
        title.appendChild(versionLink);
        const subtitle = document.createElement('p');
        subtitle.className = 'nox-sub';
        subtitle.textContent = 'Diagnostics';
        const note = document.createElement('p');
        note.id = 'nox-health-note';
        note.setAttribute('role', 'status');
        const list = document.createElement('dl');
        // Corner ✕, shown ONLY while the dot is hidden (see updateDotToggle):
        // that is the one state where the dot can't be clicked to close the
        // panel. Flex-centred SVG so no font metrics can push it off-centre.
        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'nox-x';
        close.hidden = true;
        close.setAttribute('aria-label', 'Close');
        close.innerHTML = '<svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">' +
            '<path d="M1 1l12 12M13 1L1 13" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
        close.addEventListener('click', () => closeDiagnostics(true));
        const copy = document.createElement('button');
        copy.id = 'nox-copy-diagnostics';
        copy.type = 'button';
        copy.textContent = 'Copy diagnostics';
        copy.title = 'Copy version, health, counts and timings only';
        const result = document.createElement('span');
        result.id = 'nox-copy-result';
        result.setAttribute('role', 'status');
        const report = document.createElement('textarea');
        report.id = 'nox-report';
        report.readOnly = true;
        report.hidden = true;
        report.rows = 5;
        report.setAttribute('aria-label', 'Diagnostics to copy');
        copy.addEventListener('click', async () => {
            const text = JSON.stringify(diagnosticsReport(), null, 2);
            report.hidden = true;
            result.textContent = '';
            try {
                await navigator.clipboard.writeText(text);
                result.textContent = 'Copied';
            } catch (e) {
                report.value = text;
                report.hidden = false;
                result.textContent = 'Copy the selected text.';
                if (!panel.hidden) {
                    report.focus();
                    report.select();
                }
            }
        });
        // Footer: the one user setting this script has, shown and changeable.
        const foot = document.createElement('div');
        foot.className = 'nox-foot';
        const row = document.createElement('div');
        row.className = 'nox-foot-row';
        row.appendChild(document.createTextNode('Status dot: '));
        const dotState = document.createElement('span');
        dotState.id = 'nox-dot-state';
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.id = 'nox-dot-toggle';
        toggle.addEventListener('click', () => setIndicatorHidden(!indicatorHidden, false));
        row.append(dotState, toggle);
        // Shown only while the dot is hidden. A hidden dot can't be clicked to
        // get this panel back, so say how — in red, on its own line so the
        // row above never reflows when the button label changes.
        const warn = document.createElement('p');
        warn.className = 'nox-warn';
        warn.id = 'nox-dot-warn';
        warn.setAttribute('role', 'status');
        warn.textContent = 'The dot is hidden. Press Alt + . to show it again.';
        foot.append(row, warn);
        updateDotToggle();
        panel.addEventListener('keydown', event => {
            if (event.key !== 'Escape' || panel.hidden) return;
            event.stopPropagation();
            closeDiagnostics(true);
        });
        panel.append(title, subtitle, note, list, close, copy, result, report, foot);
        return panel;
    }

    function onDotClick() {
        const panel = document.getElementById('nox-diagnostics');
        if (panel?.hidden) {
            panel.hidden = false;
            panel.querySelector('#nox-report').hidden = true;
            panel.querySelector('#nox-copy-result').textContent = '';
            panelLast = '';
            updateDiagnosticsPanel(panel.querySelector('dl'));
            startPanelLive();
            this.setAttribute('aria-expanded', 'true');
        } else if (panel) {
            closeDiagnostics(false);
        }

        console.group('[Nox] diagnostics v' + VERSION);
        console.log('status:', HEALTH_LABELS[status.state].toUpperCase(), '| total errors:', status.errors);
        console.log('health detail:', healthNote());

        console.log('data observed:', {
            initialStateObject: stats.gateHits.state > 0,
            knownFlags: flagNames.some(name => stats.found[name] > 0)
        });

        console.log('gate hits:', stats.gateHits);
        console.log('walks over budget:', stats.overBudget);
        console.log('walk performance:', walkPerformanceSnapshot());

        console.log('flags found:', stats.found);
        console.log('flags changed:', stats.changed);
        console.log('flag process/write failures:', stats.writeFailed);
        console.log('content write failures:', stats.contentWriteFailed);
        console.log('birthdate:', stats.birthdate);
        console.log('media warnings removed:', stats.mediaWarningsRemoved);
        console.log('content blur cleared:', stats.contentBlurCleared);
        console.log('experimental quotes:', { ...stats.experimental },
            '| pending:', omittedQuotes.size, '| template:', !!XQ.template, '| auth:', !!XQ.auth,
            '| enabled:', experimentalQuotes);

        // How to read the counters above, per flag:
        //   found > 0, changed > 0, writeFailed = 0
        //       -> working normally
        //   found > 0, changed = 0, writeFailed = 0
        //       -> already had the desired value
        //   found > 0, writeFailed > 0
        //       -> flag exposed but couldn't be fully processed/written
        //          (covers throws on read, failed writes, read-back
        //          mismatches)
        //   found = 0
        //       -> not encountered; possible rename/removal/experiment/
        //          region difference (warning signal, not proof)
        console.log('reading guide:\n' +
            '  found>0 changed>0 writeFailed=0 : working normally\n' +
            '  found>0 changed=0 writeFailed=0 : already at desired value\n' +
            '  found>0 writeFailed>0           : flag present, processing/writes incomplete\n' +
            '  found=0                         : not encountered (rename/removal/experiment/region)');

        if (stats.unknown.length) {
            console.info('related keys (kept across loads; NOT verified flags):', stats.unknown);
        }
        if (stats.errors.length) {
            console.warn('recent errors:', stats.errors);
        }
        console.groupEnd();
    }

    function mountIndicator() {
        const body = document.body;
        if (!body) return;
        const styleTarget = document.head || body;

        let style = document.getElementById('nox-indicator-style');
        if (!style) {
            style = document.createElement('style');
            style.id = 'nox-indicator-style';
            style.textContent = CSS;
        }
        if (style.parentNode !== styleTarget) styleTarget.appendChild(style);

        let panel = document.getElementById('nox-diagnostics');
        if (!panel) panel = createDiagnosticsPanel();

        let dot = document.getElementById('nox-indicator');
        if (!dot) {
            dot = document.createElement('button');
            dot.type = 'button';
            dot.id = 'nox-indicator';
            dot.setAttribute('aria-label', 'AgebypassX diagnostics');
            dot.setAttribute('aria-controls', panel.id);
            dot.addEventListener('click', onDotClick);
        }
        if (dot.parentNode !== body) body.appendChild(dot);
        if (panel.parentNode !== body) body.appendChild(panel);

        dot.setAttribute('aria-expanded', String(!panel.hidden));
        setIndicatorState(status.state);
        applyIndicatorVisibility();
    }

    // Set by Hook 1 once its accessor is installed, and declared here
    // because the watcher below runs before Hook 1's code does: it is what
    // lets the watcher put the accessor back if page code replaces it.
    let recheckStateHook = function() {};

    (function watchIndicator() {
        let watchedRoot, watchedHead, watchedBody;
        const observer = new MutationObserver(syncIndicator);

        function syncIndicator() {
            const root = document.documentElement;
            const head = document.head;
            const body = document.body;
            if (root !== watchedRoot || head !== watchedHead || body !== watchedBody) {
                observer.disconnect();
                // Watch only the containers we use, not every timeline mutation.
                // Watching document also handles the root being created/replaced.
                observer.observe(document, { childList: true });
                if (root) observer.observe(root, { childList: true });
                if (head) observer.observe(head, { childList: true });
                if (body) observer.observe(body, { childList: true });
                watchedRoot = root;
                watchedHead = head;
                watchedBody = body;
            }
            // One descriptor lookup on each of these infrequent callbacks.
            recheckStateHook();
            mountIndicator();
        }

        document.addEventListener('DOMContentLoaded', syncIndicator, { once: true });
        syncIndicator();
    })();

    // -----------------------------------------------------------------------
    // Hotkey: Alt+. toggles the indicator (persisted)
    // -----------------------------------------------------------------------
    document.addEventListener('keydown', function(e) {
        if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === 'Period') {
            e.preventDefault();
            e.stopPropagation();

            setIndicatorHidden(!indicatorHidden);
        }
    }, true);

    // -----------------------------------------------------------------------
    // Patcher
    // -----------------------------------------------------------------------
    function isSafeObject(val, visited) {
        if (!val || typeof val !== 'object') return false;
        if (visited.has(val)) return false;
        if (typeof Node !== 'undefined' && val instanceof Node) return false;
        if (val === window || val === document) return false;
        return true;
    }

    // Boolean coercion for feature flags: number-typed switches are 1/0.
    // Do NOT use for non-boolean desired values (birthdate etc.).
    function coerceLike(sample, desired) {
        if (typeof sample === 'string') return String(desired);
        if (typeof sample === 'number') return desired ? 1 : 0;
        return desired;
    }

    // General scalar coercion for non-boolean desired values: preserves
    // string/number typing of the stored value without truthiness
    // collapsing (coerceLike(1995, 1990) would return 1!).
    function coerceScalarLike(sample, desired) {
        if (typeof sample === 'string') return String(desired);
        if (typeof sample === 'number') return Number(desired);
        return desired;
    }

    // Verified write: assign, then read back. Catches both throwing
    // assignments (via the caller's catch) and setters that accept the
    // write without retaining the value (read-back mismatch).
    function verifiedWrite(obj, key, next) {
        obj[key] = next;
        return obj[key] === next;
    }

    function count(map, key) {
        map[key] = (map[key] || 0) + 1;
    }

    function applyFlags(obj) {
        for (let i = 0; i < flagNames.length; i++) {
            const key = flagNames[i];
            try {
                if (key in obj && obj[key] !== undefined) {
                    count(stats.found, key);
                    const val = obj[key];

                    if (val && typeof val === 'object' && 'value' in val) {
                        const next = coerceLike(val.value, flags[key]);
                        if (val.value !== next) {
                            if (verifiedWrite(val, 'value', next)) {
                                count(stats.changed, key);
                            } else {
                                count(stats.writeFailed, key);
                            }
                        }
                    } else {
                        const next = coerceLike(val, flags[key]);
                        if (obj[key] !== next) {
                            if (verifiedWrite(obj, key, next)) {
                                count(stats.changed, key);
                            } else {
                                count(stats.writeFailed, key);
                            }
                        }
                    }
                }
            } catch (e) {
                // Covers throws anywhere in the per-flag block, including
                // reads — hence "process/write failures".
                count(stats.writeFailed, key);
            }
        }
    }

    // Heuristic scanner: reports keys that LOOK related (age/birth/sensitive/
    // blur/restrict/...) encountered during walks.
    //
    // SCOPE LIMITATION: this only runs during a gated patch. A fully renamed flag
    // structure may never reach this scanner. It discovers additional
    // flags adjacent to known structures — it is NOT a complete rename
    // detector.
    const HINT_RE = /(^|[^a-z])(age|birth|minor|sensitive|blur|restrict|verif|interstitial)([^a-z]|$)/i;
    const seenHints = new Set();   // logged to the console once per load
    // Candidates outlive the load that first showed them: a renamed flag is
    // usually recognised long after. Keep the console and storage names-only.
    const knownHints = new Set();  // everything in stats.unknown

    function loadRelatedKeys() {
        let saved;
        try { saved = JSON.parse(localStorage.getItem(RELATED_KEYS_LS) || '[]'); } catch (e) { return; }
        if (!Array.isArray(saved)) return;
        for (let i = 0; i < saved.length && stats.unknown.length < MAX_RELATED_KEYS; i++) {
            if (typeof saved[i] === 'string' && saved[i].length <= 100 && HINT_RE.test(saved[i])
                    && !hasOwn.call(flags, saved[i]) && !knownHints.has(saved[i])) {
                stats.unknown.push(saved[i]);
                knownHints.add(saved[i]);
            }
        }
    }

    function rememberRelatedKey(k) {
        if (knownHints.has(k)) return;
        knownHints.add(k);
        stats.unknown.push(k);
        if (stats.unknown.length > MAX_RELATED_KEYS) knownHints.delete(stats.unknown.shift());
        try {
            localStorage.setItem(RELATED_KEYS_LS, JSON.stringify(stats.unknown));
        } catch (e) { /* blocked storage: this load's list still shows */ }
    }

    loadRelatedKeys();

    function scanForRelatedKeys(obj) {
        let keys;
        try { keys = Object.keys(obj); } catch (e) { return; }

        for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            if (k.length <= 100 && !hasOwn.call(flags, k) && !seenHints.has(k) && HINT_RE.test(k)) {
                seenHints.add(k);
                rememberRelatedKey(k);
                console.info('[Nox] related key seen:', k);
            }
        }
    }

    function hasUsableMedia(obj) {
        if (!obj || typeof obj !== 'object') return false;
        const url = obj.media_url_https;
        if (typeof url !== 'string' || !/^https:\/\/(?:pbs|video)\.twimg\.com\//.test(url)
                || !['photo', 'video', 'animated_gif'].includes(obj.type)) return false;
        const availability = obj.ext_media_availability && obj.ext_media_availability.status;
        if (availability && availability !== 'Available') return false;
        if (obj.type !== 'photo') {
            const variants = obj.video_info && obj.video_info.variants;
            if (!Array.isArray(variants) || !variants.some(variant => variant
                    && /^https:\/\/video\.twimg\.com\//.test(variant.url))) return false;
        }
        return true;
    }

    function removeWarning(owner, key) {
        if (owner && hasOwn.call(owner, key) && owner[key] && typeof owner[key] === 'object') {
            stats.contentChecks++;
            if (Reflect.deleteProperty(owner, key)) stats.mediaWarningsRemoved++;
            else stats.contentWriteFailed++;
        }
    }

    function removeMediaWarnings(obj) {
        // GraphQL can attach the blur to a post wrapper instead of a media entry.
        if (obj.__typename === 'TweetWithVisibilityResults' || (obj.tweet && obj.media_visibility_results)) {
            const visibility = obj.media_visibility_results || obj.mediaVisibilityResults;
            if (visibility && visibility.blurred_image_interstitial) {
                if (hasUsableMediaList(obj.tweet)) {
                    removeWarning(visibility, 'blurred_image_interstitial');
                }
            }
        }
        // Only modify media entries with a usable X CDN URL.
        if (!hasOwn.call(obj, 'sensitive_media_warning') && !hasOwn.call(obj, 'blurred_image_interstitial')
                && !hasOwn.call(obj, 'media_visibility_results') && !hasOwn.call(obj, 'media_results')) return;
        if (!hasUsableMedia(obj)) return;
        removeWarning(obj, 'sensitive_media_warning');
        removeWarning(obj, 'blurred_image_interstitial');
        removeWarning(obj.media_visibility_results, 'blurred_image_interstitial');
        const result = obj.media_results && obj.media_results.result;
        if (result) removeWarning(result.media_visibility_results, 'blurred_image_interstitial');
    }

    // Media list for an inner tweet object, preferring the modern shape.
    function mediaOf(tweet) {
        if (!tweet || typeof tweet !== 'object') return null;
        const modern = tweet.media_entities2;
        if (Array.isArray(modern) && modern.length) return modern;
        const legacy = tweet.legacy && tweet.legacy.extended_entities && tweet.legacy.extended_entities.media;
        return Array.isArray(legacy) && legacy.length ? legacy : null;
    }

    function hasUsableMediaList(tweet) {
        const media = mediaOf(tweet);
        return !!media && media.every(hasUsableMedia);
    }

    function checkContentFlag(owner, key, desired, counter) {
        stats.contentChecks++;
        try {
            const cur = owner[key];
            const next = coerceLike(cur, desired);
            if (cur === next) return;
            if (verifiedWrite(owner, key, next)) stats.contentBlurCleared[counter]++;
            else stats.contentWriteFailed++;
        } catch (e) { stats.contentWriteFailed++; }
    }

    // X's one-click "View" blur ("The following media includes potentially
    // sensitive content") is drawn when a post is possibly_sensitive AND the
    // account preference display_sensitive_media is off. Both are display
    // flags — the media URL is already in the payload — so flipping either
    // removes the click. Both are flipped, type-preserving, with the same
    // verified-write machinery as the feature flags.
    function clearContentBlur(obj) {
        try {
            if (hasOwn.call(obj, 'display_sensitive_media')) {
                checkContentFlag(obj, 'display_sensitive_media', true, 'displaySetting');
            }
        } catch (e) {}

        // Scoped to a post's `legacy` object on purpose: the same key on a
        // user object is the profile warning ("Caution: This profile may
        // include potentially sensitive content"), a different surface that
        // stays exactly as X sent it. Guarded by usable media for the same
        // reason removeMediaWarnings is: only unblur what can actually be
        // shown, so a post whose media X withheld keeps its warning.
        try {
            const legacy = obj.legacy;
            if (legacy && typeof legacy === 'object' && legacy.possibly_sensitive !== undefined
                    && legacy.possibly_sensitive !== null && hasUsableMediaList(obj)) {
                checkContentFlag(legacy, 'possibly_sensitive', false, 'possiblySensitive');
            }
        } catch (e) {}
    }

    function contentChanges() {
        return stats.mediaWarningsRemoved + stats.contentBlurCleared.possiblySensitive
            + stats.contentBlurCleared.displaySetting;
    }

    // Experimental bookkeeping. X sends "quoted_status_result": {} for a quoted
    // post it withholds from a timeline, but keeps legacy.quoted_status_id_str
    // (and usually quoted_status_permalink). Remember parent -> quoted so the
    // DOM layer can resolve it later. No network here.
    const omittedQuotes = new Map(); // parentId -> { quotedId, since }
    const XQ_MAX_TRACKED = 500;

    // Experimental resolver state. Declared here, not at the bottom, because
    // Hook 1 can run recordOmittedQuote() before later lines have executed.
    const XQ = {
        MAX_INFLIGHT: 3, MAX_PER_PAGE: 60, SPACING_MS: 200, GIVE_UP_MS: 30000,
        UNAVAILABLE_RE: /^This post is unavailable\.?$/,
        LOADING_TEXT: 'Loading…',
        template: null,         // validated TweetResultByRestId URL
        templateDetail: null,   // validated TweetDetail URL
        auth: null,             // { authorization, 'x-csrf-token', ... } from a real call
        nativeFetch: null,
        account: undefined,     // undefined during setup, null for memory-only use
        generation: 0,          // rejects late responses, even after an A → B → A switch
        controllers: new Set(),
        originalCards: new WeakMap(),
        openMenus: new Set(),    // video menus may be attached outside the card
        cache: new Map(),       // quotedId -> tweet | null (failed)
        inflight: 0, lastLaunch: 0, timer: 0,
        inflightIds: new Set() // quotes with a request in flight; never relaunch these
    };
    let xqObserver = null, xqObserverWaiting = false, xqBatchChecked = false;

    function xqValidId(value) {
        return typeof value === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(value);
    }

    function recordOmittedQuote(obj) {
        if (!experimentalQuotes || !obj || typeof obj !== 'object') return;
        try {
            const legacy = obj.legacy;
            if (!legacy || typeof legacy !== 'object' || !legacy.quoted_status_id_str) return;
            const r = obj.quoted_status_result && obj.quoted_status_result.result;
            const inner = r && r.__typename === 'TweetWithVisibilityResults' ? r.tweet : r;
            if (inner && inner.legacy && typeof inner.legacy === 'object') return;   // X already sent the tweet
            // Anything else is a quote X withheld: an empty {}, a null result, the
            // field missing entirely, or a tombstone (TweetUnavailable /
            // TweetTombstone) — which is what later timeline pages carry.
            const parentId = obj.rest_id || legacy.id_str;
            const quotedId = legacy.quoted_status_id_str;
            // IDs become part of both CSS selectors and local post links.
            if (!xqValidId(parentId) || !xqValidId(quotedId)) return;
            // Check once per synchronous batch, never per walked object. The
            // initial-state hook can run before the cache has been initialized.
            if (XQ.account !== undefined && !xqBatchChecked) {
                xqBatchChecked = true;
                queueMicrotask(() => { xqBatchChecked = false; });
                xqSyncAccount();
            }
            if (omittedQuotes.has(parentId)) return;
            if (omittedQuotes.size >= XQ_MAX_TRACKED) omittedQuotes.delete(omittedQuotes.keys().next().value);
            omittedQuotes.set(parentId, { quotedId, since: null });
            stats.experimental.omittedQuotes++;
            ensureQuoteObserver();
            scheduleQuoteScan();
        } catch (e) {}
    }

    function patchObject(obj) {
        removeMediaWarnings(obj);
        clearContentBlur(obj);
        recordOmittedQuote(obj);
        applyFlags(obj);
        scanForRelatedKeys(obj);

        // GraphQL feature-array entries: {feature: "name", enabled: <bool>}
        try {
            const fname = obj.feature;
            if (typeof fname === 'string' && hasOwn.call(flags, fname) && 'enabled' in obj) {
                count(stats.found, fname);
                try {
                    const next = coerceLike(obj.enabled, flags[fname]);
                    if (obj.enabled !== next) {
                        if (verifiedWrite(obj, 'enabled', next)) {
                            count(stats.changed, fname);
                        } else {
                            count(stats.writeFailed, fname);
                        }
                    }
                } catch (e) {
                    count(stats.writeFailed, fname);
                }
            }
        } catch (e) {}

        // Birthdate spoofing — type-preserving, verified writes; same
        // machinery as the flags. Missing fields are filled with
        // plain numbers; existing string/number types are preserved.
        try {
            if (obj.birthdate && typeof obj.birthdate === 'object') {
                stats.birthdate.seen++;
                const b = obj.birthdate;
                const fields = [
                    ['year',  BIRTHDATE.year],
                    ['month', BIRTHDATE.month],
                    ['day',   BIRTHDATE.day]
                ];

                for (let i = 0; i < fields.length; i++) {
                    try {
                        const cur = b[fields[i][0]];
                        const next = coerceScalarLike(cur, fields[i][1]);
                        if (cur !== next) {
                            if (verifiedWrite(b, fields[i][0], next)) {
                                stats.birthdate.changed++;
                            } else {
                                stats.birthdate.failed++;
                            }
                        }
                    } catch (e) {
                        stats.birthdate.failed++;
                    }
                }
            }
        } catch (e) {}
    }

    // Children worth walking: every object-valued own property, or the
    // values of a Map / Set, which has no enumerable keys of its own.
    // Browser globals are skipped by name as before, and a property that
    // throws on read is skipped. A failing Object.keys() is deliberately
    // NOT caught here: it has to reach patch(), which reports the object as
    // a traversal error.
    function collectChildren(obj) {
        const out = [];
        if (obj instanceof Map || obj instanceof Set) {
            for (const v of obj.values()) {
                if (v && typeof v === 'object') out.push(v);
            }
            return out;
        }
        const keys = Object.keys(obj);
        for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            if (k === 'window' || k === 'document' || k === 'parent' || k === 'top') continue;
            let c;
            try { c = obj[k]; } catch (e) { continue; }
            if (c && typeof c === 'object') out.push(c);
        }
        return out;
    }

    // Iterative depth-first traversal preserves deep-state coverage without
    // using the JS call stack. Each frame retains only its own child list.
    // True = traversal completed with no internal patch error. A walk cut
    // off at its node budget still returns true: the cut is counted in
    // stats.overBudget, not treated as an error.
    // Per-flag write failures remain separate diagnostics, not traversal errors.
    function patch(root, mediaOnly = false) {
        const started = walkNow();
        const kind = mediaOnly ? 'media' : 'full';
        const visited = new WeakSet();
        const stack = [{ obj: root, children: null, index: 0 }];
        let ok = true;
        let remaining = MAX_WALK_NODES[kind];

        while (stack.length) {
            const frame = stack[stack.length - 1];
            try {
                if (frame.children === null) {
                    if (!isSafeObject(frame.obj, visited)) {
                        stack.pop();
                        continue;
                    }
                    visited.add(frame.obj);
                    if (--remaining < 0) {
                        stats.overBudget[kind]++;
                        break;
                    }
                    if (mediaOnly) {
                        removeMediaWarnings(frame.obj);
                        clearContentBlur(frame.obj);
                    } else patchObject(frame.obj);
                    frame.children = collectChildren(frame.obj);
                }

                if (frame.index === frame.children.length) {
                    stack.pop();
                    continue;
                }
                stack.push({ obj: frame.children[frame.index++], children: null, index: 0 });
            } catch (e) {
                markError(e, 'walk');
                ok = false;
                stack.pop();
            }
        }
        recordWalk(kind, started, remaining);
        updateWalkHealth(ok && remaining >= 0, mediaOnly);
        return ok;
    }

    function spoofAs(nativeFn, fn, name) {
        try {
            Object.defineProperty(fn, 'length', { value: nativeFn.length, configurable: true });
        } catch (e) {}
        try {
            Object.defineProperty(fn, 'name', { value: name, configurable: true });
        } catch (e) {}
    }

    console.log('[Nox] v' + VERSION + ' loaded');

    // -----------------------------------------------------------------------
    // Hook 1: __INITIAL_STATE__
    // -----------------------------------------------------------------------
    try {
        let stateVal;
        let canInstallStateHook = true;

        // If injection ran slightly late (after X's first assignment),
        // capture the existing value and patch it BEFORE installing the
        // accessor — otherwise defineProperty() would replace the
        // populated property with an accessor backed by undefined.
        //
        // If the capture itself fails (e.g. an existing getter throws),
        // do NOT install our accessor: replacing the property then would
        // destroy the live state. Leave it alone; the other hooks still run.
        try {
            if (Object.prototype.hasOwnProperty.call(window, '__INITIAL_STATE__')) {
                stateVal = window.__INITIAL_STATE__;

                if (stateVal && typeof stateVal === 'object') {
                    stats.gateHits.state++;
                    patch(stateVal);
                }
            }
        } catch (e) {
            canInstallStateHook = false;
            markError(e, 'Existing state capture');
        }

        // Kept as a value so the re-check below can recognise our own
        // accessor and put the same one back.
        const stateDesc = {
            configurable: true,
            enumerable: true,

            get: function() { return stateVal; },

            set: function(newValue) {
                // Only object assignments are meaningful state updates.
                if (newValue && typeof newValue === 'object') {
                    stats.gateHits.state++;
                    try {
                        patch(newValue);
                    } catch (e) {
                        markError(e, 'State patch');
                    }
                }
                stateVal = newValue;
            }
        };

        if (canInstallStateHook) {
            let takeoverReported = false;   // a failure to take the property back is said once per load

            // The accessor is configurable, so page code CAN replace or
            // delete it (Object.defineProperty / delete; a plain assignment
            // goes through the setter and cannot). The indicator watcher
            // calls this on its infrequent callbacks. If the property is no
            // longer ours, its current value is taken as the state, patched
            // as above, and the accessor put back. A value that can't be
            // read is left alone; a property that can't be replaced ends
            // the re-check for this load. Both are reported once, not on
            // every callback.
            function ensureStateAccessor() {
                try {
                    const current = Object.getOwnPropertyDescriptor(window, '__INITIAL_STATE__');
                    if (current && current.get === stateDesc.get) return;

                    // undefined once the property was deleted: keep the state we hold.
                    if (current) {
                        const foreign = window.__INITIAL_STATE__;
                        // The object we already patched and hold: only the
                        // accessor was replaced, not the state.
                        if (foreign !== stateVal) {
                            stateVal = foreign;
                            if (stateVal && typeof stateVal === 'object') {
                                stats.gateHits.state++;
                                patch(stateVal);
                            }
                        }
                    }

                    try {
                        Object.defineProperty(window, '__INITIAL_STATE__', stateDesc);
                    } catch (e) {
                        recheckStateHook = function() {};
                        markError(e, 'State accessor re-install');
                    }
                } catch (e) {
                    if (!takeoverReported) {
                        takeoverReported = true;
                        markError(e, 'State re-capture');
                    }
                }
            }

            recheckStateHook = ensureStateAccessor;
            Object.defineProperty(window, '__INITIAL_STATE__', stateDesc);
        }
    } catch (e) {
        markError(e, '__INITIAL_STATE__ hook');
    }

    // -----------------------------------------------------------------------
    // Hook 2: Object.assign — only patch state-like objects
    // -----------------------------------------------------------------------
    const originalAssign = Object.assign;

    function noxAssign(target) {
        const result = originalAssign.apply(this, arguments);
        try {
            if (target && typeof target === 'object') {
                if (target.featureSwitch || target.entities || target.users) {
                    stats.gateHits.assign++;
                    patch(target);
                }
            }
        } catch (e) {
            markError(e, 'Object.assign patch');
        }
        return result;
    }

    spoofAs(originalAssign, noxAssign, 'assign');
    Object.assign = noxAssign;

    // -----------------------------------------------------------------------
    // Hook 3: JSON.parse — gated on known flags and warning fields
    // -----------------------------------------------------------------------
    const originalParse = JSON.parse;

    function noxParse(text, reviver) {
        const result = originalParse.apply(this, arguments);
        try {
            if (result && typeof result === 'object' && textMayContainFlags(text)) {
                stats.gateHits.parse++;
                patch(result);
            }
        } catch (e) {
            markError(e, 'JSON.parse patch');
        }
        return result;
    }

    spoofAs(originalParse, noxParse, 'parse');
    JSON.parse = noxParse;

    const stringify = JSON.stringify;

    function patchMediaText(raw) {
        const data = originalParse(raw);
        if (!data || typeof data !== 'object') return raw;
        const before = contentChanges();
        patch(data, true);
        return contentChanges() !== before ? stringify(data) : raw;
    }

    // X's TanStack page scripts store API results in the Seroval "tsr"
    // reference table, including chunks delivered after the first paint.
    // Patch a result before either the router or the stream receives it.
    function patchHydrationResult(result) {
        try {
            if (!result || typeof result !== 'object' || result.kind !== 'Result.Ok') return;
            const field = Object.getOwnPropertyDescriptor(result, 'value');
            if (!field || !field.writable || typeof field.value !== 'string'
                    || field.value.length > MAX_RESPONSE_TEXT_LENGTH
                    || !(MEDIA_WARNING_RE.test(field.value) || CONTENT_KEYS.some(k => field.value.includes(k)))) return;
            const updated = patchMediaText(field.value);
            if (updated !== field.value) result.value = updated;
        } catch (e) { /* Leave an unexpected or immutable result alone. */ }
    }

    try {
        const references = window.$R || (window.$R = {});
        const existing = Object.getOwnPropertyDescriptor(references, 'tsr');
        function watchReferences(table) {
            if (!Array.isArray(table)) return table;
            table.forEach(patchHydrationResult);
            return new Proxy(table, {
                set(target, key, value) {
                    patchHydrationResult(value);
                    return Reflect.set(target, key, value);
                }
            });
        }
        if (!existing) {
            Object.defineProperty(references, 'tsr', {
                configurable: true,
                enumerable: true,
                set(table) {
                    Object.defineProperty(references, 'tsr', {
                        configurable: true, enumerable: true, writable: true, value: watchReferences(table)
                    });
                }
            });
        } else if (existing.writable && Array.isArray(existing.value)) {
            references.tsr = watchReferences(existing.value);
        }
    } catch (e) {
        markError(e, 'Page hydration hook');
    }

    // -----------------------------------------------------------------------
    // Hook 4: Response.json — fetch responses parse internally and
    // bypass the JSON.parse hook. (response.text() → JSON.parse and
    // WebSocket frames → JSON.parse are already covered by Hook 3.)
    // -----------------------------------------------------------------------
    function isXApiUrl(value) {
        try {
            const url = new URL(value);
            return url.protocol === 'https:' && /^(?:api\.|www\.)?(?:x|twitter)\.com$/.test(url.hostname)
                && /^\/(?:i\/api\/|graphql\/|1\.1\/|2\/)/.test(url.pathname);
        } catch (e) { return false; }
    }

    try {
        if (window.Response && Response.prototype && typeof Response.prototype.json === 'function') {
            const originalJson = Response.prototype.json;

            function noxJson() {
                return originalJson.apply(this, arguments).then(data => {
                    try {
                        if (data && typeof data === 'object') {
                            if (objectMayContainFlags(data, JSON_SCAN_DEPTH)) {
                                stats.gateHits.json++;
                                patch(data);
                            } else if (isXApiUrl(this.url)) {
                                patch(data, true);
                            }
                        }
                    } catch (e) {
                        markError(e, 'Response.json patch');
                    }
                    return data;
                });
            }

            spoofAs(originalJson, noxJson, 'json');
            Response.prototype.json = noxJson;
        }
    } catch (e) {
        markError(e, 'Response.json hook');
    }

    // -----------------------------------------------------------------------
    // Hook 6: XMLHttpRequest.response — X issues GraphQL over
    // XMLHttpRequest, and a request sent with responseType 'json' is parsed
    // by the browser: it reaches neither JSON.parse nor Response.json. The
    // value is gated exactly as in Hook 4.
    // -----------------------------------------------------------------------
    try {
        const xhrProto = window.XMLHttpRequest && XMLHttpRequest.prototype;
        const responseDesc = xhrProto && Object.getOwnPropertyDescriptor(xhrProto, 'response');
        if (responseDesc && typeof responseDesc.get === 'function') {
            Object.defineProperty(xhrProto, 'response', {
                configurable: true,
                enumerable: responseDesc.enumerable,
                get: function() {
                    const value = responseDesc.get.call(this);
                    try {
                        if (value && typeof value === 'object') {
                            if (objectMayContainFlags(value, JSON_SCAN_DEPTH)) {
                                stats.gateHits.xhr++;
                                patch(value);
                            } else if (isXApiUrl(this.responseURL)) {
                                patch(value, true);
                            }
                        }
                    } catch (e) {
                        markError(e, 'XMLHttpRequest.response patch');
                    }
                    return value;
                }
            });
        }
    } catch (e) {
        markError(e, 'XMLHttpRequest hook');
    }

    // -----------------------------------------------------------------------
    // EXPERIMENTAL: resolve quoted posts withheld from timelines
    // -----------------------------------------------------------------------
    // X sends "quoted_status_result": {} for a quoted post it withholds from a
    // timeline (typically NSFW-labeled accounts) while the permalink still
    // serves it. This section:
    //   (a) learns the exact TweetResultByRestId request the page itself
    //       makes, keeping session headers in memory only;
    //   (b) replays that request per withheld quote with only tweetId swapped,
    //       and runs the result through the normal patcher so any interstitial
    //       or blur on it is cleared like everywhere else;
    //   (c) renders a card in place of "This post is unavailable."
    // It never touches X's internals; it is a DOM overlay. Politeness: results
    // are cached, at most three requests are in flight, launches are spaced out,
    // there is a per-page cap, and a 429 stops everything.
    // -----------------------------------------------------------------------
    const XQ_HEADER_NAMES = ['authorization', 'x-csrf-token', 'x-twitter-auth-type', 'x-twitter-active-user', 'x-twitter-client-language'];
    function xqHeadersOf(init) {
        try {
            const h = init && init.headers;
            if (!h) return null;
            const get = typeof h.get === 'function' ? k => h.get(k) : k => h[k];
            const out = Object.create(null);
            for (const k of XQ_HEADER_NAMES) {
                const v = get(k);
                if (typeof v === 'string' && v) out[k] = v;
            }
            return out.authorization && out['x-csrf-token'] ? out : null;
        } catch (e) { return null; }
    }

    const XQ_REST = { operation: 'TweetResultByRestId', idKey: 'tweetId', slot: 'template', store: XQ_TEMPLATE_KEY, seen: 'templateSeen' };
    const XQ_DETAIL = { operation: 'TweetDetail', idKey: 'focalTweetId', slot: 'templateDetail', store: XQ_TEMPLATE_DETAIL_KEY, seen: 'templateDetailSeen' };
    const XQ_QUERIES = [XQ_REST, XQ_DETAIL];

    // Page requests and localStorage are both untrusted. Never decide where to
    // send session headers from a substring of a URL, its query or its hash.
    function xqGraphql(value) {
        if (typeof value !== 'string') return null;
        try {
            const url = new URL(value, location.href);
            if (url.protocol !== 'https:' || url.username || url.password || url.port ||
                    !/^(?:api\.)?(?:x|twitter)\.com$/.test(url.hostname)) return null;
            const path = /^\/(?:i\/api\/)?graphql\/[A-Za-z0-9_-]+\/([A-Za-z0-9_]+)$/.exec(url.pathname);
            return path ? { url, operation: path[1] } : null;
        } catch (e) { return null; }
    }

    function xqTemplate(request, query) {
        if (!request || request.operation !== query.operation) return null;
        try {
            const src = request.url;
            const clean = new URL(src.pathname, src.origin);
            // Drop the original post ID, fragments and unrelated query parameters.
            for (const key of ['variables', 'features', 'fieldToggles']) {
                const values = src.searchParams.getAll(key);
                if (!values.length && key !== 'variables') continue;
                if (values.length !== 1) return null;
                const obj = originalParse(values[0]);
                if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
                if (key === 'variables') delete obj[query.idKey];
                clean.searchParams.set(key, stringify(obj));
            }
            return clean;
        } catch (e) { return null; }
    }

    // Observe the page's own requests. Installed at document-start, before X's
    // code runs, so the very first TweetResultByRestId call is captured. The
    // current X build issues GraphQL over XMLHttpRequest, not fetch; both are
    // hooked so the template is learned either way.
    (function observeXTransport() {
        if (!experimentalQuotes) return;
        const note = (request, headers, generation = null) => {
            try {
                if (!request || (generation !== null && generation !== XQ.generation)) return;
                const auth = xqHeadersOf({ headers });
                const account = XQ.account;
                xqSyncAccount(auth);
                // Ignore an XHR opened before the account changed. A fetch
                // arrives here directly, without the XHR open/send gap.
                if (generation !== null && account !== XQ.account) return;
                const q = XQ_QUERIES.find(q => q.operation === request.operation);
                if (q) {
                    const template = xqTemplate(request, q);
                    if (!template) return;
                    XQ[q.slot] = template;
                    try { localStorage.setItem(q.store, template.href); } catch (e2) {}
                    stats.experimental[q.seen] = true;
                    scheduleQuoteScan();
                }
                if (auth && (q || !XQ.auth)) XQ.auth = auth;
            } catch (e) {}
        };

        if (typeof window.fetch === 'function') {
            // Bind to window: a native fetch invoked with any other `this`
            // throws "Illegal invocation" before a request is even made.
            const nativeFetch = window.fetch.bind(window);
            XQ.nativeFetch = nativeFetch;
            const wrapped = function(input, init) {
                try {
                    const method = (init && init.method) || (input && input.method) || 'GET';
                    if (String(method).toUpperCase() === 'GET') {
                        note(xqGraphql(typeof input === 'string' ? input : (input && input.url)), init && init.headers);
                    }
                } catch (e) { /* Observation must not break the page's request. */ }
                return nativeFetch.apply(this, arguments);
            };
            spoofAs(nativeFetch, wrapped, 'fetch');
            window.fetch = wrapped;
        }

        const XP = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
        if (XP && typeof XP.open === 'function' && typeof XP.send === 'function' && typeof XP.setRequestHeader === 'function') {
            const meta = new WeakMap(); // Only retain headers for eligible GraphQL GETs.
            const open = XP.open, setHeader = XP.setRequestHeader, send = XP.send;
            const noxOpen = function(method, url) {
                const result = open.apply(this, arguments);
                meta.delete(this);
                try {
                    const request = String(method).toUpperCase() === 'GET' && xqGraphql(String(url));
                    if (request) {
                        xqSyncAccount();
                        meta.set(this, { request, headers: Object.create(null), generation: XQ.generation });
                    }
                } catch (e) {}
                return result;
            };
            const noxSetHeader = function(name, value) {
                const result = setHeader.apply(this, arguments);
                const m = meta.get(this);
                if (m && typeof name === 'string' && XQ_HEADER_NAMES.includes(name.toLowerCase())) {
                    m.headers[name.toLowerCase()] = value;
                }
                return result;
            };
            const noxSend = function() {
                const m = meta.get(this);
                if (m) {
                    meta.delete(this);
                    note(m.request, m.headers, m.generation);
                }
                return send.apply(this, arguments);
            };
            spoofAs(open, noxOpen, 'open');
            spoofAs(setHeader, noxSetHeader, 'setRequestHeader');
            spoofAs(send, noxSend, 'send');
            XP.open = noxOpen; XP.setRequestHeader = noxSetHeader; XP.send = noxSend;
        }
    })();

    function xqAtLimit() {
        return stats.experimental.stopped || stats.experimental.requests >= XQ.MAX_PER_PAGE;
    }

    // Both queries share one request budget. Recheck after each wait because
    // another in-flight quote may have used the next slot or received a 429.
    // Undefined means no request was allowed. Null is an empty result.
    async function xqRequest(query, quotedId, generation) {
        while (generation === XQ.generation && !xqAtLimit()) {
            const wait = XQ.lastLaunch + XQ.SPACING_MS - Date.now();
            if (wait <= 0) break;
            await new Promise(resolve => setTimeout(resolve, wait));
            xqSyncAccount();
        }
        if (generation !== XQ.generation) return undefined;
        if (xqAtLimit()) return undefined;
        const template = XQ[query.slot];
        if (!template || !XQ.auth) return null;
        const url = new URL(template.href);
        const vars = originalParse(url.searchParams.get('variables'));
        vars[query.idKey] = quotedId;
        url.searchParams.set('variables', stringify(vars));

        const controller = new AbortController();
        XQ.controllers.add(controller);
        const timer = setTimeout(() => controller.abort(), XQ.GIVE_UP_MS);
        try {
            XQ.lastLaunch = Date.now();
            stats.experimental.requests++;
            if (stats.experimental.requests === XQ.MAX_PER_PAGE) updateQuoteHealth('limit');
            const response = await XQ.nativeFetch(url.href, {
                method: 'GET', headers: Object.assign({ accept: '*/*' }, XQ.auth),
                credentials: 'include', redirect: 'error', signal: controller.signal
            });
            if (generation !== XQ.generation) return undefined;
            if (!response.ok) {
                if (xqSyncAccount()) return undefined;
                const status = response.status;
                if (status === 429) {
                    stats.experimental.stopped = true;
                } else if (status >= 400 && status < 500 && XQ[query.slot] === template) {
                    // Keep the other query, and never delete a newer observation.
                    XQ[query.slot] = null;
                    try {
                        if (localStorage.getItem(query.store) === template.href) localStorage.removeItem(query.store);
                    } catch (e) {}
                }
                const error = new Error('HTTP ' + status);
                error.status = status;
                throw error;
            }
            const text = await response.text();
            // A fetch or body reader may complete despite abort(). Check
            // before JSON.parse, which itself can register pending quotes.
            if (generation !== XQ.generation || xqSyncAccount()) return undefined;
            return JSON.parse(text);
        } finally {
            XQ.controllers.delete(controller);
            clearTimeout(timer);
        }
    }

    // Fallback for a post that comes back empty from TweetResultByRestId.
    // TweetDetail returns a whole conversation; find the one tweet we asked
    // for anywhere in it and normalise it like any other result.
    function xqFromDetail(payload, quotedId) {
        let found = null;
        (function walk(o, d) {
            if (found || !o || typeof o !== 'object' || d > 80) return;
            if (o.rest_id === quotedId && ((o.legacy && typeof o.legacy === 'object') || (o.tweet && o.tweet.legacy))) { found = o; return; }
            for (const k in o) walk(o[k], d + 1);
        })(payload, 0);
        return found ? xqNormalize({ data: { tweetResult: { result: found } } }) : null;
    }

    // Accept a TweetWithVisibilityResults wrapper or a bare Tweet. Patch first
    // (so the wrapper's interstitial is seen), then unwrap to the Tweet.
    function xqNormalize(payload) {
        let r = payload && payload.data && payload.data.tweetResult && payload.data.tweetResult.result;
        if (!r || typeof r !== 'object') return null;
        try { patch(r); } catch (e) {}
        if (r.__typename === 'TweetWithVisibilityResults') r = r.tweet;
        // The inner tweet carries no __typename in this response (GraphQL only
        // emits it where the query asks, and X asks on the wrapper only), so
        // `legacy` is the marker. Tombstones never have it.
        return (r && typeof r === 'object' && r.legacy && typeof r.legacy === 'object') ? r : null;
    }

    async function xqLaunch(quotedId) {
        const generation = XQ.generation;
        XQ.inflight++;
        XQ.inflightIds.add(quotedId);
        const statsXq = stats.experimental;
        try {
            const result = await xqRequest(XQ_REST, quotedId, generation);
            if (result === undefined || generation !== XQ.generation) return;
            let tw = xqNormalize(result);
            if (!tw) {
                statsXq.detailFallbacks++;
                const detail = await xqRequest(XQ_DETAIL, quotedId, generation);
                if (detail === undefined || generation !== XQ.generation) return;
                tw = xqFromDetail(detail, quotedId);
                if (!tw) statsXq.gone++;
            }
            if (generation !== XQ.generation) return;
            XQ.cache.set(quotedId, tw);
            if (tw) { statsXq.fetched++; xqCachePut(quotedId, tw); }
            updateQuoteHealth('success');
        } catch (e) {
            if (generation !== XQ.generation || xqSyncAccount()) return;
            // Parser and network error messages can include private response
            // text or URLs. Only expose a status or a fixed diagnostic label.
            const status = e && Number.isInteger(e.status) ? e.status : 0;
            const detail = status ? 'HTTP ' + status
                : e && e.name === 'AbortError' ? 'Request timed out'
                : e && e.name === 'SyntaxError' ? 'Invalid JSON response' : 'Quote request failed';
            statsXq.lastError = { status, detail };
            statsXq.failed++;
            updateQuoteHealth('failed');
            XQ.cache.set(quotedId, null);
        } finally {
            if (generation === XQ.generation) {
                XQ.inflight--;
                XQ.inflightIds.delete(quotedId);
                scheduleQuoteScan(150);
            }
        }
    }

    // Only the active account's cards may survive a reload. Site storage is
    // shared between sign-ins, so an unowned cache cannot safely be migrated.
    const XQ_CACHE_PREFIX = 'nox-xq-cache-v4:', XQ_CACHE_TTL = 24 * 60 * 60 * 1000, XQ_CACHE_MAX = 150;
    let xqCacheKey = null, xqCacheStore = Object.create(null);

    function xqAccountId() {
        // The numeric public account ID is only a partition hint. Never use
        // an authentication token as a storage key or log the cookie string.
        try {
            const cookies = document.cookie;
            const pattern = /(?:^|;\s*)twid=([^;]*)/g;
            const entry = pattern.exec(cookies);
            if (!entry || pattern.exec(cookies)) return null;
            const value = decodeURIComponent(entry[1]).replace(/^"(.*)"$/, '$1');
            const match = /^u=([1-9]\d{0,19})$/.exec(value);
            return match ? match[1] : null;
        } catch (e) { return null; }
    }

    function xqPruneCaches() {
        try {
            const keys = [];
            for (let i = 0; i < localStorage.length; i++) {
                const key = localStorage.key(i);
                if (key !== xqCacheKey && /^nox-xq-cache-(?:v[123]|v4:\d+)$/.test(key)) keys.push(key);
            }
            for (const key of keys) localStorage.removeItem(key);
        } catch (e) { /* storage blocked */ }
    }

    function xqSyncAccount(auth = null) {
        const account = xqAccountId();
        // If the public marker is unavailable, keep data in memory only.
        // A change in already-observed session headers still invalidates it.
        const changedSession = !account && auth && XQ.auth &&
            (XQ.auth.authorization !== auth.authorization || XQ.auth['x-csrf-token'] !== auth['x-csrf-token']);
        if (XQ.account === account && !changedSession) return false;
        const initial = XQ.account === undefined;
        XQ.account = account;
        if (!initial) {
            XQ.generation++;
            XQ.auth = null;
            for (const controller of XQ.controllers) controller.abort();
            XQ.controllers.clear();
            XQ.inflight = 0;
            XQ.inflightIds.clear();
            XQ.cache.clear();
            omittedQuotes.clear();
            clearTimeout(XQ.timer);
            XQ.timer = 0;

            // A menu can live on document.body and a playing video can outlive
            // its card in picture-in-picture. Retire both with the old account.
            for (const close of XQ.openMenus) close();
            for (const card of document.querySelectorAll('.nox-quoted[data-nox-quoted]')) {
                const original = XQ.originalCards.get(card);
                if (!original) continue;
                for (const video of card.querySelectorAll('video')) {
                    try {
                        if (document.pictureInPictureElement === video) document.exitPictureInPicture().catch(() => {});
                        if (!video.paused) video.pause();
                    } catch (e) {}
                    video.removeAttribute('src');
                    video.removeAttribute('poster');
                }
                card.replaceWith(original);
            }
            for (const el of document.querySelectorAll('[data-nox-pending]')) {
                el.removeAttribute('data-nox-pending');
                el.textContent = 'This post is unavailable.';
            }
            stats.experimental.lastError = null;
            // Preserve the page-wide request count, spacing and 429 stop.
            updateQuoteHealth('reset');
        }
        xqCacheKey = account ? XQ_CACHE_PREFIX + account : null;
        xqCacheStore = Object.create(null);
        xqPruneCaches();
        xqCacheLoad();
        return !initial;
    }

    function xqSlim(tw) {
        const u = tw.core && tw.core.user_results && tw.core.user_results.result;
        const L = tw.legacy || {};
        return {
            rest_id: tw.rest_id,
            core: { user_results: { result: {
                core: u && u.core && { name: u.core.name, screen_name: u.core.screen_name },
                is_blue_verified: !!(u && u.is_blue_verified),
                verification: u && u.verification && { verified: !!u.verification.verified, verified_type: u.verification.verified_type },
                avatar: u && u.avatar && { image_url: u.avatar.image_url } } } },
            legacy: {
                full_text: L.full_text || '',
                created_at: L.created_at,
                // Entity ranges are what turns #hashtags, @mentions, $cashtags and
                // URLs into links; media ranges are what hides the bare t.co.
                entities: L.entities && {
                    hashtags: L.entities.hashtags,
                    symbols: L.entities.symbols,
                    user_mentions: (L.entities.user_mentions || []).map(u => ({ screen_name: u.screen_name, indices: u.indices })),
                    urls: (L.entities.urls || []).map(u => ({ url: u.url, expanded_url: u.expanded_url, display_url: u.display_url, indices: u.indices })),
                    media: (L.entities.media || []).map(m => ({ url: m.url, indices: m.indices }))
                },
                extended_entities: L.extended_entities && { media: L.extended_entities.media }
            }
        };
    }

    function xqCacheLoad() {
        if (!xqCacheKey) return;
        try {
            const raw = localStorage.getItem(xqCacheKey);
            if (raw === null) return;
            // This is local data, not a page response. Keep it out of the
            // global JSON hook and validate entries independently.
            let obj;
            try { obj = originalParse(raw); } catch (e) { /* invalid cache */ }
            if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
                localStorage.removeItem(xqCacheKey);
                return;
            }
            const now = Date.now(), allIds = Object.keys(obj);
            const ids = allIds.filter(id => {
                const entry = obj[id];
                return xqValidId(id) && entry && Number.isFinite(entry.t)
                    && entry.t <= now && now - entry.t <= XQ_CACHE_TTL
                    && entry.v && entry.v.legacy && typeof entry.v.legacy === 'object' && !Array.isArray(entry.v.legacy)
                    && (!entry.v.rest_id || entry.v.rest_id === id);
            });
            ids.sort((a, b) => obj[b].t - obj[a].t);
            for (const id of ids.slice(0, XQ_CACHE_MAX)) {
                xqCacheStore[id] = obj[id];
                XQ.cache.set(id, obj[id].v);
            }
            if (ids.length !== allIds.length || ids.length > XQ_CACHE_MAX) xqCacheSave();
        } catch (e) { /* storage blocked */ }
    }

    function xqCacheSave() {
        if (!xqCacheKey) return;
        try {
            if (Object.keys(xqCacheStore).length) localStorage.setItem(xqCacheKey, stringify(xqCacheStore));
            else localStorage.removeItem(xqCacheKey);
        } catch (e) { /* quota or blocked storage: the in-memory cache still works */ }
    }

    function xqCachePut(id, tw) {
        if (!xqCacheKey) return;
        try {
            xqCacheStore[id] = { t: Date.now(), v: xqSlim(tw) };
            const ids = Object.keys(xqCacheStore);
            if (ids.length > XQ_CACHE_MAX) {
                ids.sort((a, b) => xqCacheStore[a].t - xqCacheStore[b].t);
                for (const k of ids.slice(0, ids.length - XQ_CACHE_MAX)) delete xqCacheStore[k];
            }
            xqCacheSave();
        } catch (e) { /* skip malformed entries */ }
    }

    // Validate each saved template independently, including older, unsanitized
    // entries. A broken entry must not prevent loading the other one or the cache.
    (function restoreXqTemplate() {
        if (!experimentalQuotes) {
            xqPruneCaches();
            return;
        }
        for (const q of XQ_QUERIES) {
            try {
                const saved = localStorage.getItem(q.store);
                if (saved === null) continue;
                const template = xqTemplate(xqGraphql(saved), q);
                XQ[q.slot] = template;
                if (!template) localStorage.removeItem(q.store);
                else if (template.href !== saved) localStorage.setItem(q.store, template.href);
            } catch (e) {}
        }
        xqSyncAccount();
        const refresh = () => xqSyncAccount();
        window.addEventListener('focus', refresh);
        window.addEventListener('pageshow', refresh);
        document.addEventListener('visibilitychange', refresh);
        try {
            window.cookieStore?.addEventListener('change', e => {
                if (e.changed.some(c => c.name === 'twid') || e.deleted.some(c => c.name === 'twid')) refresh();
            });
        } catch (e) { /* cookie change events are optional */ }
    })();

    // Innermost element whose text is the "unavailable" notice.
    function xqFindUnavailable(root) {
        const matches = Array.from(root.querySelectorAll('div, span'))
            .filter(el => XQ.UNAVAILABLE_RE.test((el.textContent || '').trim()));
        return matches.find(el => !matches.some(o => o !== el && el.contains(o))) || null;
    }

    // The element a resolved card replaces: our own "Loading…" marker if we
    // already touched this article, otherwise X's "unavailable" notice.
    function xqFindTarget(article, quotedId) {
        return article.querySelector('[data-nox-pending="' + quotedId + '"]') || xqFindUnavailable(article);
    }

    // X renders "This post is unavailable." the instant the timeline paints,
    // but for a quote we are about to resolve that text is simply wrong. Swap
    // it for a neutral loading label right away; the resolved card (or, on
    // failure, X's original text) takes over when the request settles.
    function xqMarkLoading(article, info) {
        const el = xqFindUnavailable(article);
        if (!el) return;
        el.textContent = XQ.LOADING_TEXT;
        el.setAttribute('data-nox-pending', info.quotedId);
    }

    function xqRestoreNotice(article, info) {
        const el = article.querySelector('[data-nox-pending="' + info.quotedId + '"]');
        if (!el) return;
        el.removeAttribute('data-nox-pending');
        el.textContent = 'This post is unavailable.';
    }

    function xqTheme() {
        try {
            const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(getComputedStyle(document.body).backgroundColor);
            if (!m) return 'dark';
            return (0.299 * +m[1] + 0.587 * +m[2] + 0.114 * +m[3]) / 255 < 0.5 ? 'dark' : 'light';
        } catch (e) { return 'dark'; }
    }

    // X's short date: "14h" for today's posts, "Nov 30" before that.
    const XQ_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    function xqWhen(created) {
        if (!created) return '';
        const t = new Date(created);
        if (isNaN(t)) return '';
        const h = Math.floor((Date.now() - t.getTime()) / 36e5);
        if (h < 0) return '';
        if (h < 1) return 'now';
        if (h < 24) return h + 'h';
        return XQ_MONTHS[t.getMonth()] + ' ' + t.getDate();
    }

    // A cached card is no more trusted than a fresh one. Build internal links
    // from path-safe names and IDs and only load avatars from X's image hosts.
    function xqHandle(value) {
        return typeof value === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(value) ? value : '';
    }

    function xqAvatar(user) {
        const url = user && user.avatar && user.avatar.image_url;
        return typeof url === 'string' && /^https:\/\/(?:pbs|abs)\.twimg\.com\//.test(url) ? url : '';
    }

    // Name / @handle link to the author's profile; the class is applied by the caller.
    function xqProfileLink(text, href, cls) {
        const a = document.createElement('a');
        if (cls) a.className = cls;
        a.href = href;
        a.textContent = text;
        return a;
    }

    // ---- Tweet text with X's entity links -------------------------------------
    // X's own rendering: #hashtags, @mentions and $cashtags link inside X, URLs
    // link out, and the media t.co is hidden. `entities` give each one's range
    // in code points, so the text is indexed by code point, not UTF-16 unit —
    // an emoji before a hashtag must not shift it.
    function xqLink(text, href, external) {
        if (external) {
            try {
                const url = new URL(href);
                if (!/^https?:$/.test(url.protocol) || url.username || url.password) return document.createTextNode(text);
                href = url.href;
            } catch (e) { return document.createTextNode(text); }
        }
        const a = document.createElement('a');
        a.className = 'nqx-link';
        a.href = href;
        a.textContent = text;
        if (external) { a.target = '_blank'; a.rel = 'noopener nofollow'; a.referrerPolicy = 'no-referrer'; }
        // The text block opens the post on click; a link inside it must not also do that.
        a.addEventListener('click', e => e.stopPropagation());
        return a;
    }

    function xqBuildText(tweet) {
        const L = tweet.legacy || {}, en = L.entities || {};
        let text = L.full_text || '';
        // Media without a range cannot be cut by index; drop its link textually.
        for (const m of (en.media || [])) if (m && m.url && !Array.isArray(m.indices)) text = text.split(m.url).join('');
        const cps = Array.from(text);
        const spans = [];
        // Attach the range itself.
        const addR = (list, make) => { for (const e of (list || [])) if (e && Array.isArray(e.indices) && e.indices.length === 2) spans.push({ s: e.indices[0], t: e.indices[1], make: () => make(e) }); };
        addR(en.hashtags, e => xqLink('#' + e.text, '/hashtag/' + encodeURIComponent(e.text)));
        addR(en.symbols, e => xqLink('$' + e.text, '/search?q=%24' + encodeURIComponent(e.text)));
        addR(en.user_mentions, e => xqHandle(e.screen_name)
            ? xqLink('@' + e.screen_name, '/' + e.screen_name) : document.createTextNode('@' + e.screen_name));
        addR(en.urls, e => xqLink(e.display_url || e.expanded_url || e.url, e.expanded_url || e.url, true));
        for (const m of (en.media || [])) if (m && Array.isArray(m.indices) && m.indices.length === 2) spans.push({ s: m.indices[0], t: m.indices[1], make: null });
        spans.sort((a, b) => a.s - b.s);

        const out = document.createDocumentFragment();
        let i = 0;
        for (const sp of spans) {
            const s = Math.max(i, sp.s), t = Math.max(s, sp.t);
            if (s > i) out.appendChild(document.createTextNode(cps.slice(i, s).join('')));
            if (sp.make) out.appendChild(sp.make(cps.slice(s, t).join('')));
            i = t;
        }
        if (i < cps.length) out.appendChild(document.createTextNode(cps.slice(i).join('')));
        return out;
    }

    // ---- X-style GIF player -----------------------------------------------------
    // X plays a GIF as a looping muted video with one small persistent overlay
    // at the bottom-left: play/pause, "GIF", then the original poster's avatar,
    // name and verified badge when they have one. No seek bar, no hover chrome.
    function xqBuildGif(media, mp4, tweet) {
        const wrap = document.createElement('div');
        wrap.className = 'nqx-player nqx-gif';
        const v = document.createElement('video');
        v.className = 'nqx-video';
        v.src = mp4.url; v.poster = media.media_url_https;
        v.playsInline = true; v.muted = true; v.loop = true; v.autoplay = true; v.preload = 'auto';
        const ar = xqAspect(media); if (ar) v.style.aspectRatio = ar[0] + ' / ' + ar[1];
        wrap.appendChild(v);
        const safePlay = () => { const p = v.play(); if (p && p.catch) p.catch(() => {}); };
        const toggle = () => { if (v.paused) safePlay(); else v.pause(); };

        const bar = document.createElement('div'); bar.className = 'nqx-gifbar';
        const b = document.createElement('button'); b.type = 'button'; b.className = 'nqx-gif-btn';
        // Driven by the events, not by video.paused, so it is right the instant either fires.
        const show = playing => { b.replaceChildren(xqIcon(playing ? 'pause' : 'play', 16)); b.setAttribute('aria-label', playing ? 'Pause' : 'Play'); };
        show(!v.paused);
        v.addEventListener('play', () => show(true));
        v.addEventListener('pause', () => show(false));
        v.addEventListener('ended', () => show(false));
        // The button pauses/plays only; it must not also open the tweet.
        b.addEventListener('click', e => { e.stopPropagation(); toggle(); });
        const label = document.createElement('span'); label.className = 'nqx-gif-label'; label.textContent = 'GIF';
        bar.append(b, label);

        // Who made it: the source author when the GIF was reposted, else the post's author.
        const src = media.source_user_results && media.source_user_results.result;
        const u = src || (tweet.core && tweet.core.user_results && tweet.core.user_results.result);
        const uc = u && u.core, av = xqAvatar(u);
        const verified = !!(u && (u.is_blue_verified || (u.verification && u.verification.verified)));
        if (uc && xqHandle(uc.screen_name)) {
            const link = document.createElement('a'); link.className = 'nqx-gif-who';
            link.href = (src && xqValidId(media.source_status_id_str)) ? '/' + uc.screen_name + '/status/' + media.source_status_id_str : '/' + uc.screen_name;
            if (av) { const im = document.createElement('img'); im.alt = ''; im.src = av; link.appendChild(im); }
            if (uc.name) { const n = document.createElement('span'); n.textContent = uc.name; link.appendChild(n); }
            if (verified) link.appendChild(xqIcon('check', 14));
            bar.appendChild(link);   // left to bubble, so X's router opens it in place
        }
        wrap.appendChild(bar);
        // Tapping the picture itself pauses/resumes, as on X.
        v.addEventListener('click', e => { e.stopPropagation(); toggle(); });
        return wrap;
    }

    // ---- X-style player ------------------------------------------------------
    // X draws its own control bar over a bare <video>; Chrome's native bar looks
    // nothing like it, so this reproduces X's: seek track on top, then play,
    // time, mute (+volume on hover), settings, picture-in-picture, fullscreen.
    const XQ_ICON = {
        play: '<path fill="currentColor" d="M8 5v14l11-7z"/>',
        pause: '<path fill="currentColor" d="M6 5h4v14H6zm8 0h4v14h-4z"/>',
        sound: '<path fill="currentColor" d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.5 4.5 0 0 0 2.5-4z"/>',
        muted: '<path fill="currentColor" d="M3 9v6h4l5 5V4L7 9H3z"/><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M15 9l6 6m0-6l-6 6"/>',
        gear: '<path fill="currentColor" d="M19.14 12.94a7.07 7.07 0 0 0 0-1.88l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.61-.22l-2.39.96a7.3 7.3 0 0 0-1.63-.94l-.36-2.54a.5.5 0 0 0-.5-.42h-3.84a.5.5 0 0 0-.5.42l-.36 2.54c-.59.24-1.13.56-1.63.94l-2.39-.96a.5.5 0 0 0-.61.22L2.63 8.84a.5.5 0 0 0 .12.64l2.03 1.58a7.07 7.07 0 0 0 0 1.88l-2.03 1.58a.5.5 0 0 0-.12.64l1.92 3.32c.13.23.4.32.61.22l2.39-.96c.5.38 1.04.7 1.63.94l.36 2.54c.04.24.25.42.5.42h3.84c.25 0 .46-.18.5-.42l.36-2.54a7.3 7.3 0 0 0 1.63-.94l2.39.96c.21.1.48.01.61-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.03-1.58zM12 15.5A3.5 3.5 0 1 1 12 8.5a3.5 3.5 0 0 1 0 7z"/>',
        pip: '<path fill="none" stroke="currentColor" stroke-width="2" d="M2.5 4.5h19v15h-19z"/><path fill="currentColor" d="M4 12.5h7.5V17H4z"/>',
        full: '<path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" d="M4 9.5V4h5.5M20 9.5V4h-5.5M4 14.5V20h5.5M20 14.5V20h-5.5"/>',
        download: '<path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" d="M12 3.5v11.5m0 0l-4.5-4.5M12 15l4.5-4.5M4.5 19.5h15"/>',
        back: '<path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" d="M14.5 5.5L8 12l6.5 6.5"/>',
        speed: '<circle cx="12" cy="13" r="8" fill="none" stroke="currentColor" stroke-width="2"/><path fill="currentColor" d="M12 13l3.5-5.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path fill="currentColor" d="M17.5 4.5l3 2-2 3z"/>',
        quality: '<path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" d="M5 19.5v-5M10 19.5v-9M15 19.5V7.5M20 19.5v-14"/>',
        check: '<circle cx="12" cy="12" r="10" fill="#1d9bf0"/><path fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M7.5 12.5l3 3 6-6.5"/>',
        radio: ''
    };
    function xqIcon(name, size) {
        const s = size || 22;
        return new DOMParser().parseFromString(
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="' + s + '" height="' + s + '" aria-hidden="true">' + (XQ_ICON[name] || '') + '</svg>',
            'image/svg+xml').documentElement;
    }
    // m:ss, with minutes simply carrying past 59 (a 90-minute video is 90:00).
    function xqClock(sec) {
        if (!isFinite(sec) || sec < 0) sec = 0;
        sec = Math.floor(sec);
        return Math.floor(sec / 60) + ':' + (sec % 60 < 10 ? '0' : '') + (sec % 60);
    }
    function xqAspect(media) {
        const vi = media.video_info, oi = media.original_info;
        return (vi && Array.isArray(vi.aspect_ratio) && vi.aspect_ratio.length === 2 && +vi.aspect_ratio[0] > 0 && +vi.aspect_ratio[1] > 0) ? vi.aspect_ratio
            : (oi && +oi.width > 0 && +oi.height > 0 ? [oi.width, oi.height] : null);
    }
    // Every video ships its own variants. Group the mp4s by resolution (best
    // bitrate per resolution), highest first. "Auto" means the highest.
    function xqQualities(media) {
        const byLabel = new Map();
        const variants = media.video_info && Array.isArray(media.video_info.variants) ? media.video_info.variants : [];
        for (const vr of variants) {
            if (!vr || vr.content_type !== 'video/mp4' || !/^https:\/\/video\.twimg\.com\//.test(vr.url || '')) continue;
            const m = /\/vid\/[^/]+\/(\d+)x(\d+)\//.exec(vr.url);
            const label = m ? m[2] + 'p' : Math.round((vr.bitrate || 0) / 1000) + 'k';
            if (!byLabel.has(label) || (vr.bitrate || 0) > (byLabel.get(label).bitrate || 0)) byLabel.set(label, vr);
        }
        return Array.from(byLabel.entries())
            .map(([label, vr]) => ({ label, url: vr.url }))
            .sort((a, b) => (parseInt(b.label, 10) || 0) - (parseInt(a.label, 10) || 0));
    }

    function xqBuildPlayer(media, mp4, tweet) {
        const wrap = document.createElement('div');
        wrap.className = 'nqx-player nqx-idle';   // starts unhovered: the original-poster chip is up before any click
        const v = document.createElement('video');
        v.className = 'nqx-video';
        v.src = mp4.url;
        v.poster = media.media_url_https;
        v.playsInline = true;
        // Nothing loads until the user presses play: with preload=none Chrome's
        // buffering spinner never shows. The box gets its size from the payload.
        v.preload = 'none';
        const ar = xqAspect(media);
        if (ar) v.style.aspectRatio = ar[0] + ' / ' + ar[1];
        wrap.appendChild(v);

        // Centred play button, before the first play.
        const big = document.createElement('button');
        big.type = 'button'; big.className = 'nqx-bigplay'; big.setAttribute('aria-label', 'Play video');
        big.innerHTML = '<svg viewBox="0 0 24 28" width="29" height="34" fill="currentColor" aria-hidden="true"><path d="M0 0l24 14L0 28z"/></svg>';
        wrap.appendChild(big);

        // Picture-in-picture: the inline player becomes a blurred monochrome still.
        const ph = document.createElement('div'); ph.className = 'nqx-pipph';
        const phBg = document.createElement('div'); phBg.className = 'nqx-pipph-bg';
        phBg.style.backgroundImage = 'url("' + media.media_url_https + '")';
        const phTx = document.createElement('span'); phTx.textContent = 'Playing in picture-in-picture';
        ph.append(phBg, phTx);
        wrap.appendChild(ph);

        // Control bar.
        const bar = document.createElement('div'); bar.className = 'nqx-bar';
        const seek = document.createElement('div'); seek.className = 'nqx-seek';
        const fill = document.createElement('div'); fill.className = 'nqx-seek-fill';
        seek.appendChild(fill);
        const row = document.createElement('div'); row.className = 'nqx-bar-row';
        bar.append(seek, row);
        const spring = () => { const s = document.createElement('div'); s.className = 'nqx-spring'; return s; };
        const btn = (icon, label) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'nqx-ctl'; b.setAttribute('aria-label', label); b.appendChild(xqIcon(icon)); return b; };
        const setIcon = (b, icon) => b.replaceChildren(xqIcon(icon));
        const bPlay = btn('play', 'Play');
        const time = document.createElement('span'); time.className = 'nqx-time'; time.textContent = '0:00 / 0:00';
        const volWrap = document.createElement('div'); volWrap.className = 'nqx-volwrap';
        const vol = document.createElement('div'); vol.className = 'nqx-vol';
        const range = document.createElement('input'); range.type = 'range'; range.min = '0'; range.max = '100'; range.value = '100';
        range.className = 'nqx-vol-range'; range.setAttribute('aria-label', 'Volume');
        vol.appendChild(range);
        const bMute = btn('sound', 'Mute');
        volWrap.append(vol, bMute);
        const bGear = btn('gear', 'Settings');
        row.append(bPlay, spring(), time, volWrap, bGear);
        if (document.pictureInPictureEnabled) row.appendChild(btn('pip', 'Picture in picture'));
        if (document.fullscreenEnabled) row.appendChild(btn('full', 'Fullscreen'));
        const bPip = row.querySelector('[aria-label="Picture in picture"]');
        const bFs = row.querySelector('[aria-label="Fullscreen"]');
        const pop = document.createElement('div'); pop.className = 'nqx-pop';
        wrap.appendChild(bar);   // the popover is mounted on open, below

        // Original-poster attribution, as X shows on a reposted/quoted video:
        // the card header is whoever reposted it; this is who made it. Visible
        // only while playing and not hovered — the control bar takes over on hover.
        // Layout per X: the running time, then avatar + name as one link with a
        // rounded-rectangle hover, leading to the original post.
        const src = media.source_user_results && media.source_user_results.result;
        const srcCore = src && src.core, srcAv = xqAvatar(src);
        const attrib = document.createElement('div');
        attrib.className = 'nqx-attrib';
        const attribTime = document.createElement('span'); attribTime.className = 'nqx-attrib-time'; attribTime.textContent = '0:00';
        attrib.appendChild(attribTime);
        // Only when the video has a separate source author. Otherwise X shows just the
        // time — and before play there is no time either, so mark it: no box at all then.
        if (srcCore || srcAv) {
            const attribLink = document.createElement('a');
            attribLink.className = 'nqx-attrib-link';
            attribLink.href = (srcCore && xqHandle(srcCore.screen_name) && xqValidId(media.source_status_id_str)) ? '/' + srcCore.screen_name + '/status/' + media.source_status_id_str : '#';
            if (srcAv) { const ai = document.createElement('img'); ai.alt = ''; ai.src = srcAv; attribLink.appendChild(ai); }
            if (srcCore && srcCore.name) { const an = document.createElement('span'); an.className = 'nqx-attrib-name'; an.textContent = srcCore.name; attribLink.appendChild(an); }
            // X's badge after the name, only while the bar is hidden (the unhovered
            // state); once the bar is up X shows the name alone. Verified comes
            // from the source author when there is one, else the post's author.
            const who = src || (tweet.core && tweet.core.user_results && tweet.core.user_results.result);
            if (who && (who.is_blue_verified || (who.verification && who.verification.verified))) {
                const vb = xqIcon('check', 16); vb.classList.add('nqx-attrib-verified'); attribLink.appendChild(vb);
            }
            attrib.appendChild(attribLink);
        } else {
            wrap.classList.add('nqx-noattrib');
        }
        wrap.appendChild(attrib);

        // Settings popover, with sub-menus that replace its content.
        let quality = null;   // null = Auto (best variant)
        const item = (icon, text, dim, onClick) => {
            const d = document.createElement('div'); d.className = 'nqx-pop-item';
            d.appendChild(xqIcon(icon, 20));
            const t = document.createElement('span'); t.textContent = text; d.appendChild(t);
            if (dim) { const s = document.createElement('span'); s.className = 'nqx-dim'; s.textContent = '\u00b7 ' + dim; d.appendChild(s); }
            if (onClick) d.addEventListener('click', onClick);
            return d;
        };
        const head = title => {
            const h = document.createElement('div'); h.className = 'nqx-pop-head';
            const back = btn('back', 'Back'); back.addEventListener('click', () => menuMain());
            h.append(back, document.createTextNode(title));
            return h;
        };
        const option = (text, checked, onClick) => {
            const d = document.createElement('div'); d.className = 'nqx-pop-item nqx-pop-opt';
            const t = document.createElement('span'); t.textContent = text; d.appendChild(t);
            d.appendChild(spring());
            d.appendChild(checked ? xqIcon('check', 20) : xqIcon('radio', 20));
            d.addEventListener('click', onClick);
            return d;
        };
        const menuMain = () => {
            pop.replaceChildren();
            const q = xqQualities(media);
            pop.appendChild(item('speed', 'Playback speed', v.playbackRate + 'x', menuSpeed));
            if (q.length > 1) pop.appendChild(item('quality', 'Video quality', quality ? quality.label : 'Auto (' + q[0].label + ')', menuQuality));
            if (!(media.allow_download_status && media.allow_download_status.allow_download === false)) pop.appendChild(item('download', 'Download video', '', download));
        };
        const menuSpeed = () => {
            pop.replaceChildren(head('Playback speed'));
            const list = document.createElement('div'); list.className = 'nqx-pop-list';
            for (const r of [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]) list.appendChild(option(r + 'x', v.playbackRate === r, () => { v.playbackRate = r; menuMain(); }));
            pop.appendChild(list);
        };
        const menuQuality = () => {
            pop.replaceChildren(head('Video quality'));
            const list = document.createElement('div'); list.className = 'nqx-pop-list';
            const q = xqQualities(media);
            list.appendChild(option('Auto (' + q[0].label + ')', quality === null, () => { setQuality(null); menuMain(); }));
            for (const o of q) list.appendChild(option(o.label, !!quality && quality.label === o.label, () => { setQuality(o); menuMain(); }));
            pop.appendChild(list);
        };
        const setQuality = o => {
            const at = v.currentTime, wasPlaying = !v.paused;
            quality = o;
            v.addEventListener('loadedmetadata', () => { try { v.currentTime = at; } catch (e) {} }, { once: true });
            v.src = o ? o.url : mp4.url;
            v.load();
            if (wasPlaying) safePlay();
        };
        const download = () => {
            const url = (quality ? quality.url : mp4.url);
            // Cross-origin fetch may be refused; then just open the file.
            fetch(url).then(r => r.blob()).then(b => {
                const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = 'video.mp4';
                document.body.appendChild(a); a.click(); a.remove();
                setTimeout(() => URL.revokeObjectURL(a.href), 10000);
            }).catch(() => window.open(url, '_blank'));
        };

        // Playback state.
        // The real duration is unknown until metadata loads, which we delay until
        // play to keep the spinner away. X states the length in the post data, so
        // show that until then: "0:00 / 0:10" before play, not "0:00 / 0:00".
        const durHint = media.video_info && +media.video_info.duration_millis > 0 ? media.video_info.duration_millis / 1000 : 0;
        const duration = () => (isFinite(v.duration) && v.duration > 0) ? v.duration : durHint;
        const started = () => wrap.classList.contains('nqx-playing');
        const toggle = () => { const p = v.paused ? v.play() : v.pause(); if (p && p.catch) p.catch(() => {}); };
        const start = e => {
            e.stopPropagation();
            if (started()) return;
            e.preventDefault();
            wrap.classList.add('nqx-playing');
            show();                                   // don't wait for the play event; show the bar now
            const p = v.play();
            if (p && p.catch) p.catch(() => {});
        };
        big.addEventListener('click', start);
        v.addEventListener('click', e => { if (!started()) start(e); else toggle(); });
        bPlay.addEventListener('click', toggle);
        const paint = () => {
            const d = duration();
            time.textContent = xqClock(v.currentTime) + ' / ' + xqClock(d);
            attribTime.textContent = xqClock(v.currentTime);
            fill.style.width = (isFinite(d) && d > 0 ? (v.currentTime / d) * 100 : 0) + '%';
        };
        // "playing" is driven by the video's own play event, so it does not
        // matter whether playback started from the big button, the small one
        // in the bar, or anywhere else: the centre button always goes away.
        v.addEventListener('play', () => { wrap.classList.add('nqx-playing'); setIcon(bPlay, 'pause'); paint(); show(); });
        v.addEventListener('pause', () => { setIcon(bPlay, 'play'); show(); });
        v.addEventListener('ended', () => { setIcon(bPlay, 'play'); show(); });
        // A bare play()/pause() on an element that is not playable yet can
        // return undefined rather than a promise; only settle what is one.
        const safePlay = () => { const p = v.play(); if (p && p.catch) p.catch(() => {}); };
        for (const ev of ['timeupdate', 'loadedmetadata', 'durationchange']) v.addEventListener(ev, paint);
        paint();   // show X's stated length straight away, before anything loads

        // Seek: click or drag anywhere on the track.
        const seekTo = e => {
            const r = seek.getBoundingClientRect();
            if (!isFinite(v.duration) || !r.width) return;
            v.currentTime = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * v.duration;
            paint();
        };
        seek.addEventListener('pointerdown', e => {
            e.stopPropagation();
            try { seek.setPointerCapture(e.pointerId); } catch (err) {}
            seekTo(e);
            const mv = ev => seekTo(ev), up = () => { seek.removeEventListener('pointermove', mv); seek.removeEventListener('pointerup', up); };
            seek.addEventListener('pointermove', mv);
            seek.addEventListener('pointerup', up);
        });

        // Volume.
        const paintVol = () => { setIcon(bMute, (v.muted || v.volume === 0) ? 'muted' : 'sound'); range.value = String(v.muted ? 0 : Math.round(v.volume * 100)); };
        bMute.addEventListener('click', () => { v.muted = !v.muted; paintVol(); });
        range.addEventListener('input', () => { v.volume = +range.value / 100; v.muted = range.value === '0'; paintVol(); });
        v.addEventListener('volumechange', paintVol);
        paintVol();

        // Settings.
        // Settings. The menu opens BELOW the gear, as X's does. The card clips
        // its children, so the menu is mounted on the page body and placed from
        // the gear's on-screen position (or inside the player in fullscreen,
        // where only the fullscreen element's own subtree is visible). It stays
        // open until a click outside it or on the gear; it follows the gear on
        // scroll rather than closing.
        const onDocClick = e => { if (!pop.contains(e.target) && !bGear.contains(e.target)) closePop(); };
        const placePop = () => {
            const inFs = document.fullscreenElement === wrap;
            const g = bGear.getBoundingClientRect(), hr = inFs ? wrap.getBoundingClientRect() : { left: 0, top: 0 };
            pop.style.position = inFs ? 'absolute' : 'fixed';
            pop.style.left = '0px'; pop.style.top = '0px'; pop.style.right = 'auto'; pop.style.bottom = 'auto';
            const pr = pop.getBoundingClientRect();
            pop.style.left = Math.max(6, Math.min(g.right - hr.left, (inFs ? hr.width : window.innerWidth) - 6) - pr.width) + 'px';
            pop.style.top = (g.bottom - hr.top + 6) + 'px';
        };
        const onScroll = () => placePop();     // follow the gear instead of closing, so it stays usable
        const closePop = () => {
            XQ.openMenus.delete(closePop);
            pop.classList.remove('nqx-open');
            pop.remove();
            document.removeEventListener('click', onDocClick);
            window.removeEventListener('scroll', onScroll, true);
            // Restart the bar's quiet-period timer, which was held off while open.
            if (!v.paused && wrap.classList.contains('nqx-playing')) { clearTimeout(idle); idle = setTimeout(hide, 2500); }
        };
        const openPop = () => {
            XQ.openMenus.add(closePop);
            (document.fullscreenElement === wrap ? wrap : document.body).appendChild(pop);
            menuMain();
            pop.classList.add('nqx-open');
            placePop();
            setTimeout(() => {
                if (!XQ.openMenus.has(closePop)) return;
                document.addEventListener('click', onDocClick);
                window.addEventListener('scroll', onScroll, true);
            }, 0);
        };
        bGear.addEventListener('click', e => { e.stopPropagation(); if (pop.classList.contains('nqx-open')) closePop(); else openPop(); });
        pop.addEventListener('click', e => e.stopPropagation());

        // Picture-in-picture and fullscreen (only where the browser offers them).
        if (bPip) bPip.addEventListener('click', () => {
            if (document.pictureInPictureElement === v) v.exitPictureInPicture().catch(() => {});
            else v.requestPictureInPicture().catch(() => {});
        });
        v.addEventListener('enterpictureinpicture', () => { ph.classList.add('nqx-on'); v.style.visibility = 'hidden'; });
        v.addEventListener('leavepictureinpicture', () => { ph.classList.remove('nqx-on'); v.style.visibility = ''; });
        if (bFs) bFs.addEventListener('click', () => {
            if (document.fullscreenElement === wrap) document.exitFullscreen().catch(() => {});
            else wrap.requestFullscreen().catch(() => {});
        });
        wrap.addEventListener('fullscreenchange', () => wrap.classList.toggle('nqx-fs', document.fullscreenElement === wrap));

        // Show the bar on hover, keep it while paused, fade it when playing and idle.
        // Idle + playing is when the original-poster attribution stands in for it.
        let idle = 0;
        // Fades the bar after a quiet period. It must not fire while the pointer is
        // resting on the attribution chip (resting is "no movement") or while the
        // settings menu is open — the menu stays until it is dismissed by click.
        const hide = () => {
            // Hold off while the pointer is anywhere on the control bar (so a hand
            // resting on the volume slider is not "idle"), on the chip, or with the menu open.
            if (pop.classList.contains('nqx-open') || (attrib.isConnected && attrib.matches(':hover')) || bar.matches(':hover')) { idle = setTimeout(hide, 1000); return; }
            bar.classList.remove('nqx-show');
            wrap.classList.add('nqx-idle');      // idle = "not hovered": the chip shows, before play as well
        };
        const show = () => { bar.classList.add('nqx-show'); wrap.classList.remove('nqx-idle'); clearTimeout(idle); if (!v.paused) idle = setTimeout(hide, 2500); };
        wrap.addEventListener('mousemove', show);
        wrap.addEventListener('pointerdown', show);
        wrap.addEventListener('mouseleave', hide);
        v.addEventListener('play', show);
        v.addEventListener('pause', () => wrap.classList.remove('nqx-idle'));
        v.addEventListener('ended', () => wrap.classList.remove('nqx-idle'));

        // Nothing inside the player may reach X's "click anywhere opens the tweet"
        // handler — except the attribution link, which X routes itself (SPA).
        // Runs in the capture phase so it fires before any handler below can stop
        // propagation (starting the video does). The gear is excluded so its own
        // toggle — close if open, open if closed — is left intact.
        wrap.addEventListener('click', e => {
            if (pop.classList.contains('nqx-open') && !bGear.contains(e.target) && !pop.contains(e.target)) closePop();
        }, true);
        wrap.addEventListener('click', e => {
            if (!e.target.closest('.nqx-attrib-link')) e.stopPropagation();
        });
        return wrap;
    }

    // Best playable source: X's highest-bitrate mp4 variant. (X itself streams
    // via MediaSource from the HLS manifest; a plain mp4 is what every other
    // client and embed uses, and plays in a native <video> without any player.)
    function xqBestMp4(media) {
        const variants = media && media.video_info && Array.isArray(media.video_info.variants) ? media.video_info.variants : [];
        return variants
            .filter(v => v && v.content_type === 'video/mp4' && /^https:\/\/video\.twimg\.com\//.test(v.url || ''))
            .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0] || null;
    }

    // Built with textContent, never innerHTML for content: tweet text is user
    // content. Layout mirrors X's own quote card: padded header that links to
    // the post, then media spanning the card edge to edge.
    function xqRender(article, textEl, info, tweet) {
        // Climb through single-child wrappers to X's own quote box — the first
        // wrapper that paints (a border or a fill) — and replace THAT. X styles
        // its "unavailable" notice with a filled box (#16181C in Lights-out);
        // stopping short of it leaves that fill showing behind the card. The
        // real quote card X renders has no fill, so a transparent card that
        // inherits the page is the exact match — in every theme, no detection
        // needed. Never climb past a wrapper with siblings, nor past the article.
        let card = textEl;
        for (let i = 0; i < 4; i++) {
            const p = card.parentElement;
            if (!p || p === article || p.childElementCount !== 1) break;
            card = p;
            const s = getComputedStyle(card);
            const painted = (parseFloat(s.borderTopWidth) > 0 && s.borderTopStyle !== 'none') ||
                (!!s.backgroundColor && s.backgroundColor !== 'rgba(0, 0, 0, 0)' && s.backgroundColor !== 'transparent');
            if (painted) break;
        }

        const user = tweet.core && tweet.core.user_results && tweet.core.user_results.result;
        const uc = user && user.core, ul = user && user.legacy;
        const name = (uc && uc.name) || (ul && ul.name) || '';
        const screen = xqHandle(uc && uc.screen_name) || xqHandle(ul && ul.screen_name);
        const avatar = xqAvatar(user);
        // Any X-hosted media. A video's media_url_https is its poster frame.
        const media = (mediaOf(tweet) || [])
            .find(m => m && /^(photo|video|animated_gif)$/.test(m.type) && /^https:\/\/pbs\.twimg\.com\//.test(m.media_url_https || ''));
        const kind = media ? media.type : null;
        const mp4 = kind === 'photo' ? null : xqBestMp4(media);
        // X hides the media link from a post's text; the bare t.co is not content.
        // (The media range is dropped while building the text, below.)
        const path = '/' + (screen || 'i') + '/status/' + info.quotedId;

        const el = document.createElement('div');
        el.className = 'nox-quoted';
        el.setAttribute('data-nox-quoted', info.quotedId);
        el.setAttribute('data-nox-theme', xqTheme());

        // Header, laid out like X's: an invisible link stretched across the whole
        // header opens the POST (avatar and the space around the name), while the
        // name and @handle sit on top of it as their own links to the PROFILE,
        // underlined on hover. Links cannot nest, hence the stretched link.
        const head = document.createElement('div');
        head.className = 'nqx-head';
        const headLink = document.createElement('a');
        headLink.className = 'nqx-head-link';
        headLink.href = path;
        headLink.setAttribute('aria-label', 'Open post');
        head.appendChild(headLink);
        const profile = screen ? '/' + screen : null;
        if (avatar) { const av = document.createElement('a'); av.className = 'nqx-avatar-link'; av.href = profile || path; av.setAttribute('aria-label', name ? name : '@' + screen); const im = document.createElement('img'); im.className = 'nqx-avatar'; im.alt = ''; im.src = avatar; av.appendChild(im); head.appendChild(av); }
        const headBody = document.createElement('div');
        const headLine = document.createElement('div');
        const nm = screen ? xqProfileLink(name, profile) : document.createElement('span');
        nm.className = 'nqx-name'; nm.textContent = name; headLine.appendChild(nm);
        // Verified badge right after the name, where X puts it (X's own badge path).
        if (user && (user.is_blue_verified || (user.verification && user.verification.verified))) {
            const vb = document.createElement('span');
            vb.className = 'nqx-verified';
            vb.setAttribute('role', 'img');
            vb.setAttribute('aria-label', 'Verified account');
            vb.innerHTML = '<svg viewBox="0 0 22 22" width="18" height="18" aria-hidden="true"><path fill="#1d9bf0" d="M20.396 11c-.018-.646-.215-1.275-.57-1.816-.354-.54-.852-.972-1.438-1.246.223-.607.27-1.264.14-1.877-.131-.614-.438-1.17-.895-1.623-.448-.447-1.014-.75-1.62-.877-.614-.13-1.27-.084-1.877.14-.273-.587-.703-1.086-1.245-1.44S11.647 1.62 11 1.604c-.646.017-1.273.213-1.813.568s-.969.854-1.24 1.44c-.608-.223-1.267-.272-1.882-.14-.612.13-1.158.438-1.61.887-.44.45-.74.994-.86 1.61-.13.612-.08 1.26.143 1.866-.588.273-1.088.706-1.442 1.244-.354.54-.554 1.17-.574 1.817.02.647.22 1.277.574 1.817.354.54.854.972 1.443 1.245-.224.607-.27 1.265-.14 1.878.13.613.437 1.17.886 1.617.45.447 1 .75 1.612.878.614.13 1.273.083 1.88-.14.273.586.706 1.084 1.244 1.438.54.354 1.17.554 1.816.573.647-.02 1.277-.22 1.817-.574.54-.354.972-.853 1.245-1.442.606.223 1.265.27 1.877.14.613-.13 1.17-.437 1.617-.886.447-.45.75-1.014.88-1.62.13-.613.08-1.265-.14-1.878.587-.273 1.087-.707 1.442-1.245.353-.54.553-1.17.573-1.816zM9.662 14.85l-3.429-3.428 1.293-1.302 2.072 2.072 4.4-4.794 1.347 1.246z"/></svg>';
            headLine.appendChild(vb);
        }
        headBody.appendChild(headLine);
        // Handle (and date) on their own line under the name, as X lays it out.
        if (screen) {
            const hl = document.createElement('div'); hl.className = 'nqx-handleline';
            hl.appendChild(xqProfileLink('@' + screen, profile, 'nqx-handle'));
            const when = xqWhen(tweet.legacy && tweet.legacy.created_at);
            if (when) { const ts = document.createElement('span'); ts.className = 'nqx-when'; ts.textContent = ' · ' + when; hl.appendChild(ts); }
            headBody.appendChild(hl);
        }
        head.appendChild(headBody);
        el.appendChild(head);

        // The text sits beside the header link, not inside it, so that the
        // #hashtags, @mentions and URLs it contains can be real links. Clicking
        // the text itself still opens the post, as it does on X. A post whose
        // text was only the media link ends up with nothing to show here.
        const frag = xqBuildText(tweet);
        if (frag.childNodes.length) {
            const tx = document.createElement('div');
            tx.className = 'nqx-text';
            tx.appendChild(frag);
            tx.addEventListener('click', e => {
                if (e.target.closest('a')) return;
                e.preventDefault();
                const go = document.createElement('a');
                go.href = path; go.style.display = 'none';
                document.body.appendChild(go); go.click(); go.remove();
            });
            el.appendChild(tx);
        }

        if (kind === 'photo') {
            // Clicking a photo in X's card opens the post, same as the header.
            const photoLink = document.createElement('a');
            photoLink.className = 'nqx-media-link';
            photoLink.href = path;
            const im = document.createElement('img');
            im.className = 'nqx-media'; im.alt = ''; im.loading = 'lazy';
            im.src = media.media_url_https + '?name=small';
            photoLink.appendChild(im);
            el.appendChild(photoLink);
        } else if (mp4) {
            if (kind === 'animated_gif') {
                el.appendChild(xqBuildGif(media, mp4, tweet));
            } else {
                el.appendChild(xqBuildPlayer(media, mp4, tweet));
            }
        } else if (media) {
            // Video with no mp4 variant we can use: show the poster honestly.
            const im = document.createElement('img');
            im.className = 'nqx-media'; im.alt = ''; im.loading = 'lazy';
            im.src = media.media_url_https;
            el.appendChild(im);
        }

        // No footer label: X's card has none. The card is identifiable by its
        // data-nox-quoted attribute.
        XQ.originalCards.set(el, card);
        card.replaceWith(el);
        stats.experimental.rendered++;
    }

    function scheduleQuoteScan(delay) {
        if (XQ.timer) return;
        XQ.timer = setTimeout(() => { XQ.timer = 0; xqScan(); }, delay == null ? 150 : delay);
    }

    // One pass over every tracked quote. Idempotent: a resolved quote is never
    // forgotten, because X rebuilds the timeline DOM on SPA navigation and the
    // card has to be put back each time. Only unfinished work keeps the poll
    // alive; otherwise the MutationObserver wakes it on the next DOM change.
    function xqScan() {
        if (!experimentalQuotes || !document.body || omittedQuotes.size === 0 || xqSyncAccount()) return;
        let wait = 0;
        const now = Date.now();
        for (const [parentId, info] of Array.from(omittedQuotes)) {
            // Every article that carries this tweet's permalink — the same tweet
            // can appear in more than one place, and a quote card elsewhere may
            // also link to it.
            const anchors = document.querySelectorAll('a[href$="/status/' + parentId + '"]');
            if (!anchors.length) continue;                               // not rendered yet
            const articles = new Set();
            for (const a of anchors) { const art = a.closest('article[data-testid="tweet"]'); if (art) articles.add(art); }
            if (!articles.size) continue;
            // A timeline can buffer posts long before their article exists.
            // Only start the waiting window after the first mounted article.
            if (info.since === null) info.since = now;
            const giveUp = now - info.since > XQ.GIVE_UP_MS;
            const cached = XQ.cache.get(info.quotedId);
            if (cached === undefined) {
                // A request that used the last slot can still succeed. Let it
                // settle before restoring the notice for the remaining quotes.
                if (XQ.inflightIds.has(info.quotedId) && !giveUp) { wait = wait || XQ.SPACING_MS; continue; }
                if (xqAtLimit() || giveUp) {
                    if (!xqAtLimit() && !XQ.inflightIds.has(info.quotedId)) {
                        // No usable request became available within the page's
                        // wait window. A missing result is not proof of deletion.
                        stats.experimental.failed++;
                        stats.experimental.lastError = { status: 0, detail: 'Quote lookup did not start in time' };
                        updateQuoteHealth('failed');
                    }
                    for (const art of articles) xqRestoreNotice(art, info);
                    omittedQuotes.delete(parentId);
                    continue;
                }
                if (!XQ.template || !XQ.auth) {
                    wait = wait || 600;
                    continue;
                }
                for (const art of articles) xqMarkLoading(art, info);
                const since = now - XQ.lastLaunch;
                if (XQ.inflight < XQ.MAX_INFLIGHT && since >= XQ.SPACING_MS) { xqLaunch(info.quotedId); wait = XQ.SPACING_MS; }
                else wait = wait || Math.max(50, XQ.SPACING_MS - since);
                continue;
            }
            if (!cached) {                                              // empty result or failed request
                for (const art of articles) xqRestoreNotice(art, info);
                omittedQuotes.delete(parentId);
                continue;
            }
            // Resolved. Render into each article that still shows the notice.
            // The article can be in the DOM before its quote card is painted,
            // so "no target yet" must NOT forget the quote — just try again.
            for (const art of articles) {
                if (art.querySelector('.nox-quoted[data-nox-quoted="' + info.quotedId + '"]')) continue;   // already done
                const target = xqFindTarget(art, info.quotedId);
                if (target) {
                    try { xqRender(art, target, info, cached); }
                    catch (e) {
                        // One malformed card must not interrupt every later article.
                        XQ.cache.set(info.quotedId, null);
                        if (hasOwn.call(xqCacheStore, info.quotedId)) {
                            delete xqCacheStore[info.quotedId];
                            xqCacheSave();
                        }
                        stats.experimental.failed++;
                        stats.experimental.lastError = { status: 0, detail: 'Invalid quote card' };
                        updateQuoteHealth('failed');
                        for (const item of articles) xqRestoreNotice(item, info);
                        omittedQuotes.delete(parentId);
                        break;
                    }
                } else if (!giveUp) wait = wait || 600;                  // card not painted yet
            }
        }
        if (wait) scheduleQuoteScan(wait);
    }

    // Installed lazily on the first withheld quote, so a timeline with none
    // pays nothing. Watches the whole body subtree; the callback is O(1)
    // whenever there is nothing pending.
    function ensureQuoteObserver() {
        if (xqObserver || typeof MutationObserver !== 'function') return;
        const body = document.body;
        if (!body) {
            if (!xqObserverWaiting) { xqObserverWaiting = true; document.addEventListener('DOMContentLoaded', ensureQuoteObserver, { once: true }); }
            return;
        }
        xqObserver = new MutationObserver(() => { if (omittedQuotes.size) scheduleQuoteScan(); });
        xqObserver.observe(body, { childList: true, subtree: true });
    }

    console.log('[Nox] ready — click the dot for diagnostics' + (experimentalQuotes ? ' (experimental quotes: on)' : ''));
})();
