# AgebypassX 2.5.0 validation

Run date: 2026-12-01. Environment: Windows, Node.js 24.14.0, jsdom 29.1.1.
Base: Saganaki22/AgebypassX commit `30fed62ea4ff01d0a5b7cd99a169efa6d7913ba3` (2.4.1)
plus the uncommitted 2.5.0 working tree: the diagnostics panel, per-content media
patching (PR #22 by Ivannivi), and View-blur clearing.

This report separates two kinds of evidence. The simulated suite runs the real
script in jsdom and proves the patch logic handles the shapes it is given. The
live check below proves those shapes are the ones X actually sends on the current
build — for one account, one browser, one day. Neither substitutes for the other.

## Simulated-browser suite

| Check | Result |
| --- | --- |
| Full simulated-browser suite | 50 passed, 0 failed |
| JavaScript syntax (`node --check`) | Passed |
| `git diff --check` | Passed |
| Clean `npm ci --ignore-scripts` | Passed |
| `npm audit` after `npm audit fix` | 0 reported vulnerabilities |

The suite grew from 29 tests at 2.4.1 to 50 at 2.5.0. The 21 additions cover
the diagnostics panel (2), PR #22's media-warning removal (9), the `/photo/N`
permalink shape (2), and View-blur clearing (8).

The suite executes the full userscript without exporting or modifying its private
functions. jsdom provides DOM events and MutationObserver behavior. A per-window
subclass of Node's native `Response` supplies real JSON parsing, invalid-body
rejection, receiver validation, and consumed-body checks. One synthetic Response
fixture exercises cycles and shared references in the structural pre-scan.

Coverage includes:

- All six legacy flags in boolean/string/number forms; 20,000-level nesting;
  cyclic and shared state; existing initial state; class/array/custom/null/
  cross-realm targets; failed writes; throwing getters; birthdate types;
  parse revivers; error recovery; document-start; indicator and stylesheet
  restoration; container replacement; the visibility hotkey; and 1,000 nested
  timeline insertions without indicator-observer callbacks.
- Per-media and post-level `blurred_image_interstitial` removal for timeline
  JSON, direct-post responses, native X API `Response.json` payloads, and both
  initial and streamed TanStack hydration references. Warnings are asserted to
  be preserved when media is absent, incomplete, or marked `Unavailable`, and
  when a video has only a poster image.
- The `/photo/N` permalink shape (`TweetResultByRestId`-style wrapper carrying an
  `AgeVerificationPrompt` interstitial with the media URL present) through both
  the fetch path and the full-page hydration path.
- `display_sensitive_media` in string, boolean and number form; `legacy.
  possibly_sensitive` in all three forms; the no-media / withheld-media guard;
  the user-object exclusion (the profile warning is left intact); a frozen
  `legacy` object; and the live permalink shape with both the interstitial and
  the blur cleared in a single pass.
- The diagnostics panel: initial-state observation reported independently of
  hook health, Refresh, Escape-to-close with focus restored, and the hotkey.

Two of the new tests failed on first write and the failures were test errors,
not script errors: one compared a Node-realm object to a jsdom-realm object
under strict deep equality, and one tried to test a frozen object through a
serialize/parse round trip that thaws it. Both were corrected; the script was
not changed to make them pass. A third case was a genuine design decision: the
first implementation cleared `possibly_sensitive` on posts without usable
media, which PR #22's existing test correctly rejected. The final build guards
it the same way the interstitial removal is guarded.

## Dependency audit

`npm audit` on the 2.4.1 lockfile reported two high-severity advisories, both
in dev-only transitive dependencies of jsdom: `source-map-js` (event-loop
denial of service) and `undici` (several denial-of-service and TLS issues).
The userscript itself has no runtime dependencies and ships nothing from this
tree. `npm audit fix` applied semver-compatible bumps (`source-map-js`
1.2.1 → 1.3.0, `undici` 7.29.1 → 7.30.2) and the full suite passed again on
the updated install.

## Live verification — 2026-12-01

One Chrome session on the reporter's own machine, one X account described as
unverified and unsubscribed, Tampermonkey. The installed copy was served
directly from the working-tree file over loopback, so it is byte-identical to
what the suite tests.

**Baseline re-confirmed first, script disabled.** The `/photo/1` viewer
rendered X's **Show** button alongside the age-verification requirement, and
no indicator was present. The gate reproduces without the script.

**Then with 2.5.0 installed and enabled:**

| Page | How reached | Observed |
| --- | --- | --- |
| `/photo/1` permalink | Cold load, no click | Image fully visible; no **Show**, no **View**, no banner |
| Post page | Cold load, no click | Inline media rendered directly; no blur filter, no gate text |
| Author profile timeline | In-app click, no reload | 4 of 4 streamed posts unblurred; no **View** anywhere |

Diagnostics on those loads: `status: ACTIVE`, `errors: 0`;
`media warnings removed` 3 (permalink) and 35 (profile session);
`content blur cleared` `{ displaySetting: 3, possiblySensitive: 3 }` (permalink)
and `{ displaySetting: 2, possiblySensitive: 25 }` (profile session).

**Wire-level confirmation.** GraphQL responses were captured at the network
layer, before any hook could touch them. `TweetDetail` (two responses) and
`TweetResultByRestId` all carried, as raw bytes from X:

```text
"blurred_image_interstitial": {
  "interstitial_action": "AgeVerificationPrompt",
  "opacity": 0.8,
  "text": "X labeled this post as showing sensitive content."
```

alongside `"ext_media_availability": {"status": "Available"}` and the full
`media_url_https`. The per-media `sensitive_media_warning` field appeared zero
times. This establishes two things the earlier report could not: the
classification is made by X's server (not an author flag), and the media is
labeled rather than withheld — the exact condition the per-content patching
depends on.

**Two findings about the current build's data paths.** Five of the six legacy
feature flags reported `found: 0`; only `sensitive_media_settings_enabled`
still appears. And every payload arrived through `JSON.parse` and
`Object.assign` (`Response.json` gate hits: 0; `window.$R` absent), so PR #22's
`Response.json` and TanStack hooks were correct but cold on this build. The
per-content patching ran entirely through the `JSON.parse` gate.

## Reproduce

```sh
npm ci --ignore-scripts
npm run check
npm test
```

To run against another userscript, set `AGEBYPASSX_TEST_SOURCE` to its file path
before running the tests. The GitHub Actions workflow runs the checks on Node 22
and 24 on pushes and pull requests. The results above are from the local Windows
run; remote workflow results are recorded separately in GitHub Actions.

## Limits

- The live check is one account, one browser, one region, one day. It does not
  establish behavior for other accounts, regions, browsers, or userscript
  managers, and X can change any of it without notice.
- The `display_sensitive_media` value was inferred, not read: the capture tool
  redacted it, and it was taken to be off because X only draws that blur for a
  `possibly_sensitive` post when the preference is off. The fix was verified
  by outcome (blur gone, counter moving), not by reading the field.
- Why X labels a given post is unknown. The server text says "X labeled this
  post"; the account's display name carries "(NSFW)", which suggests the label
  follows the account rather than the image.
- PR #22's `Response.json` and TanStack hydration hooks are covered by the
  suite but were not exercised live on this build.
- The gate now also matches `possibly_sensitive`, so any payload containing it
  is walked. No time or memory budget was measured for this; traversal remains
  synchronous and scales with the reachable object graph.
- jsdom does not establish real-browser rendering or userscript-injection
  behavior, and no scrolling-speed or anti-detection improvement is claimed.

## History — 2.4.1 (2026-09-23)

Recorded in the previous report and preserved for comparison. Environment:
Windows, Node.js 24.14.0, jsdom 29.1.1, base `1921e34` (2.4.0).

| Check | Result |
| --- | --- |
| 2.4.1, full simulated-browser suite | 29 passed, 0 failed |
| Original 2.4.0, same suite | 20 passed, 9 failed |
| Syntax, `git diff --check`, `npm ci` | Passed |
| `npm audit` at the time | 0 reported vulnerabilities |

The nine tests failing on 2.4.0 covered deep-state stack overflow, continuing
past a revoked proxy, fetch-response feature arrays, prototype-name false
matches, early DOM mounting, missing document roots, stylesheet recovery,
container replacement, and stylesheet placement when a head appears later.

That release also carried a user-reported live smoke check: ACTIVE status, zero
recorded errors, successful flag writes. It was a self-report, not a controlled
test, and it predates the current X build. The 2.5.0 live check above replaces
it as the current evidence.
