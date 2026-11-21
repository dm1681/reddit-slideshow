// Reddit Slideshow — background script

// --- Session state ---

let session = null;

// --- Redgifs API (resolve direct MP4 URLs) ---

let redgifsToken = null;
let redgifsTokenExpiry = 0;

// --- Surviving a service-worker restart (Chrome / Brave only) ---
//
// Firefox runs this file as a persistent MV2 background page, so the state
// above lives as long as the browser does. Chrome's MV3 service worker is
// stopped after ~30 s without an event — a viewer watching one long video
// came back to "No active session". So there the session and the redgifs
// token are mirrored to storage.session (memory-only, cleared when the browser
// closes) and read back when a restarted worker handles its first message.
//
// Firefox's manifest has no `storage` permission — adding one is a permission
// change on a listed AMO add-on — so there browser.storage is absent and all
// of this is a no-op.
const sessionStore = (browser.storage && browser.storage.session) || null;
let restorePromise = null;

// Once per worker. Every message waits on this before it is handled, so no
// handler reads or writes `session` ahead of the stored copy.
function restoreState() {
  if (!sessionStore) return null;
  if (!restorePromise) {
    restorePromise = sessionStore
      .get(["session", "redgifs"])
      .then((stored) => {
        if (session === null && stored.session) {
          // Nothing in flight survives a restart, so neither does its flag — a
          // stored `loading: true` would block every later refill.
          session = { ...stored.session, loading: false };
        }
        if (!redgifsToken && stored.redgifs) {
          redgifsToken = stored.redgifs.token;
          redgifsTokenExpiry = stored.redgifs.expiry;
        }
      })
      .catch((e) => {
        console.error("[reddit-slideshow] could not restore session:", e);
      });
  }
  return restorePromise;
}

// Called after every change to `session`. It writes whatever is current, so a
// late write can never store a session that has since been replaced.
function persistSession() {
  if (!sessionStore) return;
  const write = session ? sessionStore.set({ session }) : sessionStore.remove("session");
  write.catch((e) => {
    console.error("[reddit-slideshow] could not persist session:", e);
  });
}

// A redgifs request that never answers used to stall resolution indefinitely.
// Nothing here is worth waiting on longer than this — a post that misses the
// window just stays on its embed fallback.
const REDGIFS_TIMEOUT_MS = 8000;

async function getRedgifsToken() {
  if (redgifsToken && Date.now() < redgifsTokenExpiry) {
    return redgifsToken;
  }
  const resp = await fetch("https://api.redgifs.com/v2/auth/temporary", {
    signal: AbortSignal.timeout(REDGIFS_TIMEOUT_MS),
  });
  if (!resp.ok) return null;
  const data = await resp.json();
  redgifsToken = data.token || data.access_token;
  redgifsTokenExpiry = Date.now() + (data.expires_in || 3600) * 1000 - 60000;
  if (sessionStore) {
    sessionStore
      .set({ redgifs: { token: redgifsToken, expiry: redgifsTokenExpiry } })
      .catch(() => {
        // Only costs a fresh token after a restart
      });
  }
  return redgifsToken;
}

