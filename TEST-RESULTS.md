# AgebypassX validation

## 2.5.3 (experimental, unreleased)

On December 17, 2026, the full suite ran on Windows with Node.js 24.14.0
and jsdom 29.1.1. It used synthetic account markers and mocked requests.

| Check | Result |
| --- | --- |
| `npm test` | 112 passed, 0 failed, 0 skipped in 42.14 seconds |
| `npm run check` | Passed |
| `git diff --check` | Passed |
| Live X or userscript manager | Not tested for 2.5.3 |

The 21 additional tests cover the following risks.

- **Account changes.** Old shared cache entries, other accounts' cards,
  expired entries, late replies and stale XHR metadata are discarded.
  The suite exercises an interrupted request, an open video menu, the
  resolver opt-out and a page without a readable account cookie.
- **Request boundaries.** Simulated calls cover invalid template origins
  and paths, extra parameters, unsafe card links, redirects configured to
  fail, malformed responses, a fallback HTTP 429 and a shared 60-request
  limit. A simulated clock checks request spacing, timeouts and articles
  that mount well after their data arrives.
- **Diagnostics.** The tests check all four health states, recovery, the
  exact fields in a copied report and the manual clipboard fallback.
  Controlled clock readings exercise scan timing, slow scans, repeated
  references and unavailable clocks. Both node budgets have assertions.
- **Version consistency.** The userscript header, fallback version,
  package manifest and lockfile must agree.

These checks do not establish how a live browser exposes the account
marker or whether a particular post renders. When the marker is unavailable,
the script keeps cards in memory and can only detect a switch within the
page when it observes changed session headers. The timing tests check the
counters and make no claim about live browsing speed.

## 2.5.2 (released 2026-12-07)

Run date: 2026-12-07. Environment for the simulated suite: Windows, Node.js
24.14.0, jsdom 29.1.1. Base: the 2.5.1 release plus five changes, none of
which alters what the script does with a payload it already handled. They
close ways it could silently stop working if X changes how it delivers data,
and they make two kinds of silent miss visible in the console.

| Check | Result |
| --- | --- |
| Full simulated-browser suite | 91 passed, 0 failed |
| JavaScript syntax (`node --check`) | Passed |
| `git diff --check` | Passed |
| Live check | Hands-on by the maintainer; no counters recorded |

The suite grew from 82 to 91 tests. The additions cover each change through
the script's public hooks, DOM and console output:

- `XMLHttpRequest.response`: a flag inside an object the browser already
  parsed is patched and counted under `xhr`, without `JSON.parse` or
  `Response.json` running; a text response comes back as supplied; a media
  warning below the pre-scan depth is removed for an X API URL and left for
  any other origin.
- `Map` and `Set`: a flag held in a value is patched through the state hook,
  through `Object.assign`, and through the structural pre-scan. The existing
  tests still hold: a target whose `ownKeys` throws is reported as a
  traversal error, not skipped silently.
- Node budgets: a full walk stops after its 200,000 objects and leaves the
  next one untouched; the media-only sweep stops after its 50,000. Both cuts
  are counted, and neither turns the indicator red.
- The `__INITIAL_STATE__` accessor: it is restored after page code replaces
  it with a data property (which is then patched) and after it is deleted
  (the state it held is kept). A replacement whose value cannot be read is
  left alone and reported once; one that can never be replaced is reported
  once, and the re-check stops.
- Related-key names: they are carried into a later load and listed there
  before anything is scanned; the stored value holds names only, never the
  samples printed beside them; the list keeps its newest 200 entries; and
  blocked `localStorage` breaks nothing.

### Design notes

Two changes were tried against this suite before release and left out. A
`Map`/`Set` edit that kept the walker's key reader in place failed 51 of the
82 tests it ran against, and a proxy over the whole `$R` object broke a page
that assigns `$R` after the script has run. The walker also lets a failing
`Object.keys()` through on purpose, so a broken object still turns the
indicator red; swallowing it failed the two tests that pin that down.

