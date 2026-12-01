// ==UserScript==
// @name         AgebypassX
// @namespace    https://github.com/Saganaki22/AgebypassX
// @version      2.5.0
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
    let VERSION = '2.5.0';
    try {
        if (typeof GM_info !== 'undefined' && GM_info && GM_info.script && GM_info.script.version) {
            VERSION = GM_info.script.version;
        }
    } catch (e) {}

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

    // Structural pre-scan depth for Response.json payloads. Deliberately
    // generous: a false negative here silently skips patching, while a
    // false positive only costs one walk.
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
    const MAX_UNKNOWN_LOG = 50;

    // -----------------------------------------------------------------------
    // Status model — separates current health (recoverable) from
    // historical error count (cumulative). markOk() is ONLY called after
    // a gated patch ran and completed without internal patch errors;
    // unrelated hook invocations never restore the indicator.
    //
    // The dot reflects hook/traversal health only. Individual target-flag
    // writes that throw or don't stick are recorded in stats.writeFailed
    // (diagnostics), not as traversal failures.
    // -----------------------------------------------------------------------
    const status = { ok: true, errors: 0 };

    function zeroFlagCounts() {
        const o = {};
        for (let i = 0; i < flagNames.length; i++) o[flagNames[i]] = 0;
        return o;
    }

    const stats = {
        mediaWarningsRemoved: 0,
        contentBlurCleared: { possiblySensitive: 0, displaySetting: 0 },
        gateHits:    { state: 0, assign: 0, parse: 0, json: 0 },
        found:       zeroFlagCounts(),  // per flag: times encountered (pre-seeded so zeros are visible)
        changed:     zeroFlagCounts(),  // per flag: value actually moved AND read back correct
        writeFailed: zeroFlagCounts(),  // per flag: couldn't be processed/written (throw on access,
                                        // write threw, or read-back mismatch)
        birthdate:   { seen: 0, changed: 0, failed: 0 },
        unknown:     [],                // candidate related keys — NOT verified flags
        errors:      []                 // ring buffer of recent {where, message}
    };

    let lastErrLog = 0;

    function markError(e, where) {
        status.ok = false;
        status.errors++;

        stats.errors.push({
            where: where,
            message: (e && e.message) ? e.message : String(e)
        });
        if (stats.errors.length > MAX_ERROR_LOG) stats.errors.shift();

        setIndicatorState('err');

        const now = Date.now();
        if (now - lastErrLog > 1000) {
            lastErrLog = now;
            console.warn('[Nox] ' + where + ' failed', e);
        }
    }

    function markOk() {
        if (!status.ok) {
            status.ok = true;
            setIndicatorState('ok');
        }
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
        #nox-indicator{position:fixed;top:20px;right:20px;width:16px;height:16px;box-sizing:content-box;padding:0;border-radius:50%;background:#00ff66;border:2px solid #fff;box-shadow:0 0 15px #00ff66;z-index:9999999;cursor:pointer}
        #nox-indicator[data-state="err"]{background:#ff3333;box-shadow:0 0 15px #ff3333}
        #nox-indicator[data-hidden="true"],#nox-diagnostics[hidden]{display:none}
        #nox-diagnostics{position:fixed;top:52px;right:20px;z-index:9999999;width:min(320px,calc(100vw - 40px));max-height:calc(100vh - 72px);overflow:auto;box-sizing:border-box;padding:16px;border:1px solid GrayText;border-radius:12px;color-scheme:light dark;background:Canvas;color:CanvasText;box-shadow:0 8px 24px #0004;font:14px/1.4 system-ui,sans-serif}
        #nox-diagnostics h2{font-size:16px;margin:0}
        #nox-diagnostics dl{display:grid;grid-template-columns:1fr auto;gap:6px 12px;margin:12px 0}
        #nox-diagnostics dd{margin:0;text-align:right;font-variant-numeric:tabular-nums}
        #nox-diagnostics button{font:inherit;margin-right:8px;padding:4px 8px;cursor:pointer}
    `;

    const LS_KEY = 'nox-indicator-hidden';
    let indicatorHidden = false;

    try { indicatorHidden = localStorage.getItem(LS_KEY) === '1'; } catch (e) {}

    function setIndicatorState(state) {
        const dotEl = document.getElementById('nox-indicator');
        if (dotEl) {
            dotEl.dataset.state = state;
            dotEl.title = 'Nox: ' + (state === 'ok' ? 'ACTIVE' : 'ERROR') + ' — open diagnostics';
        }
    }

    function applyIndicatorVisibility() {
        const dotEl = document.getElementById('nox-indicator');
        if (dotEl) dotEl.dataset.hidden = indicatorHidden ? 'true' : 'false';
        if (indicatorHidden) closeDiagnostics(false);
    }

    function closeDiagnostics(restoreFocus) {
        const panel = document.getElementById('nox-diagnostics');
        if (panel) panel.hidden = true;
        const dot = document.getElementById('nox-indicator');
        if (dot) {
            dot.setAttribute('aria-expanded', 'false');
            if (restoreFocus) dot.focus();
        }
    }

    function updateDiagnosticsPanel(list) {
        const rows = [
            ['Hook status', status.ok ? 'Active' : 'Error'],
            ['Initial state observed', stats.gateHits.state > 0 ? 'Yes' : 'No'],
            ['Known flags observed', flagNames.filter(name => stats.found[name] > 0).length + ' of ' + flagNames.length],
            ['Verified flag changes', flagNames.reduce((total, name) => total + stats.changed[name], 0)],
            ['Hook and traversal errors', status.errors]
        ];
        const entries = document.createDocumentFragment();
        for (const [label, value] of rows) {
            const term = document.createElement('dt');
            const detail = document.createElement('dd');
            term.textContent = label;
            detail.textContent = String(value);
            entries.append(term, detail);
        }
        list.replaceChildren(entries);
    }

    function createDiagnosticsPanel() {
        const panel = document.createElement('section');
        panel.id = 'nox-diagnostics';
        panel.hidden = true;
        panel.setAttribute('aria-labelledby', 'nox-diagnostics-title');

        const title = document.createElement('h2');
        title.id = 'nox-diagnostics-title';
        title.textContent = 'AgebypassX diagnostics';
        const list = document.createElement('dl');
        list.setAttribute('aria-live', 'polite');
        const refresh = document.createElement('button');
        refresh.type = 'button';
        refresh.textContent = 'Refresh';
        refresh.addEventListener('click', () => updateDiagnosticsPanel(list));
        const close = document.createElement('button');
        close.type = 'button';
        close.textContent = 'Close';
        close.addEventListener('click', () => closeDiagnostics(true));
        panel.addEventListener('keydown', event => {
            if (event.key !== 'Escape' || panel.hidden) return;
            event.stopPropagation();
            closeDiagnostics(true);
        });
        panel.append(title, list, refresh, close);
        return panel;
    }

    function onDotClick() {
        const panel = document.getElementById('nox-diagnostics');
        if (panel?.hidden) {
            panel.hidden = false;
            updateDiagnosticsPanel(panel.querySelector('dl'));
            this.setAttribute('aria-expanded', 'true');
        } else if (panel) {
            closeDiagnostics(false);
        }

        console.group('[Nox] diagnostics v' + VERSION);
        console.log('status:', status.ok ? 'ACTIVE' : 'ERROR', '| total errors:', status.errors);

        console.log('data observed:', {
            initialStateObject: stats.gateHits.state > 0,
            knownFlags: flagNames.some(name => stats.found[name] > 0)
        });

        console.log('gate hits:', stats.gateHits);

        console.log('flags found:', stats.found);
        console.log('flags changed:', stats.changed);
        console.log('flag process/write failures:', stats.writeFailed);
        console.log('birthdate:', stats.birthdate);
        console.log('media warnings removed:', stats.mediaWarningsRemoved);
        console.log('content blur cleared:', stats.contentBlurCleared);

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
            console.info('related keys seen near known structures (NOT verified flags):', stats.unknown);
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
        setIndicatorState(status.ok ? 'ok' : 'err');
        applyIndicatorVisibility();
    }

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

            indicatorHidden = !indicatorHidden;
            try { localStorage.setItem(LS_KEY, indicatorHidden ? '1' : '0'); } catch (err) {}
            applyIndicatorVisibility();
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
    const seenHints = new Set();

    function scanForRelatedKeys(obj) {
        let keys;
        try { keys = Object.keys(obj); } catch (e) { return; }

        for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            if (!hasOwn.call(flags, k) && !seenHints.has(k) && HINT_RE.test(k)) {
                seenHints.add(k);
                if (stats.unknown.length < MAX_UNKNOWN_LOG) {
                    stats.unknown.push(k);
                }
                let sample;
                try { sample = String(obj[k]).slice(0, 100); } catch (e) { sample = '(throws)'; }
                console.info('[Nox] related key seen:', k, '=', sample);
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
        if (owner && hasOwn.call(owner, key) && owner[key] && typeof owner[key] === 'object'
                && Reflect.deleteProperty(owner, key)) stats.mediaWarningsRemoved++;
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

    // X's one-click "View" blur ("The following media includes potentially
    // sensitive content") is drawn when a post is possibly_sensitive AND the
    // account preference display_sensitive_media is off. Both are display
    // flags — the media URL is already in the payload — so flipping either
    // removes the click. Both are flipped, type-preserving, with the same
    // verified-write machinery as the feature flags.
    function clearContentBlur(obj) {
        try {
            if (hasOwn.call(obj, 'display_sensitive_media')) {
                const cur = obj.display_sensitive_media;
                const next = coerceLike(cur, true);
                if (cur !== next && verifiedWrite(obj, 'display_sensitive_media', next)) {
                    stats.contentBlurCleared.displaySetting++;
                }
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
                const cur = legacy.possibly_sensitive;
                const next = coerceLike(cur, false);
                if (cur !== next && verifiedWrite(legacy, 'possibly_sensitive', next)) {
                    stats.contentBlurCleared.possiblySensitive++;
                }
            }
        } catch (e) {}
    }

    function contentChanges() {
        return stats.mediaWarningsRemoved + stats.contentBlurCleared.possiblySensitive
            + stats.contentBlurCleared.displaySetting;
    }

    function patchObject(obj) {
        removeMediaWarnings(obj);
        clearContentBlur(obj);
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

    // Iterative depth-first traversal preserves deep-state coverage without
    // using the JS call stack. Each frame retains only its own key list.
    // True = traversal completed with no internal patch error.
    // Per-flag write failures remain separate diagnostics, not traversal errors.
    function patch(root, mediaOnly = false) {
        const visited = new WeakSet();
        const stack = [{ obj: root, keys: null, index: 0 }];
        let ok = true;
        let remaining = mediaOnly ? 50000 : Infinity;

        while (stack.length) {
            const frame = stack[stack.length - 1];
            try {
                if (frame.keys === null) {
                    if (!isSafeObject(frame.obj, visited)) {
                        stack.pop();
                        continue;
                    }
                    visited.add(frame.obj);
                    if (--remaining < 0) break;
                    if (mediaOnly) {
                        removeMediaWarnings(frame.obj);
                        clearContentBlur(frame.obj);
                    } else patchObject(frame.obj);
                    frame.keys = Object.keys(frame.obj);
                }

                if (frame.index === frame.keys.length) {
                    stack.pop();
                    continue;
                }
                const k = frame.keys[frame.index++];
                if (k === 'window' || k === 'document' || k === 'parent' || k === 'top') continue;

                let child;
                try { child = frame.obj[k]; } catch (e) { continue; }
                if (child && typeof child === 'object') {
                    stack.push({ obj: child, keys: null, index: 0 });
                }
            } catch (e) {
                markError(e, 'walk');
                ok = false;
                stack.pop();
            }
        }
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
        // destroy the live state. Leave it alone; Hooks 2–4 still run.
        try {
            if (Object.prototype.hasOwnProperty.call(window, '__INITIAL_STATE__')) {
                stateVal = window.__INITIAL_STATE__;

                if (stateVal && typeof stateVal === 'object') {
                    stats.gateHits.state++;
                    if (patch(stateVal)) markOk();
                }
            }
        } catch (e) {
            canInstallStateHook = false;
            markError(e, 'Existing state capture');
        }

        if (canInstallStateHook) {
            Object.defineProperty(window, '__INITIAL_STATE__', {
                configurable: true,
                enumerable: true,

                get: function() { return stateVal; },

                set: function(newValue) {
                    // Only treat object assignments as patch attempts, so a
                    // primitive/undefined assignment can't produce a vacuous
                    // patch() -> true -> markOk() after an earlier error.
                    if (newValue && typeof newValue === 'object') {
                        stats.gateHits.state++;
                        try {
                            if (patch(newValue)) markOk();
                        } catch (e) {
                            markError(e, 'State patch');
                        }
                    }
                    stateVal = newValue;
                }
            });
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
                    if (patch(target)) markOk();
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
                if (patch(result)) markOk();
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
                                if (patch(data)) markOk();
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

    console.log('[Nox] ready — click the dot for diagnostics');
})();