async function resolveRedgifsUrl(id) {
  const token = await getRedgifsToken();
  if (!token) return null;
  const resp = await fetch(`https://api.redgifs.com/v2/gifs/${id}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Referer: "https://www.redgifs.com/",
    },
    signal: AbortSignal.timeout(REDGIFS_TIMEOUT_MS),
  });
  if (!resp.ok) return null;
  const data = await resp.json();
  const gif = data.gif;
  if (!gif || !gif.urls) return null;
  // `hd`/`sd` carry the audio track; the `silent` rendition is the muted cut.
  const url = gif.urls.hd || gif.urls.sd;
  return url ? { url, hasAudio: gif.hasAudio !== false } : null;
}

// --- Resolve embed posts to direct video URLs ---

async function resolvePost(post) {
  // Redgifs embeds → direct video
  if (post.type === "embed" && post.originalUrl) {
    const match = post.originalUrl.match(/redgifs\.com\/(?:watch|ifr)\/(\w+)/i);
    if (match) {
      try {
        const resolved = await resolveRedgifsUrl(match[1]);
        if (resolved) {
          return {
            ...post,
            type: "video",
            mediaUrl: resolved.url,
            hasAudio: resolved.hasAudio,
            // Kept so a direct file that will not play can fall back to the
            // player it came from, rather than the post being lost.
            embedUrl: post.mediaUrl,
          };
        }
      } catch (e) {
        // API failed — keep as embed fallback
      }
    }
  }
  return post;
}

// Resolve in place, publishing as each post lands. Promise.all over the whole
// batch made every post hostage to the slowest fetch — and one that hung took
// the entire broadcast with it, leaving every redgifs post on its muted embed
// player for the life of the session.
function resolvePostsInPlace(sess, offset) {
  const tasks = [];
  for (let i = offset; i < sess.posts.length; i++) {
    const index = i;
    const post = sess.posts[index];
    tasks.push(
      resolvePost(post)
        .then((resolved) => {
          if (session !== sess || resolved === post) return;
          sess.posts[index] = resolved;
          persistSession();
          broadcastPosts(sess);
        })
        .catch(() => {
          // Resolution failed for this post — it keeps its embed fallback
        })
    );
  }
  return Promise.all(tasks);
}

// Posts resolve one at a time but arrive in bursts, so updates are coalesced
// into a single message rather than one per post.
const BROADCAST_DEBOUNCE_MS = 200;
let broadcastTimer = null;

function broadcastPosts(sess) {
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    if (session !== sess) return;
    console.log(
      "[reddit-slideshow] broadcasting posts:",
      sess.posts.length,
      "types:",
      sess.posts.map((p) => p.type).join(",")
    );
    browser.runtime.sendMessage({ type: "postsUpdated", posts: sess.posts }).catch(() => {
      // No slideshow listening yet — it pulls the list itself on startup
    });
  }, BROADCAST_DEBOUNCE_MS);
}

// --- Message API ---

browser.runtime.onMessage.addListener((message, sender) => {
  // In Chrome a restarted worker reads its session back first. All messages
  // wait on the one shared promise, so they are still handled in arrival
  // order — the startInFlight handshake below depends on that. Firefox has
  // nothing to restore and dispatches directly, exactly as before.
  const restoring = restoreState();
  return restoring
    ? restoring.then(() => handleMessage(message, sender))
    : handleMessage(message, sender);
});

function handleMessage(message, sender) {
  switch (message.type) {
    case "startSlideshow":
      return handleStartSlideshow();
    case "scanOnly":
      return handleScanOnly();
    case "getCurrentState":
      return handleGetCurrentState();
    case "getPosts":
      return handleGetPosts(message);
    case "savePost":
    case "votePost":
      return relayToTab(message);
    case "openPost":
      return handleOpenPost(message);
    case "popOut":
      return handlePopOut(sender);
    case "closeSlideshow":
      return handleCloseSlideshow();
    default:
      return Promise.resolve({ error: "Unknown message type" });
  }
}

// The slideshow iframe loads (and requests state) while startSlideshow is
// still running — getCurrentState must wait for it, or it reads an empty session.
let startInFlight = null;

function handleStartSlideshow() {
  startInFlight = doStartSlideshow();
  return startInFlight;
}

async function doStartSlideshow() {
  session = {
    posts: [],
    currentIndex: 0,
    loading: false,
    exhausted: false,
    tabId: null,
  };

  const tabs = await browser.tabs.query({ active: true, currentWindow: true });
  if (tabs.length === 0) {
    persistSession();
    return { error: "No active tab" };
  }

  session.tabId = tabs[0].id;

  try {
    const result = await browser.tabs.sendMessage(tabs[0].id, { type: "scrapeAndStart" });
    console.log("[reddit-slideshow] scrapeAndStart returned", result?.posts?.length, "posts");
    if (result && result.posts) {
      session.posts = result.posts;
      // Resolve redgifs lazily — never block slideshow startup on the redgifs
      // API. Until a post resolves it renders via the embed fallback, and each
      // one that lands is pushed to the slideshow, which snapshotted the list
      // before any of this finished.
      const sess = session;
      resolvePostsInPlace(sess, 0)
        .then(() => {
          if (session !== sess) return;
          console.log(
            "[reddit-slideshow] resolved posts:",
            sess.posts.length,
            "types:",
            sess.posts.map((p) => p.type).join(",")
          );
        })
        .catch((e) => {
          console.error("[reddit-slideshow] resolvePostsInPlace failed:", e);
        });
    }
    persistSession();
    return { success: true, postCount: session.posts.length };
  } catch (e) {
    console.error("[reddit-slideshow] scrapeAndStart error:", e);
    session = null;
    persistSession();
    return { error: "Could not start slideshow. Make sure you're on a Reddit page." };
  }
}

// A read-only look at the active tab for the popup, so it can say what will
// happen before the viewer commits to it. Starts nothing and touches no
// session state.
async function handleScanOnly() {
  const tabs = await browser.tabs.query({ active: true, currentWindow: true });
  if (tabs.length === 0) return { error: "No active tab" };
  try {
    return await browser.tabs.sendMessage(tabs[0].id, { type: "scanOnly" });
  } catch (e) {
    // No content script here — not a Reddit page, or one that has not loaded.
    return { error: "Not a Reddit page" };
  }
}

async function handleGetCurrentState() {
  if (startInFlight) {
    try {
      await startInFlight;
    } catch (e) {
      // Start failed — fall through to the session check below
    }
  }
  if (!session) {
    return { error: "No active session" };
  }
  return {
    posts: session.posts,
    currentIndex: session.currentIndex,
    exhausted: session.exhausted,
  };
}

async function handleGetPosts(message) {
  if (!session) return { error: "No active session" };

  // The session this request started with. The refill awaits the Reddit tab,
  // and a close or a fresh start in the meantime must neither have this
  // tab's posts written into it nor crash the finally on a null `session`.
  const sess = session;
  const { startIndex, count } = message;

  if (startIndex + count >= sess.posts.length - 5 && !sess.loading && !sess.exhausted) {
    sess.loading = true;
    try {
      const result = await browser.tabs.sendMessage(sess.tabId, { type: "loadMore" });
      if (result && result.posts) {
        const existingIds = new Set(sess.posts.map((p) => p.id));
        const newPosts = result.posts.filter((p) => !existingIds.has(p.id));
        if (newPosts.length === 0) {
          sess.exhausted = true;
        } else {
          // Appended first, resolved after: waiting on redgifs here would hold
          // up the refill the slideshow is already asking for.
          const offset = sess.posts.length;
          sess.posts.push(...newPosts);
          resolvePostsInPlace(sess, offset).catch(() => {
            // Individual failures are already handled per post
          });
        }
      }
    } catch (e) {
      sess.exhausted = true;
    } finally {
      sess.loading = false;
    }
    if (session === sess) persistSession();
  }

  return { posts: sess.posts, total: sess.posts.length, exhausted: sess.exhausted };
}

// Save and vote have to happen in the Reddit tab: only there is the request
// same-origin and carrying the viewer's cookies. The session's own copy of the
// post is updated too, so the state survives a re-render or a pop-out.
async function relayToTab(message) {
  if (!session || !session.tabId) return { error: "No active session" };

  try {
    const result = await browser.tabs.sendMessage(session.tabId, message);
    if (result && result.success) {
      session.posts = session.posts.map((post) =>
        post.redditId === message.id
          ? {
              ...post,
              ...(message.type === "savePost"
                ? { saved: message.saved }
                : { likes: message.dir === 1 ? true : message.dir === -1 ? false : null }),
            }
          : post
      );
      persistSession();
    }
    return result || { error: "No response from the Reddit tab" };
  } catch (e) {
    return { error: "The Reddit tab is gone — reopen the slideshow" };
  }
}

// Opened from here rather than from the slideshow: in overlay mode the
// slideshow is an iframe, and routing through the background keeps one code
// path for both modes.
async function handleOpenPost(message) {
  const url = message && message.url;
  if (!url || !/^https:\/\/(www\.|old\.|new\.)?reddit\.com\//.test(url)) {
    return { error: "No link for this post" };
  }
  try {
    // Opened alongside rather than in front: the slideshow is still running,
    // and stealing focus would end the session the viewer is in the middle of.
    await browser.tabs.create({ url, active: false });
    return { success: true };
  } catch (e) {
    return { error: "Could not open the post" };
  }
}

async function handlePopOut(sender) {
  if (!session) return { error: "No active session" };

  const slideshowUrl = browser.runtime.getURL("slideshow/slideshow.html?mode=popout");
  await browser.windows.create({
    url: slideshowUrl,
    type: "popup",
    width: 1200,
    height: 800,
  });

  if (session.tabId) {
    await browser.tabs.sendMessage(session.tabId, { type: "hideOverlay" });
  }

  return { success: true };
}

async function handleCloseSlideshow() {
  if (session && session.tabId) {
    try {
      await browser.tabs.sendMessage(session.tabId, { type: "hideOverlay" });
    } catch (e) {
      // Tab may have been closed
    }
  }
  session = null;
  persistSession();
  return { success: true };
}

console.log("Reddit Slideshow background loaded");