### Live verification

The maintainer installed this build and confirmed on the live site that it
works. No console counters from that session were recorded, so this report
makes no claim about which of the new paths the current X build exercises.

### Limits specific to this build

- The live check is hands-on only. Whether the current X build uses the
  sixth layer, holds anything in a `Map` or `Set`, or replaces the
  `__INITIAL_STATE__` accessor is not established here. The December 1
  check found every payload arriving through `JSON.parse` and
  `Object.assign`; on such a build `xhr` staying at `0` is the expected
  result, not a failure.
- No real payload has been measured against the node budgets. If `full`
  under `walks over budget` climbs during normal use, large payloads are
  being left partly unpatched and `MAX_WALK_NODES.full` should be raised.
- The accessor re-check runs only when the indicator watcher's callback
  fires: when a direct child of the document, root, head or body changes, or
  at `DOMContentLoaded`. A replaced accessor is noticed on the next such
  callback, not at the moment of replacement.
- Three things are now stored on x.com: the indicator preference, the
  resolver's non-secret request shapes and trimmed post data, and the
  related-key names. The last holds property names only. The privacy section
  of the README lists all three.

## 2.5.1 (released 2026-12-02)

Run date: 2026-12-02. Environment: Windows, Node.js 24.14.0, jsdom 29.1.1, Chrome
with Tampermonkey. Base: the 2.5.0 release plus the quoted-post
resolver, the X-style card and player, and the rewritten diagnostics panel.

| Check | Result |
| --- | --- |
| Full simulated-browser suite | 82 passed, 0 failed |
| JavaScript syntax (`node --check`) | Passed |
| `git diff --check` | Passed |
| Multiple account and region verification | Verified, hands-on |

The suite grew from 50 to 82 tests. The additions cover the resolver end to
end: learning both requests (`TweetResultByRestId`, `TweetDetail`) through
`XMLHttpRequest` and `fetch`; replaying with only the id swapped and the
features preserved verbatim; the `TweetDetail` fallback for a post the first
query returns empty; the `429` stop and the "un-stick" of everything still
waiting; the no-relaunch guard (exactly one request per quote however slow);
cross-reload caching with only non-secret shapes stored; the race in which an
article is in the DOM before its card is painted; the rebuild after in-app
navigation; and every withheld shape — empty result, null, missing field,
tombstone. Deleted / suspended / protected posts are asserted to count as
"unavailable", never as failures.

The card is covered for its header targets (avatar, name and handle to the
profile; the stretched link to the post; no link nested in a link), entity
links located by code point (an emoji before a hashtag does not shift it), the
verified badge surviving the cache, the player's controls and settings menus
with this video's own qualities, the attribution overlay across its hover
states, the GIF overlay, and the panel (live updates, thousands grouping,
single-column layout, the copyable error block).

### Live verification

Hands-on checks ran on multiple accounts and in multiple regions. The figures
below come from automated probes: one Chrome session, one account described by
its owner as unverified and unsubscribed, on a profile whose quoted posts are
withheld. No account names, handles or post ids are recorded here.

**Resolver, across a full scroll of that profile (~55,000 px, six timeline
pages):** 109 withheld quotes detected, 59 rendered, no rate-limit stop. On a
later load of the same profile every card came from the cache with **zero**
new requests. Posts X has nothing for were counted "unavailable"; the "last
error" row read `None`.

**Race and navigation:** a quote whose article is painted before its card is
rendered once the card appears; after an in-app navigation the card is put
back without a refetch.

**Card:** avatar, name and handle resolve to the author's profile; the
post link is a real `/user/status/id` path (a link-quote whose permalink is a
`t.co` redirect is corrected from the fetched author); `@mentions` and URLs
in the text are real links; no nested anchors on any card.

