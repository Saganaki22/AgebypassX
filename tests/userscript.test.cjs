const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');

// Run the complete, unmodified userscript. Observe behavior through its public
// hooks, DOM and click-to-print diagnostics, without exporting test-only globals.
const source = fs.readFileSync(process.env.AGEBYPASSX_TEST_SOURCE || path.join(__dirname, '..', 'AgebypassX.user.js'), 'utf8');
const FLAG = 'age_verification_gate_enabled';
const expectedFlags = {
  rweb_age_assurance_flow_enabled: false,
  age_verification_gate_enabled: false,
  sensitive_tweet_warnings_enabled: false,
  sensitive_media_settings_enabled: true,
  grok_settings_age_restriction_enabled: false,
  rweb_mvr_blurred_media_interstitial_enabled: false
};

function browser(t, before) {
  const dom = new JSDOM('<!doctype html><html><head></head><body><main></main></body></html>', {
    url: 'https://x.com/home', runScripts: 'outside-only', virtualConsole: new VirtualConsole()
  });
  const { window } = dom;
  const logs = [];
  for (const method of ['log', 'warn', 'info', 'group', 'groupEnd']) {
    window.console[method] = (...args) => logs.push(args);
  }
  // jsdom has no fetch implementation. Give each window its own subclass of
  // Node's real Response, keeping native JSON parsing and body-consumption rules.
  window.Response = class BrowserResponse extends Response {
    json() { return super.json(); }
  };
  if (before) before(window);
  window.eval(source);
  t.after(() => window.close());
  return { window, document: window.document, logs };
}

const settle = () => new Promise(resolve => setImmediate(resolve));
const plain = value => JSON.parse(JSON.stringify(value));
function diagnostics(env) {
  env.document.getElementById('nox-indicator').click();
  function last(label) { return env.logs.findLast(row => row[0] === label); }
  return {
    status: last('status:')[1], errors: last('status:')[3],
    observed: plain(last('data observed:')[1]),
    gates: plain(last('gate hits:')[1]), found: plain(last('flags found:')[1]),
    changed: plain(last('flags changed:')[1]), failed: plain(last('flag process/write failures:')[1]),
    birthdate: plain(last('birthdate:')[1]),
    mediaWarnings: last('media warnings removed:')[1],
    blur: plain(last('content blur cleared:')[1]),
    xq: plain(last('experimental quotes:')[1])
  };
}

const xApi = 'https://x.com/i/api/graphql/example/TweetDetail';
const photo = () => ({ type: 'photo', media_url_https: 'https://pbs.twimg.com/media/example.jpg',
  sensitive_media_warning: { adult_content: true },
  media_results: { result: { media_visibility_results: { blurred_image_interstitial: { reason: 'Sensitive' }, other: 7 } } }
});
const deepMedia = media => ({ data: { timeline: { instructions: [{ entries: [{ content: {
  itemContent: { tweet_results: { result: { legacy: { extended_entities: { media: [media] } } } } }
} }] }] } } });

test('removes per-media warnings without any age flags and keeps the supplied media URL', t => {
  const env = browser(t);
  const media = photo();
  const result = env.window.JSON.parse(JSON.stringify({ media, other: { sensitive_media_warning: { other: true } } }));
  assert.equal(result.media.sensitive_media_warning, undefined);
  assert.equal(result.media.media_results.result.media_visibility_results.blurred_image_interstitial, undefined);
  assert.equal(result.media.media_results.result.media_visibility_results.other, 7);
  assert.equal(result.media.media_url_https, media.media_url_https);
  assert.equal(result.other.sensitive_media_warning.other, true);
});

test('leaves warnings intact if the media is unavailable or a video only has a thumbnail', t => {
  const env = browser(t);
  for (const overrides of [{ media_url_https: undefined }, { media_url_https: 'https://example.org/media.jpg' },
    { type: 'video' }, { ext_media_availability: { status: 'Unavailable' } }]) {
    const media = { ...photo(), ...overrides };
    const result = env.window.JSON.parse(JSON.stringify(media));
    assert.equal(result.sensitive_media_warning.adult_content, true);
    assert.equal(result.media_results.result.media_visibility_results.blurred_image_interstitial.reason, 'Sensitive');
  }
});

test('handles warnings below the shallow probe in native X API Response.json without altering other origins', async t => {
  const env = browser(t);
  for (const [url, expectedWarnings] of [[xApi, false], ['https://example.org/i/api/graphql/example/TweetDetail', true]]) {
    const response = new env.window.Response(JSON.stringify(deepMedia(photo())));
    Object.defineProperty(response, 'url', { value: url });
    const result = await response.json();
    assert.equal(JSON.stringify(result).includes('sensitive_media_warning'), expectedWarnings);
    assert.equal(response.bodyUsed, true);
  }
});

function postWithBlur(media) {
  return {
    __typename: 'TweetWithVisibilityResults',
    tweet: { legacy: { extended_entities: { media } } },
    mediaVisibilityResults: { blurred_image_interstitial: { opacity: 0.8, interstitial_action: 'AgeVerificationPrompt' } },
    tweetInterstitial: { text: 'separate post notice' },
  };
}