**Player:** the duration is shown before play from the post data with nothing
loaded (`readyState 0`), so no buffering spinner appears on the timeline; all
five controls present in Chrome including picture-in-picture and fullscreen;
the settings menu opens below the gear, mounted on the page body so the card
cannot clip it, and stays open past the control bar's quiet period; the volume
slider has no dead zone between the button and the slider.

**Panel:** opened by a click it stays open and updates itself while the page
loads; every label and value on one line; unavailable posts shown apart from
failures.

### Verified hands-on

Everything above was measured by automated probes. The parts of the build that
need a real pointer and a real screen were exercised hands-on by the maintainer,
on multiple accounts and in multiple regions, and their reports drove the fixes
that shaped it:

- Hover behaviour throughout: the header's name underline and plain @handle,
  the original-poster chip rising above the control bar, its pill appearing only
  under the pointer, the chip visible on the poster before play, the verified
  badge showing unhovered and hiding on hover.
- The volume slider: no dead zone between the mute button and the slider, and
  the control bar holding while the pointer rests on it.
- The settings menu: opening below the gear, staying open while in use, closing
  on an outside click or the gear, its playback-speed and quality sub-menus,
  and its surface colour matched to X.
- Seeking by dragging, quality switching, playback speed, download,
  picture-in-picture and fullscreen.
- The GIF overlay: play/pause, the GIF tag, the original poster with badge, and
  the relative tones of its three segments.
- The diagnostics panel under real counters, including its layout at three-digit
  counts and the copyable last-error block.

Appearance was judged by eye against X's own cards; that is the one kind of
check a probe cannot make and the reason this build reads like X.

### Limits specific to this build

- It is active, not passive: it makes authenticated requests to X's own API as
  the signed-in user. Politeness limits are in place (3 in flight, 200 ms
  apart, 60 per page, stop on 429), but the request budget is still spent.
- It is a DOM overlay; nothing is injected into X's own store.
- It depends on the requests X's page happens to make. A cold timeline load
  never calls `TweetResultByRestId`; the shape is reused from an earlier load
  and re-learned on the first `4xx` after X rotates it.

## 2.5.0 (released 2026-12-01)

Run date: 2026-12-01. Environment: Windows, Node.js 24.14.0, jsdom 29.1.1.
Base: Saganaki22/AgebypassX commit `30fed62ea4ff01d0a5b7cd99a169efa6d7913ba3` (2.4.1)
plus the uncommitted 2.5.0 working tree: the diagnostics panel, per-content media
patching (PR #22 by Ivannivi), and View-blur clearing.

This report separates two kinds of evidence. The simulated suite runs the real
script in jsdom and proves the patch logic handles the shapes it is given. The
live check below proves those shapes are the ones X actually sends on the current
build — for one account, one browser, one day. Neither substitutes for the other.

### Simulated-browser suite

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

### Dependency audit

`npm audit` on the 2.4.1 lockfile reported two high-severity advisories, both
in dev-only transitive dependencies of jsdom: `source-map-js` (event-loop
denial of service) and `undici` (several denial-of-service and TLS issues).
The userscript itself has no runtime dependencies and ships nothing from this
tree. `npm audit fix` applied semver-compatible bumps (`source-map-js`
1.2.1 → 1.3.0, `undici` 7.29.1 → 7.30.2) and the full suite passed again on
the updated install.

### Live verification — 2026-12-01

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

### Limits

- The live check recorded here is one account, one browser, one region, one day.
  It does not establish behavior for other browsers or userscript managers, and
  X can change any of it without notice. Accounts and regions were covered
  later: the 2.5.1 build, which contains this release, has since
  been checked hands-on on multiple accounts and regions (see above).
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

### History — 2.4.1 (2026-09-23)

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

## Reproduce (all versions)

```sh
npm ci --ignore-scripts
npm run check
npm test
```

To run against another userscript, set `AGEBYPASSX_TEST_SOURCE` to its file path
before running the tests. The GitHub Actions workflow runs the checks on Node 22
and 24 on pushes and pull requests. The results above are from the local Windows
run; remote workflow results are recorded separately in GitHub Actions.