test('removes a post-level GraphQL blur when the response contains the media URL', async t => {
  const env = browser(t);
  const media = { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/example.jpg' };
  const payload = { data: { timeline: { instructions: [{ entries: [{ content: {
    itemContent: { tweet_results: { result: postWithBlur([media]) } },
  } }] }] } } };
  const response = new env.window.Response(JSON.stringify(payload));
  Object.defineProperty(response, 'url', { value: xApi });
  const data = await response.json();
  const result = data.data.timeline.instructions[0].entries[0].content.itemContent.tweet_results.result;
  assert.equal(result.mediaVisibilityResults.blurred_image_interstitial, undefined);
  assert.equal(result.tweet.legacy.extended_entities.media[0].media_url_https, media.media_url_https);
  assert.equal(result.tweetInterstitial.text, 'separate post notice');
});

test('keeps the post-level blur when media is absent', t => {
  const env = browser(t);
  const post = postWithBlur([{ type: 'photo' }]);
  const parsed = env.window.JSON.parse(JSON.stringify(post));
  assert.equal(parsed.mediaVisibilityResults.blurred_image_interstitial.interstitial_action, 'AgeVerificationPrompt');
});

function modernPost(media) {
  const post = postWithBlur(media);
  post.tweet = { legacy: { possibly_sensitive: true }, media_entities2: media };
  post.media_visibility_results = { ...post.mediaVisibilityResults, other: 'retained' };
  delete post.mediaVisibilityResults;
  return post;
}

test('handles Following timeline warnings on modern media and retains warnings without usable media', async t => {
  const { window: w } = browser(t);
  const video = {
    type: 'video', media_url_https: 'https://pbs.twimg.com/media/poster.jpg',
    video_info: { variants: [{ url: 'https://video.twimg.com/example.mp4' }] }
  };
  const { video_info, ...posterOnly } = video;
  const posts = [modernPost([video]), modernPost([]), modernPost([posterOnly])];
  const payload = { data: { home: { home_timeline_urt: { instructions: [{
    entries: posts.map(result => ({ content: { itemContent: { tweet_results: { result } } } }))
  }] } } } };
  const response = new w.Response(JSON.stringify(payload));
  Object.defineProperty(response, 'url', { value: 'https://api.x.com/graphql/example/HomeLatestTimelineQuery' });
  const result = await response.json();
  const entries = result.data.home.home_timeline_urt.instructions[0].entries;
  const [playable, missing, poster] = entries.map(entry => entry.content.itemContent.tweet_results.result);
  assert.deepEqual(playable.media_visibility_results, { other: 'retained' });
  assert.deepEqual(playable.tweet.media_entities2, [video]);
  for (const post of [missing, poster]) {
    assert.equal(post.media_visibility_results.blurred_image_interstitial.interstitial_action, 'AgeVerificationPrompt');
  }
});

test('handles both the initial and streamed TanStack references before an independent decoder reads them', t => {
  const { window: w } = browser(t);
  const media = { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/example.jpg' };
  w.fixture = JSON.stringify({ data: { tweetResult: modernPost([media]) } });
  w.eval(`
    (self.$R = self.$R || {})["tsr"] = [];
    self.$_TSR = { router: null };
    ($R => self.$_TSR.router = { dehydratedData: {
      result: $R[1] = { kind: "Result.Ok", value: self.fixture }
    } })(self.$R["tsr"]);
    ($R => $R[2] = { next(chunk) { self.received = chunk; } })(self.$R["tsr"]);
  `);
  const initial = w.$_TSR.router.dehydratedData.result;
  w.eval(`($R => $R[2].next($R[3] = { kind: 1, requestId: 3, key: "fixture",
    result: $R[4] = { kind: "Result.Ok", value: self.fixture }
  }))(self.$R["tsr"])`);
  assert.equal(initial, w.$R.tsr[1]);
  assert.equal(w.received, w.$R.tsr[3]);
  assert.equal(w.received.result, w.$R.tsr[4]);
  assert.equal(Array.isArray(w.$R.tsr), true);
  for (const result of [initial, w.received.result]) {
    const post = JSON.parse(result.value).data.tweetResult;
    assert.deepEqual(post.media_visibility_results, { other: 'retained' });
    assert.deepEqual(post.tweet.media_entities2, [media]);
    assert.equal(post.tweetInterstitial.text, 'separate post notice');
  }
  w.eval('delete self.$R.tsr');
  assert.equal(Object.hasOwn(w.$R, 'tsr'), false);
});

test('leaves malformed, failed, immutable and missing-media hydration results as supplied', t => {
  const { window: w } = browser(t);
  const available = JSON.stringify(modernPost([{ type: 'photo', media_url_https: 'https://pbs.twimg.com/media/example.jpg' }]));
  const missing = JSON.stringify(modernPost([]));
  w.$R.tsr = [];
  const results = [
    { kind: 'Result.Ok', value: '{"blurred_image_interstitial":' },
    { kind: 'Result.Error', value: available },
    Object.freeze({ kind: 'Result.Ok', value: available }),
    { kind: 'Result.Ok', value: missing }
  ];
  const original = results.map(result => result.value);
  w.$R.tsr.push(...results);
  assert.deepEqual(Array.from(w.$R.tsr), results);
  assert.deepEqual(results.map(result => result.value), original);
});

test('processes a populated TanStack reference table when injection arrives late', t => {
  const raw = JSON.stringify(modernPost([{ type: 'photo', media_url_https: 'https://pbs.twimg.com/media/example.jpg' }]));
  const first = { kind: 'Result.Ok', value: raw };
  const { window: w } = browser(t, win => { win.$R = { tsr: [first], other: [] }; });
  assert.equal(w.$R.tsr[0], first);
  assert.doesNotMatch(first.value, /blurred_image_interstitial/);
  w.$R.other[0] = { kind: 'Result.Ok', value: raw };
  assert.equal(w.$R.other[0].value, raw);
});

// Direct /photo/N permalink loads. X fetches the post with TweetResultByRestIdQuery
// (client navigation) or ships it in the TanStack reference table (full page load).
// The media URL is present in both because the inline "View" button can reveal it;
// only the age-verification interstitial blocks the viewer.
function permalinkPhotoPayload() {
  const media = [{ type: 'photo', media_url_https: 'https://pbs.twimg.com/media/example.jpg',
    ext_media_availability: { status: 'Available' } }];
  const post = modernPost(media);
  post.media_visibility_results = { blurred_image_interstitial: { opacity: 0.8, interstitial_action: 'AgeVerificationPrompt' }, other: 'retained' };
  return { data: { tweetResult: { result: post } } };
}

test('clears an AgeVerificationPrompt interstitial in a TweetResultByRestIdQuery photo-permalink response', async t => {
  const env = browser(t);
  const response = new env.window.Response(JSON.stringify(permalinkPhotoPayload()));
  Object.defineProperty(response, 'url', { value: 'https://x.com/i/api/graphql/abc123/TweetResultByRestIdQuery' });
  const post = (await response.json()).data.tweetResult.result;
  assert.equal(post.__typename, 'TweetWithVisibilityResults');
  assert.equal(post.media_visibility_results.blurred_image_interstitial, undefined);
  assert.equal(post.media_visibility_results.other, 'retained');
  assert.equal(post.tweet.media_entities2[0].media_url_https, 'https://pbs.twimg.com/media/example.jpg');
  assert.equal(post.tweetInterstitial.text, 'separate post notice');
});

test('clears the same photo-permalink interstitial when a full page load hydrates it', t => {
  const { window: w } = browser(t);
  w.fixture = JSON.stringify(permalinkPhotoPayload());
  w.eval(`
    (self.$R = self.$R || {})["tsr"] = [];
    self.$_TSR = { router: { dehydratedData: { result: $R["tsr"][1] = { kind: "Result.Ok", value: self.fixture } } } };
  `);
  const post = JSON.parse(w.$_TSR.router.dehydratedData.result.value).data.tweetResult.result;
  assert.equal(post.media_visibility_results.blurred_image_interstitial, undefined);
  assert.equal(post.media_visibility_results.other, 'retained');
  assert.equal(post.tweet.media_entities2[0].media_url_https, 'https://pbs.twimg.com/media/example.jpg');
});

// X's one-click "View" blur. Two server fields behind it, both display-only
// (the media URL is in the payload either way): the account preference
// display_sensitive_media and the post's legacy.possibly_sensitive.
const settingsPayload = value => JSON.stringify({ screen_name: 'someone', display_sensitive_media: value });

test('clears the display_sensitive_media preference in every type form through the JSON.parse gate', t => {
  const env = browser(t);
  for (const [given, expected] of [['false', 'true'], [false, true], [0, 1]]) {
    const parsed = env.window.JSON.parse(settingsPayload(given));
    assert.equal(parsed.display_sensitive_media, expected);
    assert.equal(typeof parsed.display_sensitive_media, typeof expected);
    assert.equal(parsed.screen_name, 'someone');
  }
  assert.deepEqual(diagnostics(env).blur, { possiblySensitive: 0, displaySetting: 3 });
});

test('an already-enabled display_sensitive_media preference is left alone and not counted', t => {
  const env = browser(t);
  assert.equal(env.window.JSON.parse(settingsPayload('true')).display_sensitive_media, 'true');
  assert.deepEqual(diagnostics(env).blur, { possiblySensitive: 0, displaySetting: 0 });
});

test('Response.json pre-scan recognizes display_sensitive_media at the root', async t => {
  const env = browser(t);
  const parsed = await new env.window.Response(settingsPayload('false')).json();
  assert.equal(parsed.display_sensitive_media, 'true');
  assert.equal(diagnostics(env).gates.json, 1);
});

test('clears legacy.possibly_sensitive on a post with usable media and preserves its type', t => {
  const env = browser(t);
  const media = { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/example.jpg' };
  for (const [given, expected] of [[true, false], ['true', 'false'], [1, 0]]) {
    const post = modernPost([media]);
    post.tweet.legacy.possibly_sensitive = given;
    const parsed = env.window.JSON.parse(JSON.stringify({ data: { tweetResult: { result: post } } }));
    const result = parsed.data.tweetResult.result;
    assert.equal(result.tweet.legacy.possibly_sensitive, expected);
    assert.equal(typeof result.tweet.legacy.possibly_sensitive, typeof expected);
    assert.equal(result.media_visibility_results.blurred_image_interstitial, undefined);
    assert.equal(result.tweet.media_entities2.length, 1);
    assert.equal(result.tweet.media_entities2[0].media_url_https, media.media_url_https);
  }
  assert.deepEqual(diagnostics(env).blur, { possiblySensitive: 3, displaySetting: 0 });
});

test('leaves possibly_sensitive on a post whose media is absent, incomplete or withheld', t => {
  const env = browser(t);
  const withheld = { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/x.jpg',
    ext_media_availability: { status: 'Unavailable' } };
  for (const media of [[], [{ type: 'photo' }], [withheld]]) {
    const parsed = env.window.JSON.parse(JSON.stringify(modernPost(media)));
    assert.equal(parsed.tweet.legacy.possibly_sensitive, true);
    assert.equal(parsed.media_visibility_results.blurred_image_interstitial.interstitial_action, 'AgeVerificationPrompt');
  }
  assert.deepEqual(diagnostics(env).blur, { possiblySensitive: 0, displaySetting: 0 });
});

test('does not touch possibly_sensitive on a user object, which is the separate profile warning', t => {
  const env = browser(t);
  const user = { __typename: 'User', screen_name: 'someone', possibly_sensitive: true,
    profile_interstitial_type: 'sensitive_media_warning' };
  const parsed = env.window.JSON.parse(JSON.stringify({ data: { user } }));
  assert.equal(parsed.data.user.possibly_sensitive, true);
  assert.equal(parsed.data.user.profile_interstitial_type, 'sensitive_media_warning');
  assert.deepEqual(diagnostics(env).blur, { possiblySensitive: 0, displaySetting: 0 });
});

test('a frozen legacy object keeps its blur flag without breaking the sibling interstitial removal', t => {
  const env = browser(t);
  const post = modernPost([{ type: 'photo', media_url_https: 'https://pbs.twimg.com/media/example.jpg' }]);
  Object.freeze(post.tweet.legacy);
  // Patched in place: a serialize/parse round trip would thaw it first.
  env.window.__INITIAL_STATE__ = post;
  assert.equal(post.tweet.legacy.possibly_sensitive, true);
  assert.equal(post.media_visibility_results.blurred_image_interstitial, undefined);
  assert.equal(diagnostics(env).status, 'DEGRADED');
  assert.deepEqual(diagnostics(env).blur, { possiblySensitive: 0, displaySetting: 0 });
});

test('the live permalink shape clears the age interstitial and the View blur in one pass', async t => {
  const env = browser(t);
  const payload = permalinkPhotoPayload();
  payload.data.tweetResult.result.tweet.legacy.possibly_sensitive = true;
  const response = new env.window.Response(JSON.stringify(payload));
  Object.defineProperty(response, 'url', { value: 'https://x.com/i/api/graphql/abc123/TweetDetail' });
  const post = (await response.json()).data.tweetResult.result;
  assert.equal(post.media_visibility_results.blurred_image_interstitial, undefined);
  assert.equal(post.tweet.legacy.possibly_sensitive, false);
  assert.equal(post.tweet.media_entities2[0].media_url_https, 'https://pbs.twimg.com/media/example.jpg');
  assert.deepEqual(diagnostics(env).blur, { possiblySensitive: 1, displaySetting: 0 });
});

// Experimental quote resolution (experimental branch). X withholds a quoted
// post from a timeline as "quoted_status_result": {} but keeps its id.
const XQ_PARENT = '1000000000000000001', XQ_QUOTED = '1000000000000000002';
const TEST_ACCOUNT = '10001';
const ACCOUNT_CACHE = 'nox-xq-cache-v4:' + TEST_ACCOUNT;
function setAccount(w, id) {
  w.document.cookie = 'twid=u%3D' + id + '; path=/';
}
function accountBrowser(t, before) {
  return browser(t, w => { setAccount(w, TEST_ACCOUNT); before(w); });
}
const omittedQuotePayload = () => ({
  data: { tweetResult: { result: { __typename: 'Tweet', rest_id: XQ_PARENT,
    legacy: { full_text: 'parent text', quoted_status_id_str: XQ_QUOTED,
      quoted_status_permalink: { url: 'https://x.com/quoted/status/' + XQ_QUOTED } },
    quoted_status_result: {} } } }
});
// Mirrors the live TweetResultByRestId shape: __typename on the wrapper only,
// camelCase mediaVisibilityResults, and NO __typename on the inner tweet.
const quotedTweetPayload = () => ({
  data: { tweetResult: { result: {
    __typename: 'TweetWithVisibilityResults',
    mediaVisibilityResults: { blurred_image_interstitial: { interstitial_action: 'AgeVerificationPrompt' } },
    tweet: { rest_id: XQ_QUOTED,
      core: { user_results: { result: { __typename: 'User', core: { name: 'Quoted Person', screen_name: 'quoted' },
        avatar: { image_url: 'https://pbs.twimg.com/profile_images/1/a_normal.jpg' } } } },
      legacy: { full_text: 'hello <b>not bold</b> & <img src=x onerror=1>', possibly_sensitive: true,
        extended_entities: { media: [{ type: 'photo', media_url_https: 'https://pbs.twimg.com/media/q.jpg' }] } } }
  } } }
});
// A video-only post: the text is nothing but the media link, and the real
// content is the poster frame — the shape that rendered as a bare t.co before.
const VIDEO_URL = 'https://t.co/FK8MbFOuMD';
const videoQuotedTweetPayload = (opts) => ({
  data: { tweetResult: { result: {
    core: { user_results: { result: { __typename: 'User', core: { name: 'Example Author', screen_name: 'example_author' } } } },
    legacy: { full_text: VIDEO_URL, possibly_sensitive: true,
      entities: { media: [{ type: 'video', url: VIDEO_URL, media_url_https: 'https://pbs.twimg.com/amplify_video_thumb/1/img/x.jpg' }] },
      extended_entities: { media: [{ type: 'video', media_url_https: 'https://pbs.twimg.com/amplify_video_thumb/1/img/x.jpg',
        original_info: { width: 720, height: 1280 },
        source_status_id_str: '1000000000000000003',
        source_user_results: { result: { __typename: 'User', core: { name: 'Original Poster', screen_name: 'original_poster' }, avatar: { image_url: 'https://pbs.twimg.com/profile_images/9/original_poster_normal.jpg' }, is_blue_verified: true, verification: { verified: true, verified_type: 'Blue' } } },
        allow_download_status: { allow_download: !(opts && opts.noDownload) },
        video_info: { aspect_ratio: [9, 16], duration_millis: 10356, variants: [
          { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/x/pl/a.m3u8' },   // HLS: not used
          { content_type: 'video/mp4', bitrate: 320000, url: 'https://video.twimg.com/amplify_video/1/vid/avc1/320x354/low.mp4' },
          { content_type: 'video/mp4', bitrate: 2176000, url: 'https://video.twimg.com/amplify_video/1/vid/avc1/960x720/high.mp4' }
        ] } }] } }
  } } }
});
const gifTweetPayload = () => {
  const p = videoQuotedTweetPayload();
  const m = p.data.tweetResult.result.legacy.extended_entities.media[0];
  m.type = 'animated_gif';
  m.media_url_https = 'https://pbs.twimg.com/tweet_video_thumb/EXAMPLEGIFAAAA1.jpg';
  m.video_info.variants = [{ content_type: 'video/mp4', bitrate: 0, url: 'https://video.twimg.com/tweet_video/EXAMPLEGIFAAAA1.mp4' }];
  // The GIF was reposted: X names its original author, who is verified.
  m.source_user_results = { result: { __typename: 'User', core: { name: 'Gif Maker', screen_name: 'gif_maker' }, avatar: { image_url: 'https://pbs.twimg.com/profile_images/3/gif_maker_normal.jpg' }, is_blue_verified: true, verification: { verified: true } } };
  return p;
};
// A fake page fetch: records calls, serves the quoted tweet for the resolver's id.
// Enforces the native `this` rule (must be the window) — jsdom has no real fetch,
// so without this an "Illegal invocation" bug passes tests but fails in Chrome.
function mockFetch(w, { status = 200, emptyFromRest = false, delay = 0, video = false, noDownload = false, gif = false, noSource = false } = {}) {
  const calls = [];
  w.fetch = async function(input, init) {
    if (this !== w) throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
    const url = typeof input === 'string' ? input : input.url;
    calls.push({ url, headers: init && init.headers, credentials: init && init.credentials, redirect: init && init.redirect });
    if (delay) await new Promise(r => setTimeout(r, delay));
    const id = (/[?&]variables=([^&]+)/.exec(url) || [])[1];
    const vars = id ? JSON.parse(decodeURIComponent(id)) : {};
    let body = '{}';
    if (/\/TweetResultByRestId\b/.test(url) && vars.tweetId === XQ_QUOTED) {
      let payload = gif ? gifTweetPayload() : video ? videoQuotedTweetPayload({ noDownload }) : quotedTweetPayload();
      if (noSource) delete payload.data.tweetResult.result.legacy.extended_entities.media[0].source_user_results;
      body = emptyFromRest ? '{"data":{"tweetResult":{}}}' : JSON.stringify(payload);
    } else if (/\/TweetDetail\b/.test(url) && vars.focalTweetId === XQ_QUOTED) {
      body = JSON.stringify(tweetDetailPayload());
    }
    return new w.Response(body, { status });
  };
  return calls;
}
// What TweetDetail returns: the tweet buried in a conversation timeline.
const tweetDetailPayload = () => ({ data: { threaded_conversation_with_injections_v2: { instructions: [
  { type: 'TimelineAddEntries', entries: [{ entryId: 'tweet-1', content: { entryType: 'TimelineTimelineItem',
    itemContent: { itemType: 'TimelineTweet', tweet_results: { result: quotedTweetPayload().data.tweetResult.result } } } }] }
] } } });
const seedTemplate = w => w.fetch('https://x.com/i/api/graphql/QID123/TweetResultByRestId?variables=' +
  encodeURIComponent(JSON.stringify({ tweetId: '1', withCommunity: false })) + '&features=' + encodeURIComponent(JSON.stringify({ a: true })),
  { headers: { authorization: 'Bearer AAAA', 'x-csrf-token': 'ct0value', 'x-twitter-auth-type': 'OAuth2Session' } });
const seedDetailTemplate = w => w.fetch('https://x.com/i/api/graphql/QIDDET/TweetDetail?variables=' +
  encodeURIComponent(JSON.stringify({ focalTweetId: '1', withBirdwatchNotes: false })) + '&features=' + encodeURIComponent(JSON.stringify({ d: true })),
  { headers: { authorization: 'Bearer AAAA', 'x-csrf-token': 'ct0value' } });
const renderQuotedArticle = env => {
  const a = env.document.createElement('article'); a.setAttribute('data-testid', 'tweet');
  a.innerHTML = `<a href="/parent/status/${XQ_PARENT}">now</a><div><div>parent text</div><div>This post is unavailable.</div></div><a href="/quoted/status/${XQ_QUOTED}"></a>`;
  env.document.querySelector('main').appendChild(a);
  return a;
};

test('records a withheld quote from the payload and leaves a fully populated quote alone', t => {
  const env = browser(t);
  const full = { data: { tweetResult: { result: { __typename: 'Tweet', rest_id: '9', legacy: { quoted_status_id_str: '8' },
    quoted_status_result: { result: { __typename: 'Tweet', legacy: {} } } } } } };
  env.window.__INITIAL_STATE__ = { full, omitted: omittedQuotePayload() };
  const xq = diagnostics(env).xq;
  assert.equal(xq.omittedQuotes, 1);
  assert.equal(xq.fetched, 0); assert.equal(xq.rendered, 0); assert.equal(xq.templateSeen, false);
  assert.equal(diagnostics(env).status, 'ACTIVE');
});

test('the experimental resolver is off when the localStorage opt-out is set', t => {
  const env = browser(t, w => w.localStorage.setItem('nox-experimental-quotes', '0'));
  env.window.__INITIAL_STATE__ = omittedQuotePayload();
  assert.equal(diagnostics(env).xq.omittedQuotes, 0);
});

test('learns the request from the page, fetches the withheld quote with only tweetId swapped, clears its interstitial and renders a card', async t => {
  let calls;
  const env = browser(t, w => { calls = mockFetch(w); });
  await seedTemplate(env.window);
  assert.equal(diagnostics(env).xq.templateSeen, true);
  env.window.__INITIAL_STATE__ = omittedQuotePayload();
  const article = renderQuotedArticle(env);
  await new Promise(r => setTimeout(r, 900));

  const resolverCall = calls.find(c => /TweetResultByRestId/.test(c.url) && decodeURIComponent(c.url).includes(XQ_QUOTED));
  assert.ok(resolverCall, 'resolver must replay TweetResultByRestId for the quoted id');
  const vars = JSON.parse(decodeURIComponent((/[?&]variables=([^&]+)/.exec(resolverCall.url) || [])[1]));
  assert.equal(vars.tweetId, XQ_QUOTED); assert.equal(vars.withCommunity, false);      // other variables preserved
  assert.match(decodeURIComponent(resolverCall.url), /"a":true/);                        // features preserved verbatim
  assert.equal(resolverCall.credentials, 'include');
  assert.equal(resolverCall.redirect, 'error');
  assert.equal(resolverCall.headers.authorization, 'Bearer AAAA');
  assert.equal(resolverCall.headers['x-csrf-token'], 'ct0value');

  const card = article.querySelector('.nox-quoted');
  assert.ok(card, 'card rendered in place of the notice');
  assert.equal(card.getAttribute('data-nox-quoted'), XQ_QUOTED);
  assert.equal(card.tagName, 'DIV', 'the card is a container, not one big link, so media can be interactive');
  // Header targets, exactly as on X: avatar, name and @handle go to the author's
  // profile; the stretched link beneath them (the blank header space) opens the post.
  assert.equal(card.querySelector('a.nqx-avatar-link').getAttribute('href'), '/quoted');
  assert.equal(card.querySelector('a.nqx-avatar-link img.nqx-avatar').src, 'https://pbs.twimg.com/profile_images/1/a_normal.jpg');
  assert.equal(card.querySelector('.nqx-head-link').getAttribute('href'), '/quoted/status/' + XQ_QUOTED);
  assert.equal(card.querySelector('a.nqx-name').getAttribute('href'), '/quoted');
  assert.equal(card.querySelector('a.nqx-handle').getAttribute('href'), '/quoted');
  assert.equal(card.querySelector('a a'), null, 'no link nested in a link');
  assert.equal(card.querySelector('.nqx-name').textContent, 'Quoted Person');
  assert.equal(card.querySelector('.nqx-handleline .nqx-handle').textContent, '@quoted', 'handle sits on its own line under the name, as on X');
  assert.equal(card.querySelector('.nqx-media').src, 'https://pbs.twimg.com/media/q.jpg?name=small');
  assert.equal(article.textContent.includes('This post is unavailable'), false);

  // Tweet text is user content: rendered as text, never parsed as HTML.
  assert.equal(card.querySelector('.nqx-text').textContent, 'hello <b>not bold</b> & <img src=x onerror=1>');
  assert.equal(card.querySelector('b, img[onerror]'), null);

  const d = diagnostics(env);
  assert.equal(d.xq.omittedQuotes, 1); assert.equal(d.xq.fetched, 1); assert.equal(d.xq.rendered, 1); assert.equal(d.xq.failed, 0);
  assert.equal(d.mediaWarnings, 1);            // the fetched post's interstitial was cleared by the normal patcher
  assert.equal(d.status, 'ACTIVE');
});

test('a 429 stops the resolver and nothing is rendered', async t => {
  let calls;
  const env = browser(t, w => { calls = mockFetch(w, { status: 429 }); });
  await seedTemplate(env.window);
  env.window.__INITIAL_STATE__ = omittedQuotePayload();
  const article = renderQuotedArticle(env);
  await new Promise(r => setTimeout(r, 900));
  assert.equal(calls.filter(c => decodeURIComponent(c.url).includes(XQ_QUOTED)).length, 1);
  assert.equal(article.querySelector('.nox-quoted'), null);
  assert.equal(article.textContent.includes('This post is unavailable'), true);
  const xq = diagnostics(env).xq;
  assert.equal(xq.failed, 1); assert.equal(xq.rendered, 0); assert.equal(xq.stopped, true);
});

test('a template learned on an earlier load is reused, with auth re-learned from an unrelated GraphQL call', async t => {
  let calls;
  const tpl = 'https://x.com/i/api/graphql/QID999/TweetResultByRestId?variables=' +
    encodeURIComponent(JSON.stringify({ tweetId: '1' })) + '&features=' + encodeURIComponent(JSON.stringify({ b: false }));
  const env = browser(t, w => { w.localStorage.setItem('nox-xq-template', tpl); calls = mockFetch(w); });
  // No permalink visit this load. Auth comes from any GraphQL call the page makes.
  await env.window.fetch('https://x.com/i/api/graphql/OTHER/UserByScreenName?variables=%7B%7D',
    { headers: { authorization: 'Bearer BBBB', 'x-csrf-token': 'ct0b' } });
  env.window.__INITIAL_STATE__ = omittedQuotePayload();
  const article = renderQuotedArticle(env);
  await new Promise(r => setTimeout(r, 900));
  const call = calls.find(c => decodeURIComponent(c.url).includes(XQ_QUOTED));
  assert.ok(call, 'resolver ran without a permalink visit this load');
  assert.match(call.url, /QID999/);                                   // persisted query id
  assert.match(decodeURIComponent(call.url), /"b":false/);            // persisted features
  assert.equal(call.headers.authorization, 'Bearer BBBB');             // auth from the unrelated call
  assert.equal(call.headers['x-csrf-token'], 'ct0b');
  assert.ok(article.querySelector('.nox-quoted'));
  assert.equal(diagnostics(env).xq.rendered, 1);
});

test('falls back to TweetDetail when TweetResultByRestId returns empty, swapping focalTweetId only', async t => {
  let calls;
  const env = browser(t, w => { calls = mockFetch(w, { emptyFromRest: true }); });
  await seedTemplate(env.window);
  await seedDetailTemplate(env.window);
  assert.equal(diagnostics(env).xq.templateDetailSeen, true);
  env.window.__INITIAL_STATE__ = omittedQuotePayload();
  const article = renderQuotedArticle(env);
  await new Promise(r => setTimeout(r, 1200));

  const rest = calls.find(c => /TweetResultByRestId/.test(c.url) && decodeURIComponent(c.url).includes(XQ_QUOTED));
  const detail = calls.find(c => /\/TweetDetail\b/.test(c.url) && decodeURIComponent(c.url).includes(XQ_QUOTED));
  assert.ok(rest && detail, 'both queries were tried, in that order');
  assert.ok(calls.indexOf(rest) < calls.indexOf(detail));
  const dv = JSON.parse(decodeURIComponent((/[?&]variables=([^&]+)/.exec(detail.url) || [])[1]));
  assert.equal(dv.focalTweetId, XQ_QUOTED);
  assert.equal(dv.withBirdwatchNotes, false);                           // other variables preserved
  assert.match(decodeURIComponent(detail.url), /"d":true/);              // features preserved verbatim
  assert.equal(detail.headers.authorization, 'Bearer AAAA');
  assert.equal(detail.credentials, 'include');
  assert.equal(detail.redirect, 'error');

  const card = article.querySelector('.nox-quoted');
  assert.ok(card, 'card rendered from the fallback result');
  assert.equal(card.querySelector('.nqx-name').textContent, 'Quoted Person');
  const xq = diagnostics(env).xq;
  assert.equal(xq.detailFallbacks, 1); assert.equal(xq.rendered, 1); assert.equal(xq.failed, 0); assert.equal(xq.lastError, null);
  assert.equal(env.window.localStorage.getItem('nox-xq-template-detail').includes('QIDDET'), true);
});

test('the notice becomes a loading label while resolving, and X\'s own text returns only if both queries are empty', async t => {
  let calls;
  const env = browser(t, w => { calls = mockFetch(w, { emptyFromRest: true, delay: 350 }); });
  await seedTemplate(env.window);                 // no TweetDetail template learned: both queries come up empty
  env.window.__INITIAL_STATE__ = omittedQuotePayload();
  const article = renderQuotedArticle(env);
  await new Promise(r => setTimeout(r, 250));
  assert.equal(article.textContent.includes('This post is unavailable'), false, 'the broken-looking notice is gone immediately');
  assert.ok(article.querySelector('[data-nox-pending="' + XQ_QUOTED + '"]'), 'loading label stands in its place');
  assert.equal(article.textContent.includes('Loading'), true);

  await new Promise(r => setTimeout(r, 1500));
  assert.equal(article.querySelector('.nox-quoted'), null);
  assert.equal(article.textContent.includes('This post is unavailable'), true, 'restored, so the card is honest about the miss');
  assert.equal(article.querySelector('[data-nox-pending]'), null);
  // A slow request must not be relaunched on every scan tick while in flight.
  assert.equal(calls.filter(c => /TweetResultByRestId/.test(c.url) && decodeURIComponent(c.url).includes(XQ_QUOTED)).length, 1,
    'exactly one request for the quote, however long it takes');
  const xq = diagnostics(env).xq;
  // Unavailable (deleted / suspended / protected): X itself has nothing for it.
  // Not a failure, so it is not reported as one.
  assert.equal(xq.gone, 1); assert.equal(xq.failed, 0); assert.equal(xq.detailFallbacks, 1);
  assert.equal(xq.lastError, null, 'an unavailable post is not an error');
});

test('a video-only quote renders a real player on its highest-bitrate mp4, not a poster or the bare t.co link', async t => {
  const env = browser(t, w => { mockFetch(w, { video: true }); });
  await seedTemplate(env.window);
  env.window.__INITIAL_STATE__ = omittedQuotePayload();
  const article = renderQuotedArticle(env);
  await new Promise(r => setTimeout(r, 900));
  const card = article.querySelector('.nox-quoted');
  assert.ok(card, 'card rendered');
  assert.equal(card.querySelector('.nqx-name').textContent, 'Example Author');
  assert.equal(card.querySelector('.nqx-head-link').getAttribute('href'), '/example_author/status/' + XQ_QUOTED);   // the real author, from the fetched post
  const video = card.querySelector('video.nqx-video');
  assert.ok(video, 'a real <video> element');
  assert.equal(video.getAttribute('src'), 'https://video.twimg.com/amplify_video/1/vid/avc1/960x720/high.mp4');   // highest-bitrate mp4, never the HLS manifest
  assert.equal(video.getAttribute('poster'), 'https://pbs.twimg.com/amplify_video_thumb/1/img/x.jpg');
  assert.equal(video.playsInline, true);
  // Nothing loads before play, so the native buffering spinner never shows; the box gets its
  // size from the payload's aspect ratio instead of from loaded metadata.
  assert.equal(video.preload, 'none');
  assert.equal(video.style.aspectRatio, '9 / 16');
  // X's player: one centred play button over the poster, X-style bar hidden until play, native controls never used.
  assert.equal(video.controls, false);
  const wrap = card.querySelector('.nqx-player');
  const big = wrap.querySelector('button.nqx-bigplay');
  assert.ok(big && wrap.contains(video), 'centred play button over the video');
  assert.equal(big.getAttribute('aria-label'), 'Play video');
  assert.notEqual(env.window.getComputedStyle(big).display, 'none');
  const bar = wrap.querySelector('.nqx-bar');
  assert.ok(bar, 'control bar exists');
  assert.equal(bar.classList.contains('nqx-show'), false, 'bar hidden before the first play');
  assert.ok(bar.querySelector('.nqx-seek'), 'seek track on top');
  const labels = Array.from(bar.querySelectorAll('.nqx-ctl')).map(b => b.getAttribute('aria-label'));
  assert.deepEqual(labels, ['Play', 'Mute', 'Settings'], 'play / mute / settings; PiP and fullscreen only where the browser offers them (jsdom has neither)');
  assert.equal(bar.querySelector('.nqx-time').textContent, '0:00 / 0:10', "X's stated length shows before play, instead of 0:00 / 0:00");

  big.click();
  assert.ok(wrap.classList.contains('nqx-playing'));
  assert.equal(env.window.getComputedStyle(big).display, 'none', 'the centred button disappears on play');
  assert.equal(bar.classList.contains('nqx-show'), true, 'the bar appears on play');
  assert.equal(video.controls, false, 'still no native bar — the X-style one is used');
  assert.equal(video.closest('a'), null, 'the player is not inside a link, so its controls receive the click');
  // Neither the button nor the video area lets a click reach X's "click anywhere opens the tweet" handler.
  let bubbled = false;
  article.addEventListener('click', () => { bubbled = true; });
  big.click();
  video.dispatchEvent(new env.window.Event('click', { bubbles: true, cancelable: true }));
  assert.equal(bubbled, false);
  assert.equal(card.querySelector('.nqx-text'), null, 'the media link is not shown as text');
  assert.equal(card.textContent.includes('t.co'), false);
  assert.equal(diagnostics(env).xq.rendered, 1);
});

test('the settings menu offers playback speed, this video\'s own qualities, and download', async t => {
  const env = browser(t, w => { mockFetch(w, { video: true }); });
  await seedTemplate(env.window);
  env.window.__INITIAL_STATE__ = omittedQuotePayload();
  renderQuotedArticle(env);
  await new Promise(r => setTimeout(r, 900));
  const card = env.document.querySelector('.nox-quoted');
  const video = card.querySelector('video');
  assert.equal(card.querySelector('.nqx-pop'), null, 'the menu is not mounted until opened');
  const gear = card.querySelector('[aria-label="Settings"]');
  gear.click();
  // It opens BELOW the gear, mounted on the page body so the card cannot clip it.
  const pop = env.document.querySelector('body > .nqx-pop');
  assert.ok(pop && pop.classList.contains('nqx-open'), 'menu mounted on the body and open');
  assert.equal(env.window.getComputedStyle(pop).position, 'fixed');
  assert.equal(pop.textContent.includes('Loaded by AgebypassX'), false);
  assert.equal(card.querySelector('.nqx-badge'), null, 'no footer label on the card');
  const items = () => Array.from(pop.querySelectorAll('.nqx-pop-item')).map(d => d.textContent.replace(/\s+/g, ' ').trim());
  assert.deepEqual(items(), ['Playback speed· 1x', 'Video quality· Auto (720p)', 'Download video']);

  // An outside click, or a click elsewhere in the player, closes it.
  await new Promise(r => setTimeout(r, 20));                                   // listener attaches on the next tick
  env.document.body.dispatchEvent(new env.window.Event('click', { bubbles: true }));
  assert.equal(env.document.querySelector('.nqx-pop'), null, 'closed by an outside click');
  gear.click();
  await new Promise(r => setTimeout(r, 20));
  assert.ok(env.document.querySelector('.nqx-pop'));
  video.dispatchEvent(new env.window.Event('click', { bubbles: true, cancelable: true }));
  assert.equal(env.document.querySelector('.nqx-pop'), null, 'closed by a click elsewhere in the player');
  gear.click();
  await new Promise(r => setTimeout(r, 20));
  assert.ok(env.document.querySelector('.nqx-pop'));

  // Speed: eight options, the current one checked.
  pop.querySelectorAll('.nqx-pop-item')[0].click();
  assert.equal(pop.querySelector('.nqx-pop-head').textContent, 'Playback speed');
  assert.ok(pop.querySelector('.nqx-pop-head [aria-label="Back"]'), 'sub-menu has a back button');
  const speeds = Array.from(pop.querySelectorAll('.nqx-pop-opt'));
  assert.deepEqual(speeds.map(d => d.querySelector('span').textContent), ['0.25x', '0.5x', '0.75x', '1x', '1.25x', '1.5x', '1.75x', '2x']);
  assert.equal(speeds[3].querySelector('svg circle').getAttribute('fill'), '#1d9bf0', '1x is checked');
  speeds[5].click();
  assert.equal(video.playbackRate, 1.5);
  assert.equal(items()[0], 'Playback speed· 1.5x', 'menu reflects the new speed');

  // Quality: built from this video's variants, highest first, plus Auto.
  pop.querySelectorAll('.nqx-pop-item')[1].click();
  assert.equal(pop.querySelector('.nqx-pop-head').textContent, 'Video quality');
  const qs = Array.from(pop.querySelectorAll('.nqx-pop-opt')).map(d => d.querySelector('span').textContent);
  assert.deepEqual(qs, ['Auto (720p)', '720p', '354p'], 'labels come from each variant URL, per video');
  pop.querySelectorAll('.nqx-pop-opt')[2].click();
  assert.equal(video.getAttribute('src'), 'https://video.twimg.com/amplify_video/1/vid/avc1/320x354/low.mp4');
  assert.equal(items()[1], 'Video quality· 354p');
  pop.querySelectorAll('.nqx-pop-item')[1].click();
  pop.querySelectorAll('.nqx-pop-opt')[0].click();                      // back to Auto
  assert.equal(video.getAttribute('src'), 'https://video.twimg.com/amplify_video/1/vid/avc1/960x720/high.mp4');
});

test('a video whose post forbids download offers no download item', async t => {
  const env = browser(t, w => { mockFetch(w, { video: true, noDownload: true }); });
  await seedTemplate(env.window);
  env.window.__INITIAL_STATE__ = omittedQuotePayload();
  renderQuotedArticle(env);
  await new Promise(r => setTimeout(r, 900));
  const card = env.document.querySelector('.nox-quoted');
  card.querySelector('[aria-label="Settings"]').click();
  const items = Array.from(env.document.querySelectorAll('.nqx-pop-item')).map(d => d.textContent);
  assert.equal(items.some(t => /Download video/.test(t)), false, 'respects X\'s allow_download=false');
  assert.equal(items.length, 2);
});

test('replaces X\'s own filled "unavailable" box, not just its text, so the box fill never shows behind the card', async t => {
  const env = browser(t, w => { mockFetch(w); });
  await seedTemplate(env.window);
  env.window.__INITIAL_STATE__ = omittedQuotePayload();
  // Mirrors the live DOM: X's quote box (filled, bordered, padded) > wrapper > notice.
  const a = env.document.createElement('article'); a.setAttribute('data-testid', 'tweet');
  a.innerHTML = `<a href="/parent/status/${XQ_PARENT}">now</a>` +
    `<div class="x-quote-box" style="background-color: rgb(22, 24, 28); border: 1px solid rgb(32, 35, 39); border-radius: 16px; padding: 12px">` +
    `<div><div>This post is unavailable.</div></div></div>`;
  env.document.querySelector('main').appendChild(a);
  await new Promise(r => setTimeout(r, 900));
  assert.equal(a.querySelector('.x-quote-box'), null, 'X\'s box is replaced, not left wrapping the card');
  const card = a.querySelector('.nox-quoted');
  assert.ok(card, 'card rendered');
  assert.equal(card.parentElement, a, 'the card sits exactly where X\'s box was');
  assert.equal(env.window.getComputedStyle(card).backgroundColor, 'rgba(0, 0, 0, 0)', 'card is transparent and inherits the page theme');
  assert.equal(a.innerHTML.includes('rgb(22, 24, 28)'), false);
});

test('a 429 un-sticks every remaining quote instead of leaving "Loading…" forever', async t => {
  let calls;
  const env = browser(t, w => { calls = mockFetch(w, { status: 429 }); });
  await seedTemplate(env.window);
  const second = { data: { tweetResult: { result: { __typename: 'Tweet', rest_id: '222',
    legacy: { full_text: 'p2', quoted_status_id_str: '999' }, quoted_status_result: {} } } } };
  env.window.__INITIAL_STATE__ = { a: omittedQuotePayload(), b: second };
  const a1 = renderQuotedArticle(env);
  const a2 = env.document.createElement('article'); a2.setAttribute('data-testid', 'tweet');
  a2.innerHTML = '<a href="/p/status/222">now</a><div><div>p2</div><div>This post is unavailable.</div></div>';
  env.document.querySelector('main').appendChild(a2);
  await new Promise(r => setTimeout(r, 1500));
  for (const a of [a1, a2]) {
    assert.equal(a.textContent.includes('Loading'), false, 'nothing is stuck on the loading label');
    assert.equal(a.textContent.includes('This post is unavailable'), true, "X's own text is back");
    assert.equal(a.querySelector('a.nox-quoted'), null);
  }
  assert.equal(diagnostics(env).xq.stopped, true);
  // Launches are spaced one per tick, so the stop lands before the second quote is ever requested.
  assert.equal(calls.filter(c => /TweetResultByRestId/.test(c.url) && !c.url.includes('%22tweetId%22%3A%221%22')).length, 1);
});

test('a resolved quote is cached across loads, so a refresh renders it with no new request', async t => {
  let calls;
  const first = accountBrowser(t, w => { calls = mockFetch(w); });
  await seedTemplate(first.window);
  first.window.__INITIAL_STATE__ = omittedQuotePayload();
  renderQuotedArticle(first);
  await new Promise(r => setTimeout(r, 900));
  assert.ok(first.document.querySelector('.nox-quoted'));
  const stored = JSON.parse(first.window.localStorage.getItem(ACCOUNT_CACHE));
  assert.ok(stored[XQ_QUOTED] && typeof stored[XQ_QUOTED].t === 'number');
  assert.match(stored[XQ_QUOTED].v.legacy.full_text, /^hello/);
  assert.equal(stored[XQ_QUOTED].v.core.user_results.result.core.screen_name, 'quoted');
  assert.equal(stored[XQ_QUOTED].v.views, undefined, 'only what the card renders is kept');

  let calls2;
  const second = accountBrowser(t, w => { calls2 = mockFetch(w); w.localStorage.setItem(ACCOUNT_CACHE, first.window.localStorage.getItem(ACCOUNT_CACHE)); });
  second.window.__INITIAL_STATE__ = omittedQuotePayload();
  const art = renderQuotedArticle(second);
  await new Promise(r => setTimeout(r, 600));
  const card = art.querySelector('.nox-quoted');
  assert.ok(card, 'rendered straight from the cache');
  assert.equal(card.querySelector('.nqx-name').textContent, 'Quoted Person');
  assert.equal(card.querySelector('.nqx-avatar').src, 'https://pbs.twimg.com/profile_images/1/a_normal.jpg');
  assert.equal(card.querySelector('.nqx-media').src, 'https://pbs.twimg.com/media/q.jpg?name=small');
  assert.equal(calls2.filter(c => /TweetResultByRestId/.test(c.url)).length, 0, 'no request on reload');
});

test('a resolved quote is not forgotten when its article is in the DOM before its card is painted (the race that missed random posts)', async t => {
  let calls;
  const first = accountBrowser(t, w => { calls = mockFetch(w); });
  await seedTemplate(first.window);
  first.window.__INITIAL_STATE__ = omittedQuotePayload();
  renderQuotedArticle(first);
  await new Promise(r => setTimeout(r, 900));
  const cached = first.window.localStorage.getItem(ACCOUNT_CACHE);
  assert.ok(cached);

  // Next load: the article shell renders first, X's quote card paints a moment later.
  const second = accountBrowser(t, w => { w.localStorage.setItem(ACCOUNT_CACHE, cached); });
  second.window.__INITIAL_STATE__ = omittedQuotePayload();
  const a = second.document.createElement('article'); a.setAttribute('data-testid', 'tweet');
  a.innerHTML = `<a href="/parent/status/${XQ_PARENT}">now</a><div><div>parent text</div></div>`;   // no quote card yet
  second.document.querySelector('main').appendChild(a);
  await new Promise(r => setTimeout(r, 500));                       // a scan has run and found nothing to replace
  assert.equal(a.querySelector('.nox-quoted'), null);
  const card = second.document.createElement('div'); card.textContent = 'This post is unavailable.';
  a.querySelector('div').appendChild(card);                          // the card paints afterwards
  await new Promise(r => setTimeout(r, 900));
  assert.ok(a.querySelector('.nox-quoted'), 'rendered as soon as the card appeared — the quote was not forgotten');
});

test('a resolved quote is put back after X rebuilds the timeline, as on SPA back-navigation, without a refetch', async t => {
  let calls;
  const env = browser(t, w => { calls = mockFetch(w); });
  await seedTemplate(env.window);
  env.window.__INITIAL_STATE__ = omittedQuotePayload();
  const a = renderQuotedArticle(env);
  await new Promise(r => setTimeout(r, 900));
  assert.ok(a.querySelector('.nox-quoted'));
  const fetchedOnce = calls.filter(c => decodeURIComponent(c.url).includes(XQ_QUOTED)).length;
  assert.equal(fetchedOnce, 1);
  // X re-mounts the timeline: same tweet, fresh DOM, X's notice back in place.
  a.innerHTML = `<a href="/parent/status/${XQ_PARENT}">now</a><div><div>parent text</div><div>This post is unavailable.</div></div><a href="/quoted/status/${XQ_QUOTED}"></a>`;
  await new Promise(r => setTimeout(r, 900));
  assert.ok(a.querySelector('.nox-quoted'), 'card restored');
  assert.equal(a.textContent.includes('This post is unavailable'), false);
  assert.equal(calls.filter(c => decodeURIComponent(c.url).includes(XQ_QUOTED)).length, 1, 'no refetch');
});

test('tombstones — the shape later timeline pages carry — count as withheld quotes', t => {
  const env = browser(t);
  const tomb = (result) => ({ __typename: 'Tweet', rest_id: '7' + Math.random().toString(36).slice(2, 6),
    legacy: { quoted_status_id_str: '8' + Math.random().toString(36).slice(2, 6) }, quoted_status_result: { result } });
  const missingField = { __typename: 'Tweet', rest_id: '70', legacy: { quoted_status_id_str: '80' } };
  env.window.__INITIAL_STATE__ = [tomb({ __typename: 'TweetUnavailable' }), tomb({ __typename: 'TweetTombstone', text: 'This post is unavailable.' }),
    tomb(null), missingField];
  assert.equal(diagnostics(env).xq.omittedQuotes, 4);
});

test('a verified account gets the blue badge right after the name, on a fresh fetch and from the cache', async t => {
  const verifiedPayload = () => { const p = quotedTweetPayload(); const u = p.data.tweetResult.result.tweet.core.user_results.result;
    u.is_blue_verified = true; u.verification = { verified: true, verified_type: 'Blue' }; p.data.tweetResult.result.tweet.legacy.created_at = new Date(Date.now() - 2 * 36e5).toISOString(); return p; };
  let calls;
  const first = accountBrowser(t, w => {
    calls = [];
    w.fetch = async function(input, init) {
      if (this !== w) throw new TypeError('Illegal invocation');
      const url = typeof input === 'string' ? input : input.url; calls.push({ url });
      return new w.Response(decodeURIComponent(url).includes(XQ_QUOTED) ? JSON.stringify(verifiedPayload()) : '{}');
    };
  });
  await seedTemplate(first.window);
  first.window.__INITIAL_STATE__ = omittedQuotePayload();
  renderQuotedArticle(first);
  await new Promise(r => setTimeout(r, 900));
  const card1 = first.document.querySelector('.nox-quoted');
  const badge1 = card1.querySelector('.nqx-verified');
  assert.ok(badge1, 'badge present');
  assert.equal(badge1.previousElementSibling.className, 'nqx-name', 'directly after the display name');
  assert.equal(badge1.querySelector('svg path').getAttribute('fill'), '#1d9bf0');
  assert.equal(card1.querySelector('.nqx-when').textContent, ' · 2h');

  // And from the cache on the next load: verification must survive the slimming.
  const second = accountBrowser(t, w => { w.localStorage.setItem(ACCOUNT_CACHE, first.window.localStorage.getItem(ACCOUNT_CACHE)); });
  second.window.__INITIAL_STATE__ = omittedQuotePayload();
  renderQuotedArticle(second);
  await new Promise(r => setTimeout(r, 900));
  const badge2 = second.document.querySelector('.nox-quoted .nqx-verified');
  assert.ok(badge2, 'badge survives the cache');
  assert.equal(badge2.previousElementSibling.className, 'nqx-name');
  assert.equal(second.document.querySelector('.nox-quoted .nqx-when').textContent, ' · 2h');
});

test('while playing and unhovered, the player shows the original poster and time at bottom-left; hovering swaps in the bar', async t => {
  const env = browser(t, w => { mockFetch(w, { video: true }); });
  await seedTemplate(env.window);
  env.window.__INITIAL_STATE__ = omittedQuotePayload();
  renderQuotedArticle(env);
  await new Promise(r => setTimeout(r, 900));
  const wrap = env.document.querySelector('.nqx-player');
  const attrib = wrap.querySelector('.nqx-attrib');
  const link = attrib.querySelector('a.nqx-attrib-link');
  assert.ok(attrib && link, 'attribution overlay present, with the avatar+name as its link');
  assert.equal(link.querySelector('.nqx-attrib-name').textContent, 'Original Poster');                    // the original poster, not the reposter
  assert.equal(link.querySelector('img').src, 'https://pbs.twimg.com/profile_images/9/original_poster_normal.jpg');
  assert.equal(link.getAttribute('href'), '/original_poster/status/1000000000000000003', 'links to the original post');
  // Verified badge on the chip: shown while unhovered, hidden once the bar is up, as on X.
  const vbadge = link.querySelector('.nqx-attrib-verified');
  assert.ok(vbadge && vbadge.previousElementSibling.classList.contains('nqx-attrib-name'), 'badge right after the name, because the source author is verified');
  assert.notEqual(env.window.getComputedStyle(vbadge).display, 'none', 'shown unhovered');
  assert.equal(attrib.querySelector('.nqx-attrib-time').parentElement, attrib, 'time sits outside the hover rectangle');
  // Before any click, unhovered: the chip is already on the poster; no counter yet (0:00 is meaningless).
  assert.equal(wrap.classList.contains('nqx-idle'), true, 'starts in the unhovered state');
  assert.equal(wrap.classList.contains('nqx-noattrib'), false);
  assert.equal(env.window.getComputedStyle(attrib).display, 'flex', 'original-poster chip visible before play');
  assert.equal(env.window.getComputedStyle(attrib.querySelector('.nqx-attrib-time')).display, 'none', 'no 0:00 counter before play');

  wrap.querySelector('.nqx-bigplay').click();                                                       // play
  assert.equal(wrap.classList.contains('nqx-playing'), true);
  // jsdom cannot play media; present the element as playing, as a browser would be now.
  const video = wrap.querySelector('video');
  Object.defineProperty(video, 'paused', { configurable: true, get: () => false });
  assert.equal(wrap.classList.contains('nqx-idle'), false, 'bar is up right after play, so no overlay yet');
  wrap.dispatchEvent(new env.window.Event('mouseleave'));                                           // mouse leaves while playing
  assert.equal(wrap.classList.contains('nqx-idle'), true, 'overlay stands in for the hidden bar');
  assert.notEqual(env.window.getComputedStyle(attrib.querySelector('.nqx-attrib-time')).display, 'none', 'counter runs once playing');
  assert.match(attrib.querySelector('.nqx-attrib-time').textContent, /^\d+:\d\d$/, 'overlay carries the running time');
  wrap.dispatchEvent(new env.window.MouseEvent('mousemove', { bubbles: true }));                     // hover
  assert.equal(wrap.classList.contains('nqx-idle'), false, 'hovering brings the bar back');
  assert.equal(wrap.querySelector('.nqx-bar').classList.contains('nqx-show'), true);
  assert.equal(env.window.getComputedStyle(attrib).display, 'flex', 'the chip itself stays visible when the player is hovered');
  assert.equal(env.window.getComputedStyle(attrib.querySelector('.nqx-attrib-time')).display, 'none', 'only the time steps aside for the bar');
  assert.equal(env.window.getComputedStyle(vbadge).display, 'none', 'and the badge does too: name only while hovered');

  // Time formats: the unhovered overlay counts up; the hovered bar shows elapsed / total;
  // minutes carry past 59 so a long video reads 62:03 rather than switching to hours.
  Object.defineProperty(video, 'duration', { configurable: true, get: () => 3723 });
  video.currentTime = 63;
  video.dispatchEvent(new env.window.Event('timeupdate'));
  assert.equal(wrap.querySelector('.nqx-time').textContent, '1:03 / 62:03');
  assert.equal(attrib.querySelector('.nqx-attrib-time').textContent, '1:03');

  // Its click is left for X's own router, unlike the rest of the player.
  let reachedArticle = false;
  wrap.closest('article').addEventListener('click', () => { reachedArticle = true; });
  link.dispatchEvent(new env.window.Event('click', { bubbles: true, cancelable: true }));
  assert.equal(reachedArticle, true);
  wrap.querySelector('[aria-label="Mute"]').dispatchEvent(new env.window.Event('click', { bubbles: true, cancelable: true }));
  assert.equal(reachedArticle, true, 'other controls still do not reach the article handler');
});

test('#hashtags, @mentions and URLs in the repost text are real links, located by code point so an emoji does not shift them', async t => {
  // "Loving this 🔥 #weekend with @someone — see https://t.co/abc #vibes" — 66 code points;
  // the emoji is ONE code point but TWO UTF-16 units, so index-based slicing must use code points.
  const TEXT = 'Loving this \u{1F525} #weekend with @someone \u2014 see https://t.co/abc #vibes';
  const payload = () => ({ data: { tweetResult: { result: { __typename: 'Tweet', rest_id: XQ_QUOTED,
    core: { user_results: { result: { __typename: 'User', core: { name: 'Quoted Person', screen_name: 'quoted' } } } },
    legacy: { full_text: TEXT, possibly_sensitive: true,
      entities: {
        hashtags: [{ text: 'weekend', indices: [14, 22] }, { text: 'vibes', indices: [60, 66] }],
        user_mentions: [{ screen_name: 'someone', indices: [28, 36] }],
        urls: [{ url: 'https://t.co/abc', expanded_url: 'https://example.com/x', display_url: 'example.com/x', indices: [43, 59] }]
      } } } } } });
  const serve = (w, p) => { w.fetch = async function(input, init) {
    if (this !== w) throw new TypeError('Illegal invocation');
    const url = typeof input === 'string' ? input : input.url;
    return new w.Response(decodeURIComponent(url).includes(XQ_QUOTED) ? JSON.stringify(p()) : '{}');
  }; };
  const first = accountBrowser(t, w => serve(w, payload));
  await seedTemplate(first.window);
  first.window.__INITIAL_STATE__ = omittedQuotePayload();
  renderQuotedArticle(first);
  await new Promise(r => setTimeout(r, 900));
  const tx = first.document.querySelector('.nox-quoted .nqx-text');
  assert.ok(tx, 'text block rendered');
  assert.equal(tx.textContent, 'Loving this \u{1F525} #weekend with @someone \u2014 see example.com/x #vibes',
    'text intact with the emoji, the URL shown as its display_url as X does');
  const links = Array.from(tx.querySelectorAll('a.nqx-link'));
  assert.deepEqual(links.map(a => [a.textContent, a.getAttribute('href')]), [
    ['#weekend', '/hashtag/weekend'], ['@someone', '/someone'], ['example.com/x', 'https://example.com/x'], ['#vibes', '/hashtag/vibes'],
  ]);
  assert.equal(links[2].getAttribute('target'), '_blank', 'URLs open externally');
  assert.equal(links[2].getAttribute('rel'), 'noopener nofollow');
  assert.equal(tx.querySelector('a a'), null, 'no link nested in a link');
  assert.equal(tx.closest('a'), null, 'the text is not inside the header link');
  // A click on a link is left alone; a click on the text itself is handled (it opens the post).
  const ev = target => { const e = new first.window.Event('click', { bubbles: true, cancelable: true }); target.dispatchEvent(e); return e; };
  assert.equal(ev(links[0]).defaultPrevented, false);
  assert.equal(ev(tx).defaultPrevented, true);

  // From the cache too: the entity ranges survive slimming.
  const second = accountBrowser(t, w => { w.localStorage.setItem(ACCOUNT_CACHE, first.window.localStorage.getItem(ACCOUNT_CACHE)); });
  second.window.__INITIAL_STATE__ = omittedQuotePayload();
  renderQuotedArticle(second);
  await new Promise(r => setTimeout(r, 900));
  assert.equal(second.document.querySelectorAll('.nox-quoted .nqx-text a.nqx-link').length, 4);
});

test('starting playback from the small play button also removes the centred one', async t => {
  const env = browser(t, w => { mockFetch(w, { video: true }); });
  await seedTemplate(env.window);
  env.window.__INITIAL_STATE__ = omittedQuotePayload();
  renderQuotedArticle(env);
  await new Promise(r => setTimeout(r, 900));
  const wrap = env.document.querySelector('.nqx-player');
  const video = wrap.querySelector('video');
  const big = wrap.querySelector('.nqx-bigplay');
  assert.notEqual(env.window.getComputedStyle(big).display, 'none', 'centred button present before play');
  wrap.querySelector('[aria-label="Play"]').click();                 // the small one in the bar
  video.dispatchEvent(new env.window.Event('play'));                  // jsdom has no playback; the browser fires this itself
  assert.ok(wrap.classList.contains('nqx-playing'));
  assert.equal(env.window.getComputedStyle(big).display, 'none', 'centred button gone');
  assert.ok(wrap.querySelector('.nqx-bar').classList.contains('nqx-show'));
});

test('a quote whose permalink is a t.co redirect still links to the real /user/status/id path', async t => {
  const env = browser(t, w => { mockFetch(w); });
  await seedTemplate(env.window);
  // A "link quote": the parent's text links to the post through t.co.
  const p = omittedQuotePayload();
  p.data.tweetResult.result.legacy.quoted_status_permalink = { url: 'https://t.co/LyzafFzsDD' };
  env.window.__INITIAL_STATE__ = p;
  renderQuotedArticle(env);
  await new Promise(r => setTimeout(r, 900));
  const card = env.document.querySelector('.nox-quoted');
  assert.equal(card.querySelector('.nqx-head-link').getAttribute('href'), '/quoted/status/' + XQ_QUOTED);
});

test('the settings menu stays open past the control bar\'s quiet period while the video plays, and goes only on a dismiss click', async t => {
  const env = browser(t, w => { mockFetch(w, { video: true }); });
  await seedTemplate(env.window);
  env.window.__INITIAL_STATE__ = omittedQuotePayload();
  renderQuotedArticle(env);
  await new Promise(r => setTimeout(r, 900));
  const wrap = env.document.querySelector('.nqx-player');
  const video = wrap.querySelector('video');
  wrap.querySelector('.nqx-bigplay').click();
  Object.defineProperty(video, 'paused', { configurable: true, get: () => false });   // jsdom cannot play
  video.dispatchEvent(new env.window.Event('play'));
  const gear = wrap.querySelector('[aria-label="Settings"]');
  gear.click();
  await new Promise(r => setTimeout(r, 20));
  assert.ok(env.document.querySelector('.nqx-pop'), 'open');
  await new Promise(r => setTimeout(r, 3200));                                            // longer than the 2.5s quiet period
  assert.ok(env.document.querySelector('.nqx-pop'), 'still open: using the menu is not "idle"');
  assert.ok(wrap.querySelector('.nqx-bar').classList.contains('nqx-show'), 'and the bar it belongs to is still up');
  gear.click();                                                                            // the gear dismisses it
  assert.equal(env.document.querySelector('.nqx-pop'), null);
});

test('a GIF loops muted under X\'s overlay: play/pause, "GIF", and the original poster with a badge when verified', async t => {
  const env = browser(t, w => { mockFetch(w, { gif: true }); });
  await seedTemplate(env.window);
  env.window.__INITIAL_STATE__ = omittedQuotePayload();
  renderQuotedArticle(env);
  await new Promise(r => setTimeout(r, 900));
  const card = env.document.querySelector('.nox-quoted');
  const wrap = card.querySelector('.nqx-gif');
  const video = wrap.querySelector('video');
  assert.ok(wrap && video);
  assert.equal(video.muted, true); assert.equal(video.loop, true); assert.equal(video.autoplay, true);
  assert.equal(video.src, 'https://video.twimg.com/tweet_video/EXAMPLEGIFAAAA1.mp4');
  assert.equal(wrap.querySelector('.nqx-bigplay, .nqx-bar'), null, 'no poster button or seek bar on a GIF');
  const bar = wrap.querySelector('.nqx-gifbar');
  assert.deepEqual(Array.from(bar.children).map(e => e.className), ['nqx-gif-btn', 'nqx-gif-label', 'nqx-gif-who']);
  assert.equal(bar.querySelector('.nqx-gif-label').textContent, 'GIF');
  const who = bar.querySelector('.nqx-gif-who');
  assert.equal(who.querySelector('span').textContent, 'Gif Maker', 'the original poster, not the reposter');
  assert.equal(who.querySelector('img').src, 'https://pbs.twimg.com/profile_images/3/gif_maker_normal.jpg');
  assert.ok(who.querySelector('svg circle'), 'verified badge shown because the source author is verified');
  assert.equal(who.getAttribute('href'), '/gif_maker/status/1000000000000000003');
  // Play / pause flips the button between pause and the play triangle.
  const b = bar.querySelector('.nqx-gif-btn');
  assert.equal(b.getAttribute('aria-label'), 'Play');               // jsdom cannot autoplay, so it starts paused
  video.dispatchEvent(new env.window.Event('play'));
  assert.equal(b.getAttribute('aria-label'), 'Pause');
  b.click();                                                       // pauses
  video.dispatchEvent(new env.window.Event('pause'));
  assert.equal(b.getAttribute('aria-label'), 'Play');
  assert.ok(b.querySelector('svg path').getAttribute('d').includes('l11-7z'), 'a play triangle');
  // The button pauses only; it never opens the tweet. The poster link is left for X's router.
  let reached = false; card.closest('article').addEventListener('click', () => { reached = true; });
  b.click();
  assert.equal(reached, false);
  who.dispatchEvent(new env.window.Event('click', { bubbles: true, cancelable: true }));
  assert.equal(reached, true);
});

test('a video with no separate original poster shows no empty box before play, and just the running time once playing', async t => {
  const env = browser(t, w => { mockFetch(w, { video: true, noSource: true }); });
  await seedTemplate(env.window);
  env.window.__INITIAL_STATE__ = omittedQuotePayload();
  renderQuotedArticle(env);
  await new Promise(r => setTimeout(r, 900));
  const wrap = env.document.querySelector('.nqx-player');
  const attrib = wrap.querySelector('.nqx-attrib');
  assert.equal(wrap.classList.contains('nqx-noattrib'), true);
  assert.equal(attrib.querySelector('.nqx-attrib-link'), null);
  assert.equal(env.window.getComputedStyle(attrib).display, 'none', 'nothing to put in the box, so no box before play');
  wrap.dispatchEvent(new env.window.MouseEvent('mousemove', { bubbles: true }));
  assert.equal(env.window.getComputedStyle(attrib).display, 'none', 'nor on hover before play');
  wrap.querySelector('.nqx-bigplay').click();
  const video = wrap.querySelector('video');
  Object.defineProperty(video, 'paused', { configurable: true, get: () => false });
  video.dispatchEvent(new env.window.Event('play'));
  wrap.dispatchEvent(new env.window.Event('mouseleave'));
  assert.equal(env.window.getComputedStyle(attrib).display, 'flex', 'once playing, the running time stands in');
  assert.equal(attrib.querySelector('.nqx-attrib-time').textContent, '0:00');
});

test('a media-only post shows no empty text block', async t => {
  const env = browser(t, w => { mockFetch(w, { video: true }); });
  await seedTemplate(env.window);
  env.window.__INITIAL_STATE__ = omittedQuotePayload();
  renderQuotedArticle(env);
  await new Promise(r => setTimeout(r, 900));
  assert.equal(env.document.querySelector('.nox-quoted .nqx-text'), null);
});

test('an unverified account gets no badge', async t => {
  const env = browser(t, w => { mockFetch(w); });
  await seedTemplate(env.window);
  env.window.__INITIAL_STATE__ = omittedQuotePayload();
  renderQuotedArticle(env);
  await new Promise(r => setTimeout(r, 900));
  assert.equal(env.document.querySelector('.nox-quoted .nqx-verified'), null);
});

test('learns the template through XMLHttpRequest, which is what the current X build uses for GraphQL', async t => {
  let calls;
  const tpl = 'https://x.com/i/api/graphql/QIDXHR/TweetResultByRestId?variables=' +
    encodeURIComponent(JSON.stringify({ tweetId: '1' })) + '&features=' + encodeURIComponent(JSON.stringify({ c: true }));
  const env = browser(t, w => {
    calls = mockFetch(w);                                    // the resolver's own transport
    w.XMLHttpRequest = class { open() {} setRequestHeader() {} send() {} };  // the page's transport, no network
  });
  const xp = env.window.XMLHttpRequest.prototype;
  assert.equal(xp.open.name, 'open'); assert.equal(xp.send.name, 'send'); assert.equal(xp.setRequestHeader.name, 'setRequestHeader');
  const xhr = new env.window.XMLHttpRequest();
  xhr.open('GET', tpl);
  xhr.setRequestHeader('authorization', 'Bearer CCCC');
  xhr.setRequestHeader('X-CSRF-Token', 'ct0c');              // XHR header names arrive in any case
  xhr.send();
  assert.equal(diagnostics(env).xq.templateSeen, true);

  env.window.__INITIAL_STATE__ = omittedQuotePayload();
  const article = renderQuotedArticle(env);
  await new Promise(r => setTimeout(r, 900));
  const call = calls.find(c => decodeURIComponent(c.url).includes(XQ_QUOTED));
  assert.ok(call);
  assert.match(call.url, /QIDXHR/);
  assert.equal(call.headers.authorization, 'Bearer CCCC');
  assert.equal(call.headers['x-csrf-token'], 'ct0c');
  assert.ok(article.querySelector('.nox-quoted'));
  assert.equal(env.window.localStorage.getItem('nox-xq-template').includes('QIDXHR'), true);
});

test('reports whether an initial-state object was observed independently of hook health', t => {
  const env = browser(t);
  assert.equal(Object.hasOwn(env.window, '__INITIAL_STATE__'), true);
  const startup = diagnostics(env);
  assert.equal(startup.status, 'WAITING');
  assert.deepEqual(startup.observed, { initialStateObject: false, knownFlags: false });

  env.window.__INITIAL_STATE__ = { unrelated: true };
  assert.deepEqual(diagnostics(env).observed, { initialStateObject: true, knownFlags: false });
});

test('the diagnostics panel updates itself while open, shows what explains a miss, and closes with Escape or the hotkey', async t => {
  const env = browser(t);
  const dot = env.document.getElementById('nox-indicator');
  const panel = env.document.getElementById('nox-diagnostics');
  const values = () => Array.from(panel.querySelectorAll('dd'), node => node.textContent);
  const labels = () => Array.from(panel.querySelectorAll('dt'), node => node.textContent);
  assert.equal(panel.hidden, true);
  assert.equal(dot.getAttribute('aria-controls'), panel.id);

  dot.click();
  assert.equal(dot.getAttribute('aria-expanded'), 'true');
  assert.equal(panel.hidden, false);
  assert.deepEqual(labels(), ['Status', 'Media warnings removed', 'Content blur cleared', 'Quoted posts',
    'Write failures', 'Walks over budget', 'Walk performance', 'Last error']);
  assert.deepEqual(values(), ['Waiting', '0', '0', '0 seen · 0 shown', '0', '0', '0 walks · 0 slow · 0 ms max', 'None']);
  assert.equal(Array.from(panel.querySelectorAll('button')).some(b => b.textContent === 'Refresh'), false, 'no Refresh button: it updates itself');

  // Changes are picked up without any click.
  const warning = '{"type":"photo","media_url_https":"https://pbs.twimg.com/media/x.jpg","sensitive_media_warning":{"adult_content":true}}';
  env.window.__INITIAL_STATE__ = omittedQuotePayload();          // one withheld quote seen
  env.window.JSON.parse(warning);                                 // one media warning removed
  await new Promise(r => setTimeout(r, 600));
  assert.equal(values()[1], '1', 'media warnings update live');
  assert.equal(values()[0], 'Active');
  assert.match(values()[6], /[1-9]\d* walks? · \d+ slow/);
  assert.equal(values()[3], '1 seen · 0 shown');

  // Escape closes, focus returns to the dot, and the live updates stop.
  const toggle = env.document.getElementById('nox-dot-toggle');
  toggle.focus();
  toggle.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(panel.hidden, true);
  assert.equal(env.document.activeElement, dot);
  assert.equal(dot.getAttribute('aria-expanded'), 'false');
  const before = values().join('|');
  env.window.JSON.parse(warning);
  await new Promise(r => setTimeout(r, 600));
  assert.equal(values().join('|'), before, 'no updates while closed');

  dot.click();
  dot.dispatchEvent(new env.window.KeyboardEvent('keydown', { code: 'Period', altKey: true, bubbles: true }));
  assert.equal(dot.dataset.hidden, 'true');
  assert.equal(panel.hidden, true);
});

test('the panel groups thousands and never reflows into columns, however large the counters grow', async t => {
  const env = browser(t);
  const dot = env.document.getElementById('nox-indicator');
  const panel = env.document.getElementById('nox-diagnostics');
  dot.click();
  // 1,500 media warnings in one payload.
  const media = Array.from({ length: 1500 }, (_, i) => ({ type: 'photo', media_url_https: 'https://pbs.twimg.com/media/' + i + '.jpg', sensitive_media_warning: { adult_content: true } }));
  env.window.JSON.parse(JSON.stringify({ list: media }));
  await new Promise(r => setTimeout(r, 600));
  const vals = Array.from(panel.querySelectorAll('dd'), n => n.textContent);
  assert.equal(vals[1], '1,500', 'thousands grouped');
  const dts = Array.from(panel.querySelectorAll('dt'));
  const cols = getComputedStyle => getComputedStyle(panel.querySelector('dl')).gridTemplateColumns.split(' ').length;
  assert.equal(cols(env.window.getComputedStyle), 1, 'single column: label, then value beneath');
  // Every value starts at the panel's left edge, i.e. nothing sits beside a label.
  const dl = panel.querySelector('dl').getBoundingClientRect().left;
  for (const dd of panel.querySelectorAll('dd')) assert.ok(Math.abs(dd.getBoundingClientRect().left - dl) < 1);
  for (const dt of dts) assert.ok(Math.abs(dt.getBoundingClientRect().left - dl) < 1);
});

test('the last error shows in full in a sideways-scrolling code block that copies on click', async t => {
  let calls;
  const env = browser(t, w => { calls = mockFetch(w, { status: 429 }); });
  await seedTemplate(env.window);
  env.window.__INITIAL_STATE__ = omittedQuotePayload();
  renderQuotedArticle(env);
  await new Promise(r => setTimeout(r, 900));                        // the 429 is recorded as the last error
  env.document.getElementById('nox-indicator').click();
  await new Promise(r => setTimeout(r, 500));
  const code = env.document.querySelector('#nox-diagnostics dd.nox-err code.nox-code');
  assert.ok(code, 'last error rendered as a code block');
  assert.equal(code.textContent, 'HTTP 429', 'the full stored message, not truncated');
  assert.equal(env.window.getComputedStyle(code).whiteSpace, 'pre', 'one line');
  assert.equal(env.window.getComputedStyle(code).overflowX, 'auto', 'scrolls sideways instead of overflowing');
  assert.equal(code.getAttribute('role'), 'button');
  code.click();                                                      // jsdom has no clipboard: it selects the text and says so
  await new Promise(r => setTimeout(r, 20));
  assert.ok(['true', 'manual'].includes(code.getAttribute('data-copied')));
  assert.ok(env.window.getSelection().toString().length > 0 || code.getAttribute('data-copied') === 'true');
  await new Promise(r => setTimeout(r, 1600));
  assert.equal(code.hasAttribute('data-copied'), false, 'the flash goes away');
});

test('the panel heading shows the version as a link to the releases page, in a new tab', t => {
  const env = browser(t);
  const link = env.document.querySelector('#nox-diagnostics h2 a');
  assert.ok(link, 'heading contains a link');
  assert.match(link.textContent, /^AgebypassX v\d+\.\d+\.\d+$/);
  assert.equal(link.getAttribute('href'), 'https://github.com/Saganaki22/AgebypassX/releases');
  assert.equal(link.getAttribute('target'), '_blank');
  assert.equal(link.getAttribute('rel'), 'noopener');
  assert.equal(env.document.getElementById('nox-diagnostics-title'), link.parentNode);
});

test('the panel footer shows the dot preference and can change it in place', t => {
  const env = browser(t);
  const panel = env.document.getElementById('nox-diagnostics');
  const dot = env.document.getElementById('nox-indicator');
  const state = env.document.getElementById('nox-dot-state');
  const toggle = env.document.getElementById('nox-dot-toggle');
  const warn = env.document.getElementById('nox-dot-warn');
  const x = panel.querySelector('.nox-x');
  assert.equal(panel.querySelector('button').hidden, true);   // first button is the corner ✕, hidden while the dot is visible
  assert.equal(state.textContent, 'Shown');
  assert.equal(toggle.textContent, 'Hide dot');
  assert.equal(warn.hidden, true, 'no warning while the dot is visible');
  assert.ok(x, 'corner close button exists');
  assert.equal(x.getAttribute('aria-label'), 'Close');
  assert.equal(x.hidden, true, '✕ only appears once the dot is hidden');

  dot.click();                          // open the panel
  assert.equal(panel.hidden, false);
  toggle.click();
  assert.equal(dot.dataset.hidden, 'true');
  assert.equal(env.window.localStorage.getItem('nox-indicator-hidden'), '1');
  assert.equal(panel.hidden, false, 'hiding from inside the panel keeps the panel open so the warning is readable');
  assert.equal(state.textContent, 'Hidden');
  assert.equal(toggle.textContent, 'Show dot');
  assert.equal(warn.hidden, false);
  assert.match(warn.textContent, /Alt \+ \./);
  assert.equal(warn.getAttribute('role'), 'status');
  assert.equal(env.window.getComputedStyle(warn).color, 'rgb(224, 36, 94)');   // red, X's own error colour
  assert.equal(x.hidden, false, '✕ appears once the dot is hidden');

  toggle.click();
  assert.equal(dot.dataset.hidden, 'false');
  assert.equal(env.window.localStorage.getItem('nox-indicator-hidden'), '0');
  assert.equal(state.textContent, 'Shown');
  assert.equal(toggle.textContent, 'Hide dot');
  assert.equal(warn.hidden, true);
  assert.equal(x.hidden, true);

  env.document.getElementById('nox-dot-toggle').click();   // hide again, then the ✕ closes it
  assert.equal(x.hidden, false);
  x.click();                            // the ✕ closes it
  assert.equal(panel.hidden, true);
});

test('the footer reflects a hidden preference from load; the hotkey is the way back, and hiding via it closes an open panel', t => {
  const env = browser(t, w => w.localStorage.setItem('nox-indicator-hidden', '1'));
  const panel = env.document.getElementById('nox-diagnostics');
  const dot = env.document.getElementById('nox-indicator');
  const state = env.document.getElementById('nox-dot-state');
  const toggle = env.document.getElementById('nox-dot-toggle');
  const hotkey = () => env.document.dispatchEvent(new env.window.KeyboardEvent('keydown', { code: 'Period', altKey: true, bubbles: true, cancelable: true }));
  // Loaded hidden: the footer says so, the red warning is up, and the panel is closed because a hidden dot cannot open it.
  assert.equal(state.textContent, 'Hidden');
  assert.equal(toggle.textContent, 'Show dot');
  assert.equal(env.document.getElementById('nox-dot-warn').hidden, false);
  assert.equal(panel.hidden, true);

  hotkey();                               // show the dot
  assert.equal(dot.dataset.hidden, 'false');
  assert.equal(state.textContent, 'Shown');
  assert.equal(toggle.textContent, 'Hide dot');

  dot.click();                            // open the panel
  assert.equal(panel.hidden, false);
  hotkey();                               // hide via the hotkey: closes the panel
  assert.equal(dot.dataset.hidden, 'true');
  assert.equal(panel.hidden, true);
  assert.equal(state.textContent, 'Hidden');
  assert.equal(toggle.textContent, 'Show dot');
});

test('patches every known flag in direct, wrapped and GraphQL forms without changing value types', t => {
  const env = browser(t);
  const state = [];
  for (const [key, desired] of Object.entries(expectedFlags)) {
    for (const convert of [Boolean, String, Number]) {
      state.push({ [key]: convert(!desired) }, { [key]: { value: convert(!desired) } }, { feature: key, enabled: convert(!desired) });
    }
  }
  env.window.__INITIAL_STATE__ = state;
  let i = 0;
  for (const [key, desired] of Object.entries(expectedFlags)) {
    for (const convert of [Boolean, String, Number]) {
      assert.equal(state[i++][key], convert(desired));
      assert.equal(state[i++][key].value, convert(desired));
      assert.equal(state[i++].enabled, convert(desired));
    }
  }
  assert.equal(diagnostics(env).changed[FLAG], 9);
  assert.deepEqual(diagnostics(env).observed, { initialStateObject: true, knownFlags: true });
});

test('preserves and patches state that existed before injection', t => {
  const state = { [FLAG]: true };
  const env = browser(t, w => { w.__INITIAL_STATE__ = state; });
  assert.equal(env.window.__INITIAL_STATE__, state);
  assert.equal(state[FLAG], false);
  assert.equal(diagnostics(env).gates.state, 1);
});

test('leaves a throwing existing state accessor intact and keeps other hooks available', t => {
  const getter = () => { throw new Error('capture failed'); };
  const env = browser(t, w => Object.defineProperty(w, '__INITIAL_STATE__', { configurable: true, get: getter }));
  assert.equal(Object.getOwnPropertyDescriptor(env.window, '__INITIAL_STATE__').get, getter);
  assert.equal(diagnostics(env).status, 'ERROR');
  assert.equal(env.window.JSON.parse(`{"${FLAG}":true}`)[FLAG], false);
});

test('handles 20,000 nested objects without truncation or stack overflow', t => {
  const env = browser(t);
  const root = {}; let leaf = root;
  for (let i = 0; i < 20000; i++) leaf = leaf.next = {};
  leaf[FLAG] = true;
  env.window.__INITIAL_STATE__ = root;
  assert.equal(leaf[FLAG], false);
  assert.equal(diagnostics(env).errors, 0);
});

test('handles cycles and shared nodes once per patch, then patches them again on a later update', t => {
  const env = browser(t);
  const shared = { [FLAG]: true };
  const root = { first: shared, second: shared }; root.self = root; shared.loop = root;
  env.window.__INITIAL_STATE__ = root;
  assert.equal(shared[FLAG], false);
  assert.equal(diagnostics(env).found[FLAG], 1);
  shared[FLAG] = true;
  env.window.__INITIAL_STATE__ = root;
  assert.equal(shared[FLAG], false);
  assert.equal(diagnostics(env).found[FLAG], 2);
});

test('preserves numeric and string birthdates and fills missing fields', t => {
  const env = browser(t);
  const state = [{ birthdate: { year: '2008', month: '9', day: '21' } }, { birthdate: { year: 2008 } }];
  env.window.__INITIAL_STATE__ = state;
  assert.deepEqual(state[0].birthdate, { year: '1990', month: '1', day: '1' });
  assert.deepEqual(state[1].birthdate, { year: 1990, month: 1, day: 1 });
  assert.deepEqual(diagnostics(env).birthdate, { seen: 2, changed: 6, failed: 0 });
});

test('records frozen properties, throwing getters and discarded writes without breaking sibling patches', t => {
  const env = browser(t);
  const frozen = Object.freeze({ [FLAG]: true });
  const throwing = Object.defineProperty({}, FLAG, { enumerable: true, get() { throw Error('blocked'); } });
  const discarded = Object.defineProperty({}, FLAG, { enumerable: true, get() { return true; }, set() {} });
  const healthy = { [FLAG]: true };
  env.window.__INITIAL_STATE__ = { frozen, throwing, discarded, healthy };
  assert.equal(healthy[FLAG], false);
  const stats = diagnostics(env);
  assert.equal(stats.failed[FLAG], 3);
  assert.equal(stats.changed[FLAG], 1);
  assert.equal(stats.status, 'DEGRADED');
});

test('skips DOM nodes, browser globals and throwing unrelated getters', t => {
  const env = browser(t);
  const element = env.document.createElement('section'); element[FLAG] = true;
  env.window[FLAG] = true;
  const good = { [FLAG]: true };
  const root = { element, global: env.window, doc: env.document, good,
    get unrelated() { throw Error('not readable'); } };
  env.window.__INITIAL_STATE__ = root;
  assert.equal(element[FLAG], true);
  assert.equal(env.window[FLAG], true);
  assert.equal(good[FLAG], false);
  assert.equal(diagnostics(env).errors, 0);
});

test('reports traversal failures, continues siblings and recovers only after a relevant successful patch', t => {
  const env = browser(t);
  const broken = new Proxy({}, { ownKeys() { throw Error('no keys'); } });
  const healthy = { [FLAG]: true };
  env.window.__INITIAL_STATE__ = { broken, healthy };
  assert.equal(healthy[FLAG], false);
  assert.equal(diagnostics(env).status, 'ERROR');
  env.window.JSON.parse('{"unrelated":1}');
  env.window.Object.assign({}, { unrelated: true });
  env.window.__INITIAL_STATE__ = undefined;
  assert.equal(diagnostics(env).status, 'ERROR');
  env.window.JSON.parse(`{"${FLAG}":true}`);
  assert.equal(diagnostics(env).status, 'ACTIVE');
  assert.equal(diagnostics(env).errors, 1);
});

test('a revoked proxy does not prevent a later sibling from being patched', t => {
  const env = browser(t);
  const { proxy, revoke } = Proxy.revocable({}, {}); revoke();
  const healthy = { [FLAG]: true };
  env.window.__INITIAL_STATE__ = { proxy, healthy };
  assert.equal(healthy[FLAG], false);
  assert.equal(diagnostics(env).status, 'ERROR');
});

test('Object.assign preserves class, array, custom-prototype, null-prototype and cross-realm targets', t => {
  const env = browser(t);
  const targets = env.window.eval('[new (class State {})(), [], Object.create({ marker: 1 }), Object.create(null), {}]');
  targets.push({}); // A plain object from another realm must work too.
  for (const target of targets) {
    const symbol = Symbol('native property');
    const source = { featureSwitch: { [FLAG]: true }, [symbol]: 42 };
    const result = env.window.Object.assign(target, { earlier: 1 }, source, { later: 2 });
    assert.equal(result, target);
    assert.equal(result.featureSwitch[FLAG], false);
    assert.equal(result[symbol], 42);
    assert.equal(result.earlier, 1);
    assert.equal(result.later, 2);
  }
  assert.equal(diagnostics(env).gates.assign, targets.length);
});

test('Object.assign retains native errors and avoids traversing unrelated objects', t => {
  const env = browser(t);
  assert.throws(() => env.window.Object.assign(null, {}), { name: 'TypeError' });
  assert.throws(() => env.window.Object.assign(Object.freeze({ x: 0 }), { x: 1 }), { name: 'TypeError' });
  const object = { nested: { [FLAG]: true } };
  assert.equal(env.window.Object.assign(object, { x: 1 }), object);
  assert.equal(object.nested[FLAG], true);
  assert.equal(diagnostics(env).gates.assign, 0);
});

test('JSON.parse retains reviver behavior and native syntax errors', t => {
  const env = browser(t);
  let receiver;
  const parsed = env.window.JSON.parse(`{"${FLAG}":true,"n":2}`, function(key, value) {
    if (key === 'n') { receiver = this; return value * 3; }
    return value;
  });
  assert.equal(parsed[FLAG], false);
  assert.equal(parsed.n, 6);
  assert.equal(receiver, parsed);
  assert.throws(() => env.window.JSON.parse('{'), { name: 'SyntaxError' });
  assert.equal(env.window.JSON.parse('42'), 42);
  assert.equal(diagnostics(env).gates.parse, 1);
});

test('JSON.parse patches flags beyond the proposed PR depth cutoff', t => {
  const env = browser(t);
  const parsed = env.window.JSON.parse('{"next":'.repeat(100) + `{"${FLAG}":true}` + '}'.repeat(100));
  let leaf = parsed; for (let i = 0; i < 100; i++) leaf = leaf.next;
  assert.equal(leaf[FLAG], false);
  assert.equal(diagnostics(env).errors, 0);
});

test('Response.json patches native parsed data without relying on the page JSON.parse hook', async t => {
  const env = browser(t);
  const response = new env.window.Response(`{"data":{"${FLAG}":true}}`);
  const parsed = await response.json();
  assert.equal(parsed.data[FLAG], false);
  assert.equal(response.bodyUsed, true);
  assert.equal(diagnostics(env).gates.json, 1);
  assert.equal(diagnostics(env).gates.parse, 0);
  await assert.rejects(response.json(), { name: 'TypeError' });
});

test('Response.json preserves parsing failures, invalid receivers and unrelated payloads', async t => {
  const env = browser(t);
  await assert.rejects(new env.window.Response('{').json(), { name: 'SyntaxError' });
  await assert.rejects(env.window.Response.prototype.json.call({}), { name: 'TypeError' });
  assert.deepEqual(await new env.window.Response('{"n":1}').json(), { n: 1 });
  assert.equal(diagnostics(env).gates.json, 0);
});

test('Response.json recognizes feature-array flag values, including at the root', async t => {
  const env = browser(t);
  for (const data of [{ feature: FLAG, enabled: true }, { data: [{ feature: FLAG, enabled: 'true' }] }]) {
    const parsed = await new env.window.Response(JSON.stringify(data)).json();
    const entry = parsed.data ? parsed.data[0] : parsed;
    assert.equal(entry.enabled, typeof data.enabled === 'boolean' ? false : 'false');
  }
  assert.equal(diagnostics(env).gates.json, 2);
});

test('prototype property names never count as feature flags or get overwritten', async t => {
  const env = browser(t);
  const entries = ['constructor', 'toString', '__proto__', 'hasOwnProperty'].map(feature => ({ feature, enabled: true }));
  env.window.__INITIAL_STATE__ = entries;
  for (const entry of entries) assert.equal(entry.enabled, true);
  await new env.window.Response('{"constructor":{},"toString":1}').json();
  assert.equal(diagnostics(env).gates.json, 0);
  assert.deepEqual(Object.keys(diagnostics(env).found).sort(), Object.keys(expectedFlags).sort());
});

test('response pre-scan revisits a shared object when reached by a shorter route', async t => {
  const env = browser(t, w => {
    w.Response = class { constructor(data) { this.data = data; } json() { return Promise.resolve(this.data); } };
  });
  const shared = { nested: { [FLAG]: true } };
  const root = { long: { a: { b: { c: { shared } } } }, short: shared };
  root.self = root;
  await new env.window.Response(root).json();
  assert.equal(shared.nested[FLAG], false);
  assert.equal(diagnostics(env).gates.json, 1);
});

test('response pre-scan retains its documented depth-five boundary', async t => {
  const env = browser(t);
  for (const depth of [5, 6]) {
    const root = {}; let leaf = root;
    for (let i = 0; i < depth; i++) leaf = leaf.next = {};
    leaf[FLAG] = true;
    let parsed = await new env.window.Response(JSON.stringify(root)).json();
    for (let i = 0; i < depth; i++) parsed = parsed.next;
    assert.equal(parsed[FLAG], depth === 6);
  }
  assert.equal(diagnostics(env).gates.json, 1);
});

test('hooks retain native function names and arities without patching Function.prototype', t => {
  let originalToString, lengths;
  const env = browser(t, w => {
    originalToString = w.Function.prototype.toString;
    lengths = [w.Object.assign.length, w.JSON.parse.length, w.Response.prototype.json.length];
  });
  const functions = [env.window.Object.assign, env.window.JSON.parse, env.window.Response.prototype.json];
  assert.deepEqual(functions.map(fn => fn.name), ['assign', 'parse', 'json']);
  assert.deepEqual(functions.map(fn => fn.length), lengths);
  assert.equal(env.window.Function.prototype.toString, originalToString);
  assert.equal(functions.some(fn => Object.hasOwn(fn, 'toString')), false);
});

test('hooks install before the body exists and the indicator waits for a body', async t => {
  const env = browser(t, w => { w.document.body.remove(); });
  assert.equal(env.document.getElementById('nox-indicator'), null);
  assert.equal(env.window.JSON.parse(`{"${FLAG}":true}`)[FLAG], false);
  env.document.head.appendChild(env.document.createElement('meta'));
  await settle();
  assert.equal(env.document.getElementById('nox-indicator'), null);
  const body = env.document.createElement('body'); env.document.documentElement.appendChild(body);
  await settle();
  assert.equal(env.document.getElementById('nox-indicator').parentNode, body);
  assert.equal(env.document.getElementById('nox-indicator-style').parentNode, env.document.head);
});

test('document-start works even when html has not been created yet', async t => {
  const env = browser(t, w => { w.document.documentElement.remove(); });
  assert.equal(env.document.getElementById('nox-indicator'), null);
  const html = env.document.createElement('html'); env.document.appendChild(html);
  html.appendChild(env.document.createElement('head'));
  await settle();
  assert.equal(env.document.getElementById('nox-indicator'), null);
  html.appendChild(env.document.createElement('body'));
  await settle();
  assert.equal(env.document.getElementById('nox-indicator').parentNode, env.document.body);
});

test('restores independently removed indicator and stylesheet without creating duplicates', async t => {
  const env = browser(t);
  env.document.getElementById('nox-indicator').remove();
  await settle();
  assert.equal(env.document.querySelectorAll('#nox-indicator').length, 1);
  env.document.getElementById('nox-indicator-style').remove();
  await settle();
  assert.equal(env.document.querySelectorAll('#nox-indicator-style').length, 1);
  assert.equal(env.document.getElementById('nox-indicator-style').textContent.includes('position:fixed'), true);
  env.document.dispatchEvent(new env.window.Event('DOMContentLoaded'));
  await settle();
  assert.equal(env.document.querySelectorAll('#nox-indicator').length, 1);
  assert.equal(env.document.querySelectorAll('#nox-indicator-style').length, 1);
});

test('recovers from body, head and whole-root replacement', async t => {
  const env = browser(t);
  for (const tag of ['body', 'head']) {
    const fresh = env.document.createElement(tag);
    env.document[tag].replaceWith(fresh);
    await settle();
    assert.equal(env.document.getElementById('nox-indicator').parentNode, env.document.body);
    assert.equal(env.document.getElementById('nox-indicator-style').parentNode, env.document.head);
  }
  const root = env.document.createElement('html'); root.innerHTML = '<head></head><body></body>';
  env.document.documentElement.replaceWith(root);
  await settle();
  assert.equal(env.document.getElementById('nox-indicator').parentNode, env.document.body);
  assert.equal(env.document.getElementById('nox-indicator-style').parentNode, env.document.head);
});

test('moves styles out of the fallback body when a head becomes available', async t => {
  const env = browser(t, w => { w.document.head.remove(); });
  assert.equal(env.document.getElementById('nox-indicator-style').parentNode, env.document.body);
  const head = env.document.createElement('head'); env.document.documentElement.prepend(head);
  await settle();
  assert.equal(env.document.getElementById('nox-indicator-style').parentNode, head);
});

test('visibility preference and health survive remounting; only the exact hotkey toggles', async t => {
  const env = browser(t, w => w.localStorage.setItem('nox-indicator-hidden', '1'));
  const hotkey = options => env.document.dispatchEvent(new env.window.KeyboardEvent('keydown', {
    code: 'Period', altKey: true, bubbles: true, cancelable: true, ...options
  }));
  assert.equal(env.document.getElementById('nox-indicator').dataset.hidden, 'true');
  hotkey({ ctrlKey: true });
  assert.equal(env.document.getElementById('nox-indicator').dataset.hidden, 'true');
  assert.equal(hotkey({}), false);
  assert.equal(env.window.localStorage.getItem('nox-indicator-hidden'), '0');
  env.window.__INITIAL_STATE__ = new Proxy({}, { ownKeys() { throw Error('broken'); } });
  env.document.getElementById('nox-indicator').remove();
  await settle();
  const dot = env.document.getElementById('nox-indicator');
  assert.equal(dot.dataset.hidden, 'false');
  assert.equal(dot.dataset.state, 'err');
  assert.equal(diagnostics(env).status, 'ERROR');
});

test('blocked localStorage does not prevent hooks or the hotkey from working', t => {
  const env = browser(t, w => Object.defineProperty(w, 'localStorage', { get() { throw Error('denied'); } }));
  env.document.dispatchEvent(new env.window.KeyboardEvent('keydown', { code: 'Period', altKey: true }));
  assert.equal(env.document.getElementById('nox-indicator').dataset.hidden, 'true');
  assert.equal(env.window.JSON.parse(`{"${FLAG}":true}`)[FLAG], false);
});

test('busy timeline changes do not cause observer churn or duplicate indicators', async t => {
  let callbacks = 0;
  const env = browser(t, w => {
    const NativeObserver = w.MutationObserver;
    w.MutationObserver = class extends NativeObserver {
      constructor(callback) { super((...args) => { callbacks++; callback(...args); }); }
    };
  });
  await settle();
  const before = callbacks;
  const main = env.document.querySelector('main');
  for (let i = 0; i < 1000; i++) main.appendChild(env.document.createElement('article'));
  await settle();
  assert.equal(callbacks, before);
  assert.equal(env.document.querySelectorAll('#nox-indicator').length, 1);
});

// ---- XMLHttpRequest.response --------------------------------------------------
// X issues GraphQL over XMLHttpRequest. A call made with responseType 'json' is
// parsed by the browser, so it reaches neither JSON.parse nor Response.json.
function mockXhr(w) {
  w.XMLHttpRequest = class {
    constructor() { this.held = null; this.responseURL = ''; }
    get response() { return this.held; }
  };
}
const xhrResponse = (w, held, url) => { const x = new w.XMLHttpRequest(); x.responseURL = url; x.held = held; return x.response; };
const deepMediaOf = value => value.data.timeline.instructions[0].entries[0].content.itemContent.tweet_results.result.legacy.extended_entities.media[0];
// A console row by its label, through a JSON round trip: the script's objects
// come from the jsdom realm and would not compare strictly equal to ours.
const lastRow = (env, label) => {
  env.document.getElementById('nox-indicator').click();
  const row = env.logs.findLast(entry => entry[0] === label);
  return row && plain(row[1]);
};
const RELATED = 'related keys (kept across loads; NOT verified flags):';
// One new child of the body: the indicator watcher's callback runs, and with
// it the __INITIAL_STATE__ re-check.
const poke = async env => { env.document.body.appendChild(env.document.createElement('div')); await settle(); };

test('XMLHttpRequest.response is patched when the browser parsed it, through neither JSON.parse nor Response.json', t => {
  const env = browser(t, mockXhr);
  const flagged = { data: { tweet: { legacy: { [FLAG]: true } } } };
  assert.equal(xhrResponse(env.window, flagged, xApi).data.tweet.legacy[FLAG], false);
  assert.equal(xhrResponse(env.window, 'plain text', xApi), 'plain text');   // text responses pass straight through
  assert.equal('sensitive_media_warning' in deepMediaOf(xhrResponse(env.window, deepMedia(photo()), xApi)), false);
  assert.equal('sensitive_media_warning' in deepMediaOf(xhrResponse(env.window, deepMedia(photo()), 'https://cdn.example.com/other.json')), true);
  assert.deepEqual(diagnostics(env).gates, { state: 0, assign: 0, parse: 0, json: 0, xhr: 1 });
});

test('looks inside Map and Set values, which have no enumerable keys of their own', t => {
  const env = browser(t, mockXhr), w = env.window;
  const inMap = { [FLAG]: true }, inSet = { [FLAG]: true }, assigned = { [FLAG]: true }, responded = { [FLAG]: true };
  w.__INITIAL_STATE__ = { store: new w.Map([['k', { nested: inMap }]]) };
  w.__INITIAL_STATE__ = new w.Set([{ nested: inSet }]);
  w.Object.assign({ entities: {} }, { entities: { users: new w.Map([['u', assigned]]) } });
  xhrResponse(w, new w.Map([['k', { nested: responded }]]), xApi);   // the pre-scan looks inside too
  assert.deepEqual([inMap[FLAG], inSet[FLAG], assigned[FLAG], responded[FLAG]], [false, false, false, false]);
  assert.equal(diagnostics(env).gates.xhr, 1);
  assert.equal(diagnostics(env).errors, 0);
});

test('a full walk is cut off at its node budget, and the cut is counted instead of passing as a complete patch', t => {
  const env = browser(t);
  const leaves = Array.from({ length: 200010 }, () => ({}));
  const beyond = leaves[leaves.length - 1] = { [FLAG]: true };
  env.window.__INITIAL_STATE__ = { list: leaves };
  assert.equal(beyond[FLAG], true);
  assert.deepEqual(lastRow(env, 'walks over budget:'), { media: 0, full: 1 });
  assert.equal(diagnostics(env).found[FLAG], 0);
  assert.equal(diagnostics(env).status, 'DEGRADED');
  const perf = lastRow(env, 'walk performance:').full;
  assert.equal(perf.budgetStops, 1);
  assert.equal(perf.nodes, 200000);
});

test('the media-only sweep keeps its own budget, and is counted the same way', async t => {
  const env = browser(t, w => {
    w.Response = class { constructor(data) { this.data = data; } json() { return Promise.resolve(this.data); } };
  });
  const response = new env.window.Response({ pad: Array.from({ length: 50002 }, () => ({})), post: deepMedia(photo()) });
  Object.defineProperty(response, 'url', { value: xApi });
  await response.json();
  assert.equal('sensitive_media_warning' in deepMediaOf(response.data.post), true);   // never reached before the cut
  assert.deepEqual(lastRow(env, 'walks over budget:'), { media: 1, full: 0 });
  assert.equal(diagnostics(env).status, 'DEGRADED');
  const perf = lastRow(env, 'walk performance:').media;
  assert.equal(perf.budgetStops, 1);
  assert.equal(perf.nodes, 50000);
});

test('puts the __INITIAL_STATE__ accessor back when page code replaces or deletes it, patching what the replacement holds', async t => {
  const env = browser(t), w = env.window;
  w.__INITIAL_STATE__ = { unrelated: true };
  const replaced = { [FLAG]: true };
  Object.defineProperty(w, '__INITIAL_STATE__', { value: replaced, writable: true, configurable: true, enumerable: true });
  assert.equal(replaced[FLAG], true);                 // the accessor is gone, so nothing patched it
  await poke(env);
  assert.equal(replaced[FLAG], false);                // taken as the state and patched when the watcher next ran
  const later = { [FLAG]: true };
  w.__INITIAL_STATE__ = later;
  assert.equal(later[FLAG], false);                   // and the setter is back
  delete w.__INITIAL_STATE__;
  await poke(env);
  assert.equal(Object.hasOwn(w, '__INITIAL_STATE__'), true);
  assert.equal(w.__INITIAL_STATE__, later);           // the state it held was kept
  assert.equal(diagnostics(env).status, 'ACTIVE');
  assert.equal(diagnostics(env).gates.state, 3);
});

test('leaves a replacement state accessor alone when its value cannot be read, and reports it once', async t => {
  const env = browser(t), w = env.window;
  const getter = () => { throw new Error('unreadable'); };
  Object.defineProperty(w, '__INITIAL_STATE__', { configurable: true, get: getter });
  await poke(env);
  await poke(env);
  assert.equal(Object.getOwnPropertyDescriptor(w, '__INITIAL_STATE__').get, getter);
  assert.equal(diagnostics(env).status, 'ERROR');
  assert.equal(diagnostics(env).errors, 1);
});

test('reports a replacement that can never be taken back once, then stops trying', async t => {
  const env = browser(t), w = env.window;
  Object.defineProperty(w, '__INITIAL_STATE__', { value: {}, configurable: false, enumerable: true });
  await poke(env);
  await poke(env);
  assert.equal(Object.getOwnPropertyDescriptor(w, '__INITIAL_STATE__').configurable, false);
  assert.equal(diagnostics(env).errors, 1);
});

test('keeps related-key names across loads, and never the values shown beside them', t => {
  const first = browser(t);
  first.window.JSON.parse(JSON.stringify({ birthdate: { year: 2008 }, birth_date: 'x', some_new_age_key: 'y' }));
  const stored = first.window.localStorage.getItem('nox-related-keys-v1');
  assert.deepEqual(JSON.parse(stored), ['birth_date', 'some_new_age_key']);
  assert.equal(stored.includes('2008'), false);

  const second = browser(t, w => w.localStorage.setItem('nox-related-keys-v1', stored));
  assert.deepEqual(lastRow(second, RELATED), ['birth_date', 'some_new_age_key']);   // listed before anything was scanned

  const blocked = browser(t, w => Object.defineProperty(w, 'localStorage', { get() { throw Error('denied'); } }));
  blocked.window.JSON.parse(JSON.stringify({ birthdate: {}, some_new_age_key: 'y' }));
  assert.deepEqual(lastRow(blocked, RELATED), ['some_new_age_key']);                // this load's list still shows
  assert.equal(diagnostics(blocked).status, 'ACTIVE');
});

test('keeps the newest related keys when the list is full, so a later rename still gets in', t => {
  const env = browser(t);
  const payload = { birthdate: {} };
  for (let i = 0; i < 205; i++) payload['age_probe_' + i] = i;
  env.window.JSON.parse(JSON.stringify(payload));
  const keys = JSON.parse(env.window.localStorage.getItem('nox-related-keys-v1'));
  assert.equal(keys.length, 200);
  assert.deepEqual([keys[0], keys[199]], ['age_probe_5', 'age_probe_204']);
});

// ---- 2.5.3: health, privacy and bounded performance measurements ------------
test('health moves from waiting to active, degraded and error, with independent recovery', async t => {
  const env = browser(t), w = env.window;
  const dot = () => env.document.getElementById('nox-indicator');
  const state = (value, label) => {
    assert.equal(dot().dataset.state, value);
    assert.equal(diagnostics(env).status, label);
    assert.match(dot().getAttribute('aria-label'), new RegExp(label, 'i'));
  };
  state('waiting', 'WAITING');
  w.__INITIAL_STATE__ = { unrelated: true };
  state('waiting', 'WAITING');
  w.__INITIAL_STATE__ = { [FLAG]: false }; // already at desired value
  state('ok', 'ACTIVE');
  w.__INITIAL_STATE__ = Object.freeze({ [FLAG]: true });
  state('warn', 'DEGRADED');
  w.__INITIAL_STATE__ = { unrelated: true };
  dot().remove();
  await settle();
  state('warn', 'DEGRADED');
  w.__INITIAL_STATE__ = new Proxy({}, { ownKeys() { throw Error('walk failed'); } });
  state('err', 'ERROR');
  w.__INITIAL_STATE__ = { unrelated: true };
  state('err', 'ERROR');
  w.__INITIAL_STATE__ = { [FLAG]: false };
  state('ok', 'ACTIVE');
  const history = diagnostics(env);
  assert.equal(history.failed[FLAG], 1);
  assert.equal(history.errors, 1);
});

test('copy diagnostics exports only the approved numeric fields, version and health', async t => {
  let copied;
  const env = accountBrowser(t, w => {
    Object.defineProperty(w.navigator, 'clipboard', { value: { writeText: async s => { copied = s; } } });
    w.GM_info = { script: { version: 'https://private.example/secret' } };
  });
  env.window.__INITIAL_STATE__ = { [FLAG]: false, private_age_key: 'secret-value' };
  env.window.__INITIAL_STATE__ = new Proxy({}, { ownKeys() { throw Error('secret-error'); } });
  env.document.getElementById('nox-indicator').click();
  env.document.getElementById('nox-copy-diagnostics').click();
  await settle();
  const report = JSON.parse(copied);
  assert.deepEqual(Object.keys(report).sort(), ['version', 'status', 'errors', 'writeFailures', 'walksOverBudget',
    'mediaWarningsRemoved', 'contentBlurCleared', 'quoteRequests', 'quotesSeen', 'quotesShown', 'quotesUnavailable',
    'quoteFailures', 'walks', 'slowWalks', 'maxWalkMs'].sort());
  assert.equal(report.status, 'ERROR');
  assert.equal(report.version, 'unknown');
  for (const [key, value] of Object.entries(report)) {
    if (!['version', 'status'].includes(key)) assert.ok(Number.isFinite(value), key);
  }
  assert.equal(report.errors, 1);
  assert.doesNotMatch(copied, /private|secret|10001|twid|https?:/i);
  assert.equal(env.logs.flat().includes('secret-value'), false);
});

test('a denied clipboard leaves a selectable local diagnostic summary', async t => {
  const env = browser(t, w => {
    Object.defineProperty(w.navigator, 'clipboard', { value: { writeText: async () => { throw Error('denied'); } } });
  });
  env.document.getElementById('nox-indicator').click();
  env.document.getElementById('nox-copy-diagnostics').click();
  await settle();
  const area = env.document.getElementById('nox-report');
  assert.ok(area.readOnly && !area.hidden);
  assert.equal(JSON.parse(area.value).status, 'WAITING');
  assert.equal(area.selectionEnd - area.selectionStart, area.value.length);
});

test('performance snapshots count distinct objects and slow walks without retaining live counters', t => {
  const env = browser(t), w = env.window;
  const times = [10, 60, 80, 82.125, 100, 99];
  Object.defineProperty(w.performance, 'now', { value: () => times.shift() });
  const shared = {}, root = { a: shared, b: shared };
  root.self = root;
  w.__INITIAL_STATE__ = root;
  const first = lastRow(env, 'walk performance:');
  const original = env.logs.findLast(r => r[0] === 'walk performance:')[1];
  assert.deepEqual(first.full, { walks: 1, nodes: 2, totalMs: 50, lastMs: 50, maxMs: 50, slowWalks: 1, budgetStops: 0 });
  assert.equal(first.media.walks, 0);
  w.__INITIAL_STATE__ = {};
  w.__INITIAL_STATE__ = {};
  const latest = lastRow(env, 'walk performance:');
  assert.deepEqual(latest.full, { walks: 3, nodes: 4, totalMs: 52.13, lastMs: 0, maxMs: 50, slowWalks: 1, budgetStops: 0 });
  assert.deepEqual(plain(original), first);
});

test('an inaccessible performance clock does not disrupt page processing', t => {
  const env = browser(t);
  Object.defineProperty(env.window.performance, 'now', { value() { throw Error('disabled'); } });
  env.window.__INITIAL_STATE__ = { [FLAG]: false };
  assert.equal(lastRow(env, 'walk performance:').full.totalMs, 0);
  assert.equal(diagnostics(env).status, 'ACTIVE');
});

// Drive only the page's timeouts, leaving native Promise and MutationObserver
// scheduling intact. Test the real page caps without waiting 30 seconds.
function simulateTime(w) {
  const pending = new Map();
  let now = Date.now(), seq = 0;
  w.Date.now = () => now;
  w.setTimeout = (fn, ms, ...args) => {
    const id = ++seq;
    pending.set(id, { at: now + (ms || 0), fn: () => fn(...args) });
    return id;
  };
  w.clearTimeout = id => pending.delete(id);
  return async ms => {
    await settle();
    const until = now + ms;
    for (let steps = 0; ; steps++) {
      const next = [...pending].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > until) break;
      assert.ok(steps < 1500, 'timer loop did not settle');
      pending.delete(next[0]);
      now = next[1].at;
      next[1].fn();
      await settle();
    }
    now = until;
  };
}

function cachedQuote(id = XQ_QUOTED) {
  const v = quotedTweetPayload().data.tweetResult.result.tweet;
  v.rest_id = id;
  return { t: Date.now() - 1000, v };
}

test('unknown account uses memory only and legacy unscoped cards are discarded', async t => {
  let advance;
  const env = browser(t, w => {
    advance = simulateTime(w);
    mockFetch(w);
    w.localStorage.setItem('nox-xq-cache-v3', JSON.stringify({ [XQ_QUOTED]: cachedQuote() }));
  });
  const storage = env.window.localStorage;
  assert.equal(storage.getItem('nox-xq-cache-v3'), null);
  await seedTemplate(env.window);
  env.window.__INITIAL_STATE__ = omittedQuotePayload();
  const article = renderQuotedArticle(env);
  await advance(1000);
  assert.ok(article.querySelector('.nox-quoted'));
  assert.equal(diagnostics(env).xq.requests, 1);
  assert.equal(Object.keys(storage).some(k => k.startsWith('nox-xq-cache')), false);
});

test('another account cannot restore a cached quote, and expired or corrupt cards are pruned', async t => {
  let advance;
  const env = accountBrowser(t, w => {
    advance = simulateTime(w);
    w.localStorage.setItem('nox-xq-cache-v4:20002', JSON.stringify({ [XQ_QUOTED]: cachedQuote() }));
    w.localStorage.setItem(ACCOUNT_CACHE, JSON.stringify({
      3: cachedQuote('3'), 4: null, 5: { ...cachedQuote('5'), t: Date.now() - 86401000 },
      6: cachedQuote('7'), 8: { ...cachedQuote('8'), t: Date.now() + 100000 }
    }));
  });
  env.window.__INITIAL_STATE__ = omittedQuotePayload();
  const article = renderQuotedArticle(env);
  await advance(1000);
  assert.equal(article.querySelector('.nox-quoted'), null);
  assert.equal(env.window.localStorage.getItem('nox-xq-cache-v4:20002'), null);
  assert.deepEqual(Object.keys(JSON.parse(env.window.localStorage.getItem(ACCOUNT_CACHE))), ['3']);
});

test('account change removes rendered cards and rejects late replies even if fetch ignores abort', async t => {
  let advance, finish, signal;
  const env = accountBrowser(t, w => {
    advance = simulateTime(w);
    w.fetch = async (url, init) => {
      if (!init || init.credentials !== 'include') return new w.Response('{}');
      signal = init.signal;
      return new Promise(resolve => { finish = () => resolve(new w.Response(JSON.stringify(quotedTweetPayload()))); });
    };
    w.localStorage.setItem(ACCOUNT_CACHE, JSON.stringify({ '777': cachedQuote('777') }));
  });
  const w = env.window;
  await seedTemplate(w);
  w.__INITIAL_STATE__ = [omittedQuotePayload(), { rest_id: '888', legacy: { quoted_status_id_str: '777' } }];
  const late = renderQuotedArticle(env);
  const ready = renderQuotedArticle(env);
  ready.querySelector('a').href = '/p/status/888';
  await advance(500);
  assert.ok(ready.querySelector('.nox-quoted'));
  assert.ok(signal);
  setAccount(w, '20002');
  w.dispatchEvent(new w.Event('focus'));
  await advance(500);
  assert.equal(ready.querySelector('.nox-quoted'), null);
  assert.equal(signal.aborted, true);
  finish();
  await advance(1000);
  assert.equal(late.querySelector('.nox-quoted'), null);
  assert.doesNotMatch(late.textContent, /Loading/);
  assert.equal(w.localStorage.getItem(ACCOUNT_CACHE), null);
  assert.equal(w.localStorage.getItem('nox-xq-cache-v4:20002'), null);
});

test('unsafe URLs, userinfo, ports, path lookalikes and duplicate variables never become templates', async t => {
  const suffix = '/i/api/graphql/TEST/TweetResultByRestId?variables=%7B%7D';
  const env = browser(t, w => {
    w.localStorage.setItem('nox-xq-template', 'https://example.org' + suffix);
    w.localStorage.setItem('nox-xq-template-detail', 'https://x.com' + suffix);
    w.fetch = async () => new w.Response('{}');
  });
  for (const url of ['https://x.com.example.org' + suffix, 'https://x.com:9443' + suffix,
    'http://x.com' + suffix, 'https://user@x.com' + suffix, 'https://x.com/?path=' + suffix,
    'https://x.com' + suffix.replace('Id?', 'Id.extra?'), 'https://x.com' + suffix + '&variables=%7B%7D',
    'https://x.com' + suffix.replace('%7B%7D', 'null'), 'https://x.com' + suffix.replace('%7B%7D', '[]')]) {
    await env.window.fetch(url);
  }
  await env.window.fetch('https://x.com' + suffix, { method: 'POST' });
  assert.equal(env.window.localStorage.getItem('nox-xq-template'), null);
  assert.equal(env.window.localStorage.getItem('nox-xq-template-detail'), null);
  assert.equal(diagnostics(env).xq.templateSeen, false);
});

test('saved templates keep supported options and omit original post ID, URL extras and headers', async t => {
  const env = browser(t, w => { mockFetch(w); });
  const params = new URLSearchParams({
    variables: JSON.stringify({ tweetId: '1234567890', withCommunity: true }),
    features: '{"enabled":false}', fieldToggles: '{"a":true}', tracking: 'private-query'
  });
  await env.window.fetch('/i/api/graphql/QID_1-2/TweetResultByRestId?' + params + '#private-fragment',
    { headers: { authorization: 'private-token', 'x-csrf-token': 'private-csrf' } });
  const raw = env.window.localStorage.getItem('nox-xq-template');
  assert.ok(raw);
  assert.doesNotMatch(decodeURIComponent(raw), /private|1234567890|tweetId/);
  const saved = new URL(raw);
  assert.deepEqual(JSON.parse(saved.searchParams.get('variables')), { withCommunity: true });
  assert.deepEqual(JSON.parse(saved.searchParams.get('features')), { enabled: false });
  assert.deepEqual(JSON.parse(saved.searchParams.get('fieldToggles')), { a: true });
});

test('unsafe links in cached cards are inert and avatars cannot point at third-party hosts', async t => {
  let advance;
  const env = accountBrowser(t, w => {
    advance = simulateTime(w);
    const entry = cachedQuote(), user = entry.v.core.user_results.result;
    user.avatar.image_url = 'https://example.org/avatar';
    user.core.screen_name = '/example.org';
    entry.v.legacy.full_text = 'text';
    entry.v.legacy.entities = { urls: [{ indices: [0, 4], display_url: 'text', expanded_url: 'javascript:void(0)' }] };
    w.localStorage.setItem(ACCOUNT_CACHE, JSON.stringify({ [XQ_QUOTED]: entry }));
  });
  env.window.__INITIAL_STATE__ = omittedQuotePayload();
  const article = renderQuotedArticle(env);
  await advance(600);
  const card = article.querySelector('.nox-quoted');
  assert.ok(card);
  assert.equal(card.querySelector('.nqx-text').textContent, 'text');
  assert.equal(card.querySelector('.nqx-text a, .nqx-avatar'), null);
  for (const link of card.querySelectorAll('a')) assert.equal(link.origin, 'https://x.com');
});

test('a fallback 429 stops both queries and keeps the degraded indicator through unrelated success', async t => {
  let advance;
  const calls = [];
  const env = browser(t, w => {
    advance = simulateTime(w);
    w.fetch = async (url, init) => {
      if (!init || init.credentials !== 'include') return new w.Response('{}');
      calls.push({ url, at: w.Date.now(), redirect: init.redirect });
      return new w.Response('{}', { status: url.includes('TweetDetail') ? 429 : 200 });
    };
  });
  const w = env.window;
  await seedTemplate(w);
  await seedDetailTemplate(w);
  w.__INITIAL_STATE__ = omittedQuotePayload();
  const first = renderQuotedArticle(env);
  await advance(1000);
  const next = renderQuotedArticle(env);
  next.querySelector('a').href = '/p/status/222';
  w.__INITIAL_STATE__ = { rest_id: '222', legacy: { quoted_status_id_str: '999' } };
  w.__INITIAL_STATE__ = { [FLAG]: false };
  await advance(1500);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.redirect === 'error'));
  assert.ok(calls[1].at - calls[0].at >= 200);
  const d = diagnostics(env);
  assert.equal(d.xq.stopped, true);
  assert.equal(d.xq.lastError.status, 429);
  assert.equal(d.xq.failed, 1);
  assert.equal(d.xq.gone, 0);
  assert.equal(d.status, 'DEGRADED');
  assert.equal(env.document.getElementById('nox-indicator').dataset.state, 'warn');
  for (const article of [first, next]) assert.match(article.textContent, /This post is unavailable/);
});

test('the shared limit counts actual requests, including fallbacks, with no permanently loading notices', async t => {
  let advance;
  const calls = [];
  const env = browser(t, w => {
    advance = simulateTime(w);
    w.fetch = async (url, init) => {
      if (init && init.credentials === 'include') calls.push({ url, at: w.Date.now() });
      return new w.Response('{}');
    };
  });
  await seedTemplate(env.window);
  await seedDetailTemplate(env.window);
  const posts = Array.from({ length: 35 }, (_, i) => {
    const id = String(200 + i);
    const article = renderQuotedArticle(env);
    article.querySelector('a').href = '/p/status/' + id;
    return { rest_id: id, legacy: { quoted_status_id_str: String(900 + i) } };
  });
  env.window.__INITIAL_STATE__ = posts;
  await advance(20000);
  assert.equal(calls.length, 60);
  assert.ok(calls.some(c => c.url.includes('TweetDetail')));
  assert.ok(calls.slice(1).every((c, i) => c.at - calls[i].at >= 200));
  const d = diagnostics(env);
  assert.equal(d.xq.requests, 60);
  assert.equal(d.xq.failed, 0);
  assert.equal(d.status, 'DEGRADED');
  assert.equal(env.document.querySelector('[data-nox-pending]'), null);
});

test('a request timeout aborts fetch, releases the slot and restores the notice', async t => {
  let advance, signal;
  const env = browser(t, w => {
    advance = simulateTime(w);
    w.fetch = async (url, init) => {
      if (!init || init.credentials !== 'include') return new w.Response('{}');
      signal = init.signal;
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    };
  });
  await seedTemplate(env.window);
  env.window.__INITIAL_STATE__ = omittedQuotePayload();
  const article = renderQuotedArticle(env);
  await advance(29000);
  assert.equal(signal.aborted, false);
  await advance(2000);
  assert.equal(signal.aborted, true);
  assert.match(article.textContent, /This post is unavailable/);
  const d = diagnostics(env);
  assert.equal(d.xq.requests, 1);
  assert.equal(d.xq.failed, 1);
  assert.equal(d.xq.lastError.detail, 'Request timed out');
  assert.equal(d.status, 'DEGRADED');
});

test('malformed responses stay out of diagnostics and a transient 5xx preserves the template', async t => {
  for (const status of [200, 503]) {
    let advance;
    const env = browser(t, w => {
      advance = simulateTime(w);
      w.fetch = async () => new w.Response('secret-body-should-not-be-logged', { status });
    });
    await seedTemplate(env.window);
    env.window.__INITIAL_STATE__ = omittedQuotePayload();
    renderQuotedArticle(env);
    await advance(1000);
    const d = diagnostics(env);
    assert.equal(d.xq.failed, 1);
    assert.equal(d.xq.lastError.detail, status === 200 ? 'Invalid JSON response' : 'HTTP 503');
    assert.ok(env.window.localStorage.getItem('nox-xq-template'));
    assert.doesNotMatch(JSON.stringify(env.logs), /secret-body/);
    assert.doesNotMatch(env.document.getElementById('nox-diagnostics').textContent, /secret-body/);
  }
});

test('disabling the resolver clears only quote card caches and leaves unrelated site data intact', t => {
  const env = accountBrowser(t, w => {
    w.localStorage.setItem('nox-experimental-quotes', '0');
    w.localStorage.setItem('nox-xq-cache-v3', '{}');
    w.localStorage.setItem(ACCOUNT_CACHE, JSON.stringify({ [XQ_QUOTED]: cachedQuote() }));
    w.localStorage.setItem('other-site-data', 'keep');
  });
  const storage = env.window.localStorage;
  assert.equal(storage.getItem(ACCOUNT_CACHE), null);
  assert.equal(storage.getItem('nox-xq-cache-v3'), null);
  assert.equal(storage.getItem('other-site-data'), 'keep');
  assert.equal(storage.getItem('nox-experimental-quotes'), '0');
});

test('without a readable account marker a changed session invalidates in-memory cards', async t => {
  let advance;
  const env = browser(t, w => {
    Object.defineProperty(w.document, 'cookie', { get() { throw Error('blocked'); } });
    advance = simulateTime(w);
    mockFetch(w);
  });
  const w = env.window;
  await seedTemplate(w);
  w.__INITIAL_STATE__ = omittedQuotePayload();
  const article = renderQuotedArticle(env);
  await advance(800);
  assert.ok(article.querySelector('.nox-quoted'));
  await w.fetch('https://x.com/i/api/graphql/OTHER/UserByScreenName?variables=%7B%7D', {
    headers: { authorization: 'Bearer BBBB', 'x-csrf-token': 'other-session' }
  });
  await advance(500);
  assert.equal(article.querySelector('.nox-quoted'), null);
  assert.match(article.textContent, /This post is unavailable/);
  assert.equal(Object.keys(w.localStorage).some(k => k.startsWith('nox-xq-cache')), false);
  assert.doesNotMatch(JSON.stringify(w.localStorage), /other-session|ct0value|Bearer/);
});

test('an XHR opened under an earlier account cannot reintroduce its request metadata after a switch', async t => {
  let advance, calls;
  const env = accountBrowser(t, w => {
    advance = simulateTime(w);
    calls = mockFetch(w);
    w.XMLHttpRequest = class { open() {} setRequestHeader() {} send() {} };
  });
  const w = env.window;
  const xhr = new w.XMLHttpRequest();
  xhr.open('GET', 'https://x.com/i/api/graphql/ABC/TweetResultByRestId?variables=%7B%7D');
  xhr.setRequestHeader('authorization', 'old');
  xhr.setRequestHeader('x-csrf-token', 'old-account-value');
  setAccount(w, '20002');
  xhr.send();
  w.__INITIAL_STATE__ = omittedQuotePayload();
  renderQuotedArticle(env);
  await advance(1000);
  assert.equal(calls.length, 0);
  assert.equal(w.localStorage.getItem('nox-xq-template'), null);
  assert.equal(diagnostics(env).xq.templateSeen, false);
});

test('an account switch closes a detached video menu and retires its player', async t => {
  let advance;
  const env = accountBrowser(t, w => {
    advance = simulateTime(w);
    mockFetch(w, { video: true });
  });
  const w = env.window;
  await seedTemplate(w);
  w.__INITIAL_STATE__ = omittedQuotePayload();
  const article = renderQuotedArticle(env);
  await advance(800);
  const video = article.querySelector('video');
  article.querySelector('[aria-label="Settings"]').click();
  assert.ok(env.document.querySelector('.nqx-pop.nqx-open'));
  w.document.cookie = 'twid=; max-age=0; path=/';
  env.document.dispatchEvent(new w.Event('visibilitychange'));
  await advance(400);
  assert.equal(env.document.querySelector('.nqx-pop.nqx-open'), null);
  assert.equal(video.hasAttribute('src'), false);
  assert.equal(article.querySelector('.nox-quoted'), null);
  assert.match(article.textContent, /This post is unavailable/);
});

test('metadata, fallback version and package manifests agree', () => {
  const pkg = require('../package.json'), lock = require('../package-lock.json');
  assert.equal(source.match(/^\/\/ @version\s+(\S+)$/m)[1], pkg.version);
  assert.equal(source.match(/let VERSION = '([^']+)'/)[1], pkg.version);
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
});

test('a quote without request metadata times out only after its article appears', async t => {
  let advance;
  const env = browser(t, w => { advance = simulateTime(w); });
  env.window.__INITIAL_STATE__ = omittedQuotePayload();
  await advance(60000);
  const article = renderQuotedArticle(env);
  await advance(1000);
  assert.equal(diagnostics(env).xq.failed, 0);
  await advance(31000);
  const d = diagnostics(env);
  assert.equal(d.xq.requests, 0);
  assert.equal(d.xq.failed, 1);
  assert.equal(d.xq.gone, 0);
  assert.equal(d.status, 'DEGRADED');
  assert.match(article.textContent, /This post is unavailable/);
});
