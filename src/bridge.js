(() => {
  if (window.__ytmMaskInitialized) return;
  window.__ytmMaskInitialized = true;

  // Prevent YouTube Music from ever popping up a "Leave site?" browser confirmation dialog
  try {
    const origAddEventListener = window.addEventListener.bind(window);
    window.addEventListener = function (type, listener, options) {
      if (type === "beforeunload") return;
      return origAddEventListener(type, listener, options);
    };
    Object.defineProperty(window, "onbeforeunload", {
      configurable: true,
      get() { return null; },
      set() {},
    });
  } catch (_) {}

  const registry = new Map();
  const endpointCache = new Map();
  let nextActionId = 1;
  let lastPayloadJson = "";
  let syncTimer = null;
  let lyricsRequested = false;
  let relatedRequested = false;
  let lastTrackedUrl = window.location.href;
  let lastUrlChangedAt = Date.now();
  let playlistHydrationToken = 0;
  let spaNavToken = 0;
  let releaseOpToken = 0;
  let lastYtNavEventAt = 0;
  let pendingShelfNav = null;
  const bridgeSessionId =
    Math.random().toString(36).slice(2, 10) + "-" + Date.now().toString(36);

  // Pre-seed desired volume from localStorage so even a full page reload never blasts at 100%
  try {
    const savedVol = Number(localStorage.getItem("__riptide_vol"));
    const savedMuted = localStorage.getItem("__riptide_muted") === "1";
    if (Number.isFinite(savedVol) && savedVol >= 0 && savedVol <= 100) {
      window.__ytmDesiredVolume = Math.round(savedVol);
      window.__ytmDesiredMuted = savedMuted || savedVol === 0;
    }
  } catch (_) {}

  function registerAction(el) {
    if (!el) return "";
    const id = "act-" + (nextActionId++);
    registry.set(id, el);
    return id;
  }

  function cleanText(node) {
    if (!node) return "";
    return (node.textContent || "").replace(/\s+/g, " ").trim();
  }

  function isHiddenEl(el) {
    if (!el) return true;
    let cur = el;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (cur.hasAttribute && cur.hasAttribute("hidden")) {
        return true;
      }
      if (cur.style && (cur.style.display === "none" || cur.style.visibility === "hidden")) {
        return true;
      }
      cur = cur.parentElement;
    }
    try {
      const cs = window.getComputedStyle(el);
      if (cs && (cs.display === "none" || cs.visibility === "hidden")) return true;
    } catch (_) {}
    return false;
  }

  function normalizeAndUpscaleUrl(url) {
    if (!url || typeof url !== "string") return null;
    let u = url.trim();
    if (!u || u.startsWith("data:") || u.startsWith("blob:")) return null;
    if (u.startsWith("//")) u = "https:" + u;
    if (!u.startsWith("http://") && !u.startsWith("https://")) return null;

    if (
      u.includes("lh3.googleusercontent.com") ||
      u.includes("yt3.ggpht.com") ||
      u.includes("yt3.googleusercontent.com")
    ) {
      u = u
        .replace(/=w\d+-h\d+[^&]*/i, "=w544-h544-l90-rj")
        .replace(/=s\d+[^&]*/i, "=s544-c-k-c0x00ffffff-no-rj");
    }
    return u;
  }

  function findBestThumbnailInObject(obj, depth = 0, visited = new Set()) {
    if (!obj || typeof obj !== "object" || depth > 7 || visited.has(obj)) return null;
    visited.add(obj);

    if (Array.isArray(obj.thumbnails) && obj.thumbnails.length > 0) {
      let best = null;
      let bestScore = -1;
      for (const t of obj.thumbnails) {
        if (t && typeof t.url === "string") {
          const score = (t.width || 0) * (t.height || 0);
          if (score >= bestScore) {
            bestScore = score;
            best = t.url;
          }
        }
      }
      const norm = normalizeAndUpscaleUrl(best);
      if (norm) return norm;
    }

    const priorityKeys = [
      "thumbnailRenderer",
      "musicThumbnailRenderer",
      "croppedSquareThumbnailRenderer",
      "thumbnail",
      "foregroundThumbnail",
      "background",
      "data",
    ];
    for (const k of priorityKeys) {
      if (obj[k] && typeof obj[k] === "object") {
        const found = findBestThumbnailInObject(obj[k], depth + 1, visited);
        if (found) return found;
      }
    }

    if (Array.isArray(obj)) {
      for (const item of obj.slice(0, 4)) {
        const found = findBestThumbnailInObject(item, depth + 1, visited);
        if (found) return found;
      }
    } else {
      for (const k of Object.keys(obj)) {
        if (
          k === "menu" ||
          k === "badges" ||
          k === "subtitle" ||
          k === "title" ||
          k === "overlay" ||
          k === "navigationEndpoint"
        ) {
          continue;
        }
        const v = obj[k];
        if (v && typeof v === "object") {
          const found = findBestThumbnailInObject(v, depth + 1, visited);
          if (found) return found;
        }
      }
    }
    return null;
  }

  function getImgSrc(root) {
    if (!root) return null;

    const thumbHosts = [
      root.querySelector && root.querySelector("ytmusic-thumbnail-renderer"),
      root.querySelector && root.querySelector("yt-img-shadow"),
      root,
    ];
    for (const host of thumbHosts) {
      if (!host) continue;
      if (typeof host.src === "string") {
        const direct = normalizeAndUpscaleUrl(host.src);
        if (direct) return direct;
      }
      const candidates = [host.data, host.__data && host.__data.data, host.__data, host.thumbnail];
      for (const dataObj of candidates) {
        if (dataObj) {
          const url = findBestThumbnailInObject(dataObj);
          if (url) return url;
        }
      }
    }

    if (root.querySelectorAll) {
      const imgs = root.querySelectorAll("img");
      for (const img of imgs) {
        const raw =
          img.currentSrc ||
          img.src ||
          img.getAttribute("src") ||
          img.getAttribute("data-src");
        const norm = normalizeAndUpscaleUrl(raw);
        if (norm) return norm;
      }
    }
    return null;
  }

  function safeDecodeUriComponent(s) {
    try {
      return decodeURIComponent(s);
    } catch (_) {
      return s;
    }
  }

  function normalizeEndpointKey(rawUrl) {
    const path = cleanHrefPath(rawUrl);
    if (!path) return "";
    if (path.startsWith("channel/")) {
      const cid = safeDecodeUriComponent(path.slice("channel/".length).split("?")[0]);
      if (cid) return "browse:" + cid;
    }
    if (path.startsWith("browse/")) {
      const bid = safeDecodeUriComponent(path.slice("browse/".length).split("?")[0]);
      if (bid) return "browse:" + bid;
    }
    if (path.startsWith("playlist?")) {
      try {
        const list = new URLSearchParams(path.split("?")[1] || "").get("list");
        if (list) {
          return "browse:" + (list.startsWith("VL") ? list : "VL" + list);
        }
      } catch (_) {}
    }
    return path.toLowerCase();
  }

  function cacheEndpoint(href, ep) {
    if (!href || !ep || typeof ep !== "object") return;
    if (!ep.browseEndpoint || !ep.browseEndpoint.browseId) return;
    const key = normalizeEndpointKey(href);
    if (!key) return;
    if (endpointCache.has(key)) {
      endpointCache.delete(key);
    } else if (endpointCache.size >= 600) {
      const oldest = endpointCache.keys().next().value;
      if (oldest !== undefined) endpointCache.delete(oldest);
    }
    endpointCache.set(key, ep);
  }

  function hrefFromEndpoint(ep) {
    if (!ep || typeof ep !== "object") return null;
    if (ep.browseEndpoint && ep.browseEndpoint.browseId) {
      const bid = ep.browseEndpoint.browseId;
      let href;
      if (bid.startsWith("VL")) {
        href = "playlist?list=" + encodeURIComponent(bid.slice(2));
      } else if (bid.startsWith("UC")) {
        href = "channel/" + encodeURIComponent(bid);
      } else {
        href = "browse/" + encodeURIComponent(bid);
      }
      cacheEndpoint(href, ep);
      return href;
    }
    if (ep.urlEndpoint && ep.urlEndpoint.url) {
      return ep.urlEndpoint.url;
    }
    return null;
  }

  function extractEndpointHref(el) {
    if (!el) return null;
    const link =
      el.querySelector &&
      (el.querySelector(".title a.yt-simple-endpoint[href]") ||
        el.querySelector("a.yt-simple-endpoint[href]") ||
        el.querySelector("a[href]"));
    if (link) {
      const href = link.getAttribute("href");
      if (href && href !== "#" && !href.startsWith("javascript:")) {
        return href;
      }
    }

    const data = el.data || (el.__data && el.__data.data) || el.__data;
    const ep =
      data &&
      (data.navigationEndpoint ||
        (data.title &&
          data.title.runs &&
          data.title.runs[0] &&
          data.title.runs[0].navigationEndpoint));
    return hrefFromEndpoint(ep);
  }

  function cleanHrefPath(rawHref) {
    if (!rawHref) return "";
    return rawHref
      .replace(/^https?:\/\/music\.youtube\.com/i, "")
      .replace(/^\/+/, "");
  }

  function isBrowsePath(path) {
    if (!path) return false;
    return (
      path.startsWith("playlist") ||
      path.startsWith("browse/") ||
      path.startsWith("channel/") ||
      path.startsWith("@")
    );
  }

  /**
   * Extracts structured clickable links (Artist, Album, Playlist) + plain separator runs
   * from any yt-formatted-string or metadata container.
   */
  function extractTextLinks(container) {
    if (!container) return [];
    const links = [];

    // 1. Prefer Polymer `runs` on yt-formatted-string if available (gives exact browseIds)
    const fmtStrings =
      container.tagName && container.tagName.toLowerCase() === "yt-formatted-string"
        ? [container]
        : Array.from(container.querySelectorAll("yt-formatted-string"));

    if (fmtStrings.length > 0) {
      for (let idx = 0; idx < fmtStrings.length; idx++) {
        const fs = fmtStrings[idx];
        if (isHiddenEl(fs)) continue;
        if (idx > 0 && links.length > 0) {
          links.push({ text: " • ", href: null });
        }
        const runs =
          (fs.data && fs.data.runs) ||
          (fs.text && fs.text.runs) ||
          (fs.__data && fs.__data.text && fs.__data.text.runs) ||
          (fs.__data && fs.__data.data && fs.__data.data.runs);
        if (Array.isArray(runs) && runs.length > 0) {
          for (const run of runs) {
            const txt = (run && run.text) || "";
            if (!txt) continue;
            const epHref = hrefFromEndpoint(run.navigationEndpoint);
            const clean = epHref ? cleanHrefPath(epHref) : "";
            links.push({
              text: txt,
              href: isBrowsePath(clean) ? clean : null,
            });
          }
          continue;
        }
        // Fallback: walk child nodes of yt-formatted-string
        for (const node of Array.from(fs.childNodes)) {
          if (node.nodeType === Node.ELEMENT_NODE && node.tagName.toLowerCase() === "a") {
            const txt = cleanText(node);
            const raw = node.getAttribute("href");
            const clean = cleanHrefPath(raw);
            const nodeEp =
              (node.data && node.data.navigationEndpoint) ||
              node.navigationEndpoint ||
              (node.__data && node.__data.data && node.__data.data.navigationEndpoint);
            if (clean && nodeEp) cacheEndpoint(clean, nodeEp);
            if (txt) {
              links.push({ text: txt, href: isBrowsePath(clean) ? clean : null });
            }
          } else {
            const txt = (node.textContent || "").replace(/\s+/g, " ");
            if (txt.trim() || txt === " • " || txt === " & " || txt === ", ") {
              links.push({ text: txt, href: null });
            }
          }
        }
      }
    }

    if (links.length === 0) {
      // Fallback for plain elements with <a> tags
      const anchors = container.querySelectorAll ? Array.from(container.querySelectorAll("a[href]")) : [];
      if (anchors.length > 0) {
        for (let i = 0; i < anchors.length; i++) {
          const a = anchors[i];
          const txt = cleanText(a);
          const clean = cleanHrefPath(a.getAttribute("href"));
          if (!txt) continue;
          if (i > 0) links.push({ text: " • ", href: null });
          links.push({ text: txt, href: isBrowsePath(clean) ? clean : null });
        }
      }
    }

    // Filter out trailing duration tokens like " • 3:45" if they crept in
    while (links.length > 0) {
      const last = links[links.length - 1];
      if (!last.href && /^\s*[•·\-]?\s*\d+:\d{2}(:\d{2})?\s*$/.test(last.text)) {
        links.pop();
      } else if (!last.href && /^\s*[•·\-]\s*$/.test(last.text)) {
        links.pop();
      } else {
        break;
      }
    }

    return links;
  }

  function isWatchUrl(url) {
    if (!url || typeof url !== "string") return false;
    const p = cleanHrefPath(url).toLowerCase();
    return p === "watch" || p.startsWith("watch?") || p.startsWith("watch/");
  }

  function isReleaseBrowsePath(path) {
    if (!path) return false;
    const lower = path.toLowerCase();
    if (
      lower.startsWith("browse/mpreb") ||
      lower.startsWith("browse/ol") ||
      lower.startsWith("album/")
    ) {
      return true;
    }
    if (lower.startsWith("playlist?")) {
      try {
        const params = new URLSearchParams(path.split("?")[1] || "");
        const list = (params.get("list") || "").toUpperCase();
        return list.startsWith("OLAK") || list.startsWith("MPRE");
      } catch (_) {}
    }
    return false;
  }

  function isElementVisiblyRendered(el) {
    if (!el || isHiddenEl(el)) return false;
    try {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
    } catch (_) {}
    return true;
  }

  function getCurrentSearchQuery() {
    try {
      const u = new URL(window.location.href);
      if (!u.pathname.toLowerCase().startsWith("/search")) return "";
      return (u.searchParams.get("q") || "").trim();
    } catch (_) {
      return "";
    }
  }

  function cancelPendingNavFallback() {
    spaNavToken++;
  }

  function urlsMatchLoosely(a, b) {
    const norm = s => String(s || "").trim().replace(/\/+$/, "").toLowerCase();
    if (norm(a) === norm(b)) return true;
    const ka = normalizeEndpointKey(a);
    const kb = normalizeEndpointKey(b);
    if (ka && kb && ka.startsWith("browse:") && ka === kb) {
      return true;
    }
    try {
      const ua = new URL(a);
      const ub = new URL(b);
      if (
        ua.pathname.toLowerCase().startsWith("/search") &&
        ub.pathname.toLowerCase().startsWith("/search")
      ) {
        const qa = (ua.searchParams.get("q") || "").trim().toLowerCase();
        const qb = (ub.searchParams.get("q") || "").trim().toLowerCase();
        const pa = ua.searchParams.get("params") || "";
        const pb = ub.searchParams.get("params") || "";
        if (qa && qa === qb && pa === pb) return true;
      }
    } catch (_) {}
    return false;
  }

  function isNavProgressActive() {
    const progressEl = document.querySelector("yt-page-navigation-progress");
    if (!progressEl || isHiddenEl(progressEl)) return false;
    const val = Number(progressEl.getAttribute("aria-valuenow") || 0);
    return val > 0 && val < 100;
  }

  function hasActivePlaybackOrQueue() {
    const video = document.querySelector("video.html5-main-video") || document.querySelector("video");
    if (
      video &&
      (!video.paused ||
        (Number.isFinite(video.duration) && video.duration > 0) ||
        !!video.currentSrc)
    ) {
      return true;
    }
    const bar = document.querySelector("ytmusic-player-bar");
    if (bar) {
      const title = cleanText(
        bar.querySelector(".title.ytmusic-player-bar, yt-formatted-string.title")
      );
      if (title) return true;
    }
    try {
      return getVisibleQueueItems().length > 0;
    } catch (_) {
      return false;
    }
  }

  function dispatchYtNavigate(app, endpoint) {
    if (!app || !endpoint) return false;
    try {
      app.dispatchEvent(
        new CustomEvent("yt-navigate", {
          bubbles: true,
          composed: true,
          detail: { endpoint },
        })
      );
      return true;
    } catch (_) {
      return false;
    }
  }

  function spaNavigateEndpoint(endpoint, fallbackUrl) {
    const app = document.querySelector("ytmusic-app");
    const onYtm = window.location.hostname === "music.youtube.com";
    const prevUrl = window.location.href;
    const token = ++spaNavToken;
    if (fallbackUrl && urlsMatchLoosely(prevUrl, fallbackUrl)) {
      return;
    }
    if (app && endpoint) {
      const dispatchedAt = Date.now();
      dispatchYtNavigate(app, endpoint);

      // Only retry with a minimal browseEndpoint if YTM did not even start an SPA navigation
      // (no yt-navigate-start/finish, no URL change, no progress bar) — never call app.navigate()
      // directly with an incompatible argument shape and never reload the document.
      if (
        endpoint.browseEndpoint &&
        endpoint.browseEndpoint.browseId &&
        (endpoint.commandMetadata || endpoint.browseEndpoint.browseEndpointContextSupportedConfigs)
      ) {
        setTimeout(() => {
          if (token !== spaNavToken) return;
          if (
            lastYtNavEventAt >= dispatchedAt ||
            window.location.href !== prevUrl ||
            (fallbackUrl && urlsMatchLoosely(window.location.href, fallbackUrl)) ||
            isNavProgressActive()
          ) {
            return;
          }
          dispatchYtNavigate(app, {
            browseEndpoint: { browseId: endpoint.browseEndpoint.browseId },
          });
        }, 700);
      }
    }
    // NEVER hard-reload (`window.location.href = ...`) while ytmusic-app is mounted on
    // music.youtube.com or while any media/queue is active — a full page reload immediately stops
    // playback and wipes the queue. Only allow location.href fallback when recovering from a
    // non-YTM page or unmounted app with no active playback.
    if (fallbackUrl && !isWatchUrl(fallbackUrl) && (!onYtm || !app)) {
      const delay = endpoint ? 1400 : 250;
      setTimeout(() => {
        if (token !== spaNavToken) return;
        if (hasActivePlaybackOrQueue()) return;
        if (
          window.location.href === prevUrl &&
          !urlsMatchLoosely(window.location.href, fallbackUrl) &&
          !isNavProgressActive()
        ) {
          window.location.href = fallbackUrl;
        }
      }, delay);
    }
  }

  function findLivePlayerBarEndpoint(targetKey) {
    if (!targetKey) return null;
    const bar = document.querySelector("ytmusic-player-bar");
    if (!bar) return null;
    const fmts = bar.querySelectorAll("yt-formatted-string");
    for (const fs of fmts) {
      const runs =
        (fs.data && fs.data.runs) ||
        (fs.text && fs.text.runs) ||
        (fs.__data && fs.__data.text && fs.__data.text.runs) ||
        (fs.__data && fs.__data.data && fs.__data.data.runs);
      if (!Array.isArray(runs)) continue;
      for (const run of runs) {
        const ep = run && run.navigationEndpoint;
        const href = hrefFromEndpoint(ep);
        if (href && normalizeEndpointKey(href) === targetKey) {
          return ep;
        }
      }
    }
    return null;
  }

  function buildBrowseEndpoint(browseId) {
    if (!browseId) return null;
    let pageType = null;
    if (browseId.startsWith("UC")) {
      pageType = "MUSIC_PAGE_TYPE_ARTIST";
    } else if (browseId.startsWith("MPREb") || browseId.startsWith("OL")) {
      pageType = "MUSIC_PAGE_TYPE_ALBUM";
    } else if (browseId.startsWith("VL")) {
      pageType = "MUSIC_PAGE_TYPE_PLAYLIST";
    }

    const browseEndpoint = { browseId };
    if (pageType) {
      browseEndpoint.browseEndpointContextSupportedConfigs = {
        browseEndpointContextMusicConfig: { pageType },
      };
    }
    return { browseEndpoint };
  }

  function endpointForUrl(url) {
    const key = normalizeEndpointKey(url);
    if (key) {
      const liveEp = findLivePlayerBarEndpoint(key);
      if (liveEp) return liveEp;
      const cached = endpointCache.get(key);
      if (cached) return cached;
    }

    const path = cleanHrefPath(url);
    if (!path || path === "") {
      return buildBrowseEndpoint("FEmusic_home");
    }
    if (path.startsWith("explore")) {
      return buildBrowseEndpoint("FEmusic_explore");
    }
    if (path === "library") {
      return buildBrowseEndpoint("FEmusic_library_landing");
    }
    if (path.startsWith("library/playlists")) {
      return buildBrowseEndpoint("FEmusic_liked_playlists");
    }
    if (path.startsWith("library/songs")) {
      return buildBrowseEndpoint("FEmusic_liked_videos");
    }
    if (path.startsWith("library/albums")) {
      return buildBrowseEndpoint("FEmusic_liked_albums");
    }
    if (path.startsWith("library/artists")) {
      return buildBrowseEndpoint("FEmusic_library_corpus_track_artists");
    }
    if (path.startsWith("library/subscriptions")) {
      return buildBrowseEndpoint("FEmusic_library_corpus_artists");
    }
    if (path.startsWith("playlist?")) {
      try {
        const params = new URLSearchParams(path.split("?")[1] || "");
        const list = params.get("list");
        if (list) {
          const bid = list.startsWith("VL") ? list : "VL" + list;
          return buildBrowseEndpoint(bid);
        }
      } catch (_) {}
    }
    if (path.startsWith("browse/")) {
      const bid = safeDecodeUriComponent(path.slice("browse/".length).split("?")[0]);
      if (bid) return buildBrowseEndpoint(bid);
    }
    if (path.startsWith("channel/")) {
      const cid = safeDecodeUriComponent(path.slice("channel/".length).split("?")[0]);
      if (cid) return buildBrowseEndpoint(cid);
    }
    if (path.startsWith("search?")) {
      try {
        const params = new URLSearchParams(path.split("?")[1] || "");
        const q = params.get("q");
        if (q) return { searchEndpoint: { query: q } };
      } catch (_) {}
    }
    if (path.startsWith("watch?")) {
      try {
        const params = new URLSearchParams(path.split("?")[1] || "");
        const videoId = params.get("v");
        const playlistId = params.get("list");
        if (videoId) {
          const watchEndpoint = { videoId };
          if (playlistId) watchEndpoint.playlistId = playlistId;
          return { watchEndpoint };
        }
      } catch (_) {}
    }
    return null;
  }

  function inferRoute(urlStr) {
    try {
      const u = new URL(urlStr);
      const path = u.pathname.toLowerCase();
      if (path === "/" || path === "") return "home";
      if (
        path.startsWith("/explore") ||
        path.startsWith("/moods_and_genres") ||
        path.startsWith("/charts") ||
        path.startsWith("/new_releases")
      ) {
        return "explore";
      }
      if (path.startsWith("/search")) return "search";
      if (path === "/library" || path === "/library/") return "library";
      if (path.startsWith("/library/playlists")) return "library_playlists";
      if (path.startsWith("/library/songs")) return "library_songs";
      if (path.startsWith("/library/albums")) return "library_albums";
      if (path.startsWith("/library/artists") || path.startsWith("/library/subscriptions")) {
        return "library_artists";
      }
      if (path.startsWith("/playlist") || path.startsWith("/browse/vl")) return "playlist";
      if (path.startsWith("/browse/mpreb") || path.startsWith("/browse/ol") || path.startsWith("/album")) {
        return "album";
      }
      if (path.startsWith("/channel/") || path.startsWith("/browse/uc") || path.startsWith("/@")) {
        return "artist";
      }
      return "other";
    } catch (_) {
      return "other";
    }
  }

  function extractPageHeading(root) {
    if (!root) return "";
    const headerEl = Array.from(root.querySelectorAll("ytmusic-header-renderer")).find(
      el => !el.hasAttribute("hidden") && !el.closest("ytmusic-player-page")
    );
    if (!headerEl) return "";
    return cleanText(headerEl.querySelector("h1, .title, yt-formatted-string.title"));
  }

  function isTopSongsTitle(title) {
    const t = String(title || "")
      .replace(/\s*-\s*youtube music$/i, "")
      .trim()
      .toLowerCase();
    return t === "top songs" || t === "songs" || t.includes("top songs");
  }

  function isSimpleHeaderBrowsePage(root, header, pageHeading) {
    if (header || !root) return false;
    if (root.querySelector("ytmusic-two-column-browse-results-renderer")) return false;
    if (
      root.querySelector(
        "ytmusic-responsive-header-renderer:not([hidden]), ytmusic-detail-header-renderer:not([hidden]), ytmusic-editable-playlist-detail-header-renderer:not([hidden])"
      )
    ) {
      return false;
    }
    return !!pageHeading;
  }

  function isOlakPlaylistUrl(urlStr) {
    try {
      const u = new URL(urlStr);
      if (!u.pathname.toLowerCase().startsWith("/playlist")) return false;
      const list = (u.searchParams.get("list") || "").toUpperCase();
      return list.startsWith("OLAK");
    } catch (_) {
      return false;
    }
  }

  function getMatchingPendingShelfNav(urlStr) {
    if (!pendingShelfNav || Date.now() - pendingShelfNav.ts > 8000) {
      return null;
    }
    const key = normalizeEndpointKey(urlStr);
    if (key && pendingShelfNav.key && key === pendingShelfNav.key) {
      return pendingShelfNav;
    }
    return null;
  }

  function refineRouteFromDom(urlStr, baseRoute, root, header, pageHeading) {
    if (baseRoute === "playlist") {
      if (header && header.kind === "ALBUM") {
        return "album";
      }
      if (isSimpleHeaderBrowsePage(root, header, pageHeading)) {
        if (isTopSongsTitle(pageHeading)) {
          return "top_songs";
        }
        return "other";
      }
      if (!header && !pageHeading) {
        const pending = getMatchingPendingShelfNav(urlStr);
        if (pending && pending.route) {
          return pending.route;
        }
        if (isOlakPlaylistUrl(urlStr) && isTopSongsTitle(document.title)) {
          return "top_songs";
        }
      }
    }
    return baseRoute;
  }

  function cacheCanonicalArtistHandleEndpoint(urlStr, root) {
    try {
      const u = new URL(urlStr);
      if (!u.pathname.startsWith("/@")) return;
      const handleKey = normalizeEndpointKey(urlStr);
      if (!handleKey || endpointCache.has(handleKey)) return;

      let channelId = "";
      const canonical = document.querySelector("link[rel='canonical'][href]");
      if (canonical) {
        const m = (canonical.getAttribute("href") || "").match(/\/channel\/(UC[A-Za-z0-9_-]+)/);
        if (m) channelId = m[1];
      }
      if (!channelId && root) {
        const d = root.data || (root.__data && root.__data.data) || root.__data;
        const canonUrl =
          d &&
          d.microformat &&
          d.microformat.microformatDataRenderer &&
          d.microformat.microformatDataRenderer.urlCanonical;
        if (typeof canonUrl === "string") {
          const m = canonUrl.match(/\/channel\/(UC[A-Za-z0-9_-]+)/);
          if (m) channelId = m[1];
        }
      }
      if (channelId) {
        const ep = buildBrowseEndpoint(channelId);
        if (ep) cacheEndpoint(urlStr, ep);
      }
    } catch (_) {}
  }

  function isPlayerPageOpen() {
    const page = document.querySelector("ytmusic-player-page");
    if (page && (page.hasAttribute("player-page-open_") || page.hasAttribute("player-page-open"))) {
      return true;
    }
    const layout = document.querySelector("ytmusic-app-layout");
    return !!(layout && layout.hasAttribute("player-page-open"));
  }

  function getActiveBrowseRoot(route) {
    const playerOpen = isPlayerPageOpen();

    if (route === "search") {
      const searchPages = Array.from(document.querySelectorAll("ytmusic-search-page")).filter(
        el => playerOpen || !isHiddenEl(el)
      );
      if (searchPages.length > 0) {
        return searchPages[searchPages.length - 1];
      }
      return null;
    }

    const browsePage = document.querySelector("#browse-page");
    if (browsePage && (playerOpen || !isHiddenEl(browsePage))) {
      const responses = Array.from(browsePage.querySelectorAll("ytmusic-browse-response")).filter(
        el => !el.hasAttribute("hidden") && (playerOpen || !isHiddenEl(el))
      );

      if (responses.length > 0) {
        if (route === "playlist" || route === "album" || route === "top_songs") {
          for (let i = responses.length - 1; i >= 0; i--) {
            if (
              responses[i].querySelector(
                "ytmusic-two-column-browse-results-renderer, ytmusic-playlist-shelf-renderer"
              )
            ) {
              return responses[i];
            }
          }
        }
        return responses[responses.length - 1];
      }
      return browsePage;
    }

    const allResponses = Array.from(document.querySelectorAll("ytmusic-browse-response")).filter(
      el => !el.hasAttribute("hidden") && !el.closest("ytmusic-player-page") && (playerOpen || !isHiddenEl(el))
    );
    if (allResponses.length > 0) {
      return allResponses[allResponses.length - 1];
    }

    return null;
  }

  function maybeAutoHydratePlaylist(route, url) {
    if (route !== "playlist" || isOlakPlaylistUrl(url)) return;
    const token = ++playlistHydrationToken;
    let steps = 0;

    function step() {
      if (token !== playlistHydrationToken) return;
      if (window.location.href !== url || inferRoute(window.location.href) !== "playlist") return;
      if (steps >= 14) return;

      const root = getActiveBrowseRoot("playlist");
      if (!root) {
        setTimeout(step, 500);
        return;
      }

      const hdr = extractHeader(root);
      const heading = extractPageHeading(root);
      if (refineRouteFromDom(url, "playlist", root, hdr, heading) !== "playlist") {
        return;
      }

      const shelves = Array.from(root.querySelectorAll("ytmusic-shelf-renderer")).filter(
        el => !isHiddenEl(el)
      );
      const hasSuggestions = shelves.some(s =>
        cleanText(s.querySelector(".title, h2")).toLowerCase().includes("suggest")
      );
      const cont = Array.from(root.querySelectorAll("ytmusic-continuation-item-renderer")).find(
        el => !isHiddenEl(el)
      );

      if (hasSuggestions && !cont) {
        sendState(true);
        return;
      }

      steps++;
      if (cont) {
        try {
          cont.scrollIntoView({ block: "end", behavior: "instant" });
        } catch (_) {}
      }
      const layout = document.querySelector("ytmusic-app-layout");
      if (layout) layout.scrollTop = layout.scrollHeight;
      window.scrollTo(0, document.documentElement.scrollHeight);

      setTimeout(() => {
        sendState(true);
        setTimeout(step, 450);
      }, 300);
    }

    setTimeout(step, 900);
  }

  function extractAccount() {
    const onYtm = window.location.hostname === "music.youtube.com";
    if (!onYtm) {
      return { is_signed_in: false, name: "Signing in…", avatar_url: null };
    }
    const signInLink = document.querySelector(
      "ytmusic-nav-bar a.sign-in-link, ytmusic-nav-bar a[href*='ServiceLogin']"
    );
    const signInVisible = signInLink && !isHiddenEl(signInLink);
    const avatarImg = document.querySelector("ytmusic-settings-button img, #avatar-btn img");
    const avatarSrc = avatarImg ? normalizeAndUpscaleUrl(avatarImg.currentSrc || avatarImg.src) : null;
    const isSignedIn = !!(avatarSrc && !signInVisible);
    return {
      is_signed_in: isSignedIn,
      name: isSignedIn ? avatarImg.alt || "YouTube Music Account" : "Guest",
      avatar_url: isSignedIn ? avatarSrc : null,
    };
  }

  function parseClockTime(raw) {
    if (!raw || typeof raw !== "string") return null;
    const parts = raw
      .trim()
      .split(":")
      .map(p => Number(p));
    if (parts.length < 2 || parts.length > 3 || parts.some(n => !Number.isFinite(n) || n < 0)) {
      return null;
    }
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }

  function getPlayerApi(bar) {
    const mp = document.querySelector("#movie_player");
    const playerEl = document.querySelector("ytmusic-player");
    const candidates = [
      mp,
      bar && (bar.playerApi || bar.playerApi_),
      playerEl && (playerEl.playerApi || playerEl.playerApi_),
    ];
    for (const c of candidates) {
      if (
        c &&
        (typeof c.getDuration === "function" ||
          typeof c.getProgressState === "function" ||
          typeof c.getVolume === "function")
      ) {
        return c;
      }
    }
    return mp || null;
  }

  function readPlayerBarTiming(bar) {
    if (!bar) return null;

    const timeInfo = bar.querySelector(".time-info");
    if (timeInfo) {
      const text = cleanText(timeInfo);
      const slash = text.indexOf("/");
      if (slash !== -1) {
        const cur = parseClockTime(text.slice(0, slash));
        const dur = parseClockTime(text.slice(slash + 1));
        if (dur !== null && cur !== null) {
          if (dur <= 0) return null;
          return { currentTime: Math.max(0, Math.min(dur, cur)), duration: dur };
        }
      }
    }

    const pb = bar.querySelector("#progress-bar");
    if (pb) {
      const maxAttr = pb.getAttribute("aria-valuemax");
      if (maxAttr !== null && maxAttr !== "") {
        const dur = Number(maxAttr);
        const valAttr = pb.getAttribute("aria-valuenow");
        const cur = valAttr !== null && valAttr !== "" ? Number(valAttr) : Number(pb.value);
        if (Number.isFinite(dur) && dur > 0 && Number.isFinite(cur) && cur >= 0) {
          return { currentTime: Math.max(0, Math.min(dur, cur)), duration: dur };
        }
      }
    }

    return null;
  }

  function readPlayerApiTiming(playerApi) {
    if (!playerApi) return null;
    try {
      if (
        typeof playerApi.getDuration === "function" &&
        typeof playerApi.getCurrentTime === "function"
      ) {
        const dur = Number(playerApi.getDuration());
        const cur = Number(playerApi.getCurrentTime());
        if (Number.isFinite(dur) && dur > 0 && Number.isFinite(cur) && cur >= 0) {
          return { currentTime: Math.max(0, Math.min(dur, cur)), duration: dur };
        }
      }
    } catch (_) {}
    try {
      if (typeof playerApi.getProgressState === "function") {
        const st = playerApi.getProgressState();
        if (
          st &&
          Number.isFinite(st.duration) &&
          st.duration > 0 &&
          Number.isFinite(st.current) &&
          st.current >= 0
        ) {
          return { currentTime: Math.max(0, Math.min(st.duration, st.current)), duration: st.duration };
        }
      }
    } catch (_) {}
    return null;
  }

  function getPlayerTiming(bar, playerApi, video) {
    const api = readPlayerApiTiming(playerApi);
    const barTiming = readPlayerBarTiming(bar);
    const videoDur =
      video && Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    const videoCur =
      video && Number.isFinite(video.currentTime) && video.currentTime >= 0 ? video.currentTime : 0;

    let metaDur = 0;
    try {
      const resp =
        playerApi && typeof playerApi.getPlayerResponse === "function"
          ? playerApi.getPlayerResponse()
          : null;
      const len = Number(resp && resp.videoDetails && resp.videoDetails.lengthSeconds);
      if (Number.isFinite(len) && len > 0) metaDur = len;
    } catch (_) {}

    if (api) {
      // YouTube Music uses gapless MSE playback that appends auto-played tracks onto the same
      // <video> element timeline, causing video.duration (and occasionally raw getters) to report
      // the sum of multiple songs. Prefer track-relative timing from ytmusic-player-bar if api
      // appears stitched.
      const apiMatchesMeta = metaDur > 0 && Math.abs(api.duration - metaDur) <= 3;
      const apiLooksStitched =
        !apiMatchesMeta &&
        barTiming &&
        api.duration > barTiming.duration + 3 &&
        (api.currentTime > barTiming.duration + 2 ||
          (videoDur > 0 &&
            Math.abs(api.duration - videoDur) <= 3 &&
            api.currentTime > barTiming.currentTime + 3) ||
          (metaDur > 0 &&
            Math.abs(barTiming.duration - metaDur) <= 3 &&
            Math.abs(api.duration - metaDur) > 3));

      if (apiLooksStitched) {
        return barTiming;
      }
      return api;
    }

    if (barTiming) {
      return barTiming;
    }

    if (videoDur > 0) {
      return { currentTime: Math.max(0, Math.min(videoDur, videoCur)), duration: videoDur };
    }

    return { currentTime: 0, duration: 0 };
  }

  function extractPlayer() {
    const bar = document.querySelector("ytmusic-player-bar");
    const video = document.querySelector("video.html5-main-video") || document.querySelector("video");
    const moviePlayer = getPlayerApi(bar);
    const titleEl =
      bar &&
      (bar.querySelector(".title.ytmusic-player-bar") ||
        bar.querySelector("yt-formatted-string.title"));
    const bylineEl =
      bar &&
      (bar.querySelector(".byline.ytmusic-player-bar") ||
        bar.querySelector(".subtitle yt-formatted-string.byline") ||
        bar.querySelector(".subtitle"));

    const title = cleanText(titleEl);
    const bylineRaw = cleanText(bylineEl);
    const subtitleLinks = bylineEl ? extractTextLinks(bylineEl) : [];
    const parts = bylineRaw
      .split("•")
      .map(s => s.trim())
      .filter(Boolean);
    const artist = parts[0] || "";
    const album = parts[1] || "";

    const artwork = bar ? getImgSrc(bar) : null;
    const { currentTime, duration } = getPlayerTiming(bar, moviePlayer, video);
    const isPlaying = video ? !video.paused && !video.ended && video.readyState > 1 : false;

    let volume = 100;
    let isMuted = false;
    if (moviePlayer && typeof moviePlayer.getVolume === "function") {
      try {
        volume = Math.round(moviePlayer.getVolume());
        isMuted = !!moviePlayer.isMuted();
      } catch (_) {}
    } else if (video) {
      volume = Math.round((video.volume || 0) * 100);
      isMuted = !!video.muted;
    }

    let likeStatus = "none";
    if (bar) {
      const likeBtn = bar.querySelector(
        "ytmusic-like-button-renderer #button-shape-like button, ytmusic-like-button-renderer .like button"
      );
      const dislikeBtn = bar.querySelector(
        "ytmusic-like-button-renderer #button-shape-dislike button, ytmusic-like-button-renderer .dislike button"
      );
      if (likeBtn && likeBtn.getAttribute("aria-pressed") === "true") {
        likeStatus = "like";
      } else if (dislikeBtn && dislikeBtn.getAttribute("aria-pressed") === "true") {
        likeStatus = "dislike";
      }
    }

    let repeatMode = "off";
    if (bar) {
      const attr = (
        bar.getAttribute("repeat-mode") ||
        bar.getAttribute("repeat-mode_") ||
        ""
      ).toUpperCase();
      if (attr === "ALL") repeatMode = "all";
      else if (attr === "ONE") repeatMode = "one";
      else {
        const repBtn = bar.querySelector(".repeat");
        const label = (
          (repBtn && (repBtn.getAttribute("aria-label") || repBtn.getAttribute("title"))) ||
          ""
        ).toLowerCase();
        if (label.includes("repeat one")) repeatMode = "one";
        else if (label.includes("repeat all")) repeatMode = "all";
      }
    }

    let isShuffled = false;
    if (bar) {
      const shufBtn = bar.querySelector(".shuffle button, .shuffle");
      if (shufBtn) {
        isShuffled = shufBtn.getAttribute("aria-pressed") === "true";
      }
    }

    let playbackMode = "song";
    let canToggleVideo = false;
    const inVideoEmbed = !!(document.body && document.body.classList.contains("ytm-video-embed-mode"));
    const avToggle = document.querySelector("ytmusic-av-toggle");
    if (avToggle && (inVideoEmbed || !avToggle.hasAttribute("hidden"))) {
      const disabled =
        avToggle.hasAttribute("toggle-disabled") ||
        avToggle.getAttribute("aria-disabled") === "true";
      canToggleVideo = !disabled;
      const modeAttr = (avToggle.getAttribute("playback-mode") || "").toUpperCase();
      const videoBtn = avToggle.querySelector(".video-button");
      if (
        modeAttr.includes("OMV") ||
        modeAttr.includes("VIDEO") ||
        avToggle.hasAttribute("video-mode") ||
        (videoBtn && videoBtn.getAttribute("aria-pressed") === "true")
      ) {
        playbackMode = "video";
      }
    }

    let videoId = null;
    try {
      const fromData =
        moviePlayer && typeof moviePlayer.getVideoData === "function"
          ? moviePlayer.getVideoData()?.video_id
          : null;
      const fromResp =
        !fromData && moviePlayer && typeof moviePlayer.getPlayerResponse === "function"
          ? moviePlayer.getPlayerResponse()?.videoDetails?.videoId
          : null;
      const fromBar =
        !fromData && !fromResp && bar
          ? bar.currentItem?.playlistPanelVideoRenderer?.videoId ||
            bar.playerBarData?.videoId ||
            null
          : null;
      const fromUrl =
        !fromData && !fromResp && !fromBar && window.location.pathname.startsWith("/watch")
          ? new URLSearchParams(window.location.search).get("v")
          : null;
      const candidate = String(fromData || fromResp || fromBar || fromUrl || "").trim();
      if (/^[A-Za-z0-9_-]{8,20}$/.test(candidate)) {
        videoId = candidate;
      }
    } catch (_) {}

    const hasMedia = !!(title || duration > 0);

    return {
      has_media: hasMedia,
      title,
      artist,
      album,
      video_id: videoId,
      subtitle_links: subtitleLinks,
      artwork_url: artwork,
      is_playing: isPlaying,
      current_time: currentTime,
      duration,
      volume: Math.max(0, Math.min(100, volume)),
      is_muted: isMuted,
      like_status: likeStatus,
      repeat_mode: repeatMode,
      is_shuffled: isShuffled,
      playback_mode: playbackMode,
      can_toggle_video: canToggleVideo,
    };
  }

  function extractChips(root) {
    if (!root) return [];
    const chips = [];
    const seen = new Set();
    const els = root.querySelectorAll("ytmusic-chip-cloud-chip-renderer");
    for (const el of els) {
      if (isHiddenEl(el)) continue;
      const clickable = el.querySelector("a, button") || el;
      const label = cleanText(clickable);
      if (!label || seen.has(label)) continue;
      seen.add(label);
      const selected =
        el.hasAttribute("is-selected") ||
        clickable.getAttribute("aria-selected") === "true" ||
        el.classList.contains("iron-selected");
      chips.push({
        id: registerAction(clickable),
        label,
        selected,
      });
      if (chips.length >= 16) break;
    }
    return chips;
  }

  function extractHeaderActions(headerEl) {
    const actions = [];
    const seenLabels = new Set();
    const usedEls = new Set();

    function pushAction(el, label, kind, isActive = false) {
      if (!el || usedEls.has(el)) return;
      const clean = (label || "").replace(/\s+/g, " ").trim();
      if (!clean) return;
      const key = clean.toLowerCase();
      if (seenLabels.has(key)) return;
      seenLabels.add(key);
      usedEls.add(el);
      actions.push({
        id: registerAction(el),
        label: clean,
        kind,
        is_active: !!isActive,
      });
    }

    const btnNodes = headerEl.querySelectorAll(
      "ytmusic-play-button-renderer, yt-button-renderer, ytmusic-toggle-button-renderer, ytmusic-subscribe-button-renderer, ytmusic-menu-renderer, button"
    );

    for (const node of btnNodes) {
      if (isHiddenEl(node)) continue;
      const tag = node.tagName.toLowerCase();

      if (tag === "ytmusic-subscribe-button-renderer") {
        const btn = node.querySelector("button") || node;
        const txt = cleanText(btn) || btn.getAttribute("aria-label") || "Subscribe";
        const subscribed =
          node.hasAttribute("subscribed") ||
          btn.getAttribute("aria-pressed") === "true" ||
          txt.toLowerCase().startsWith("subscribed");
        pushAction(btn, txt, "toggle", subscribed);
        continue;
      }

      if (tag === "ytmusic-menu-renderer") {
        const btn =
          node.querySelector(
            "button[aria-label*='Action'], button[aria-label*='More'], yt-icon-button button, button"
          ) || node;
        pushAction(btn, "More", "menu", false);
        continue;
      }

      if (tag === "ytmusic-play-button-renderer") {
        const btn = node.querySelector("button") || node;
        pushAction(btn, "Play", "primary", false);
        continue;
      }

      if (tag === "ytmusic-toggle-button-renderer") {
        const btn = node.querySelector("button") || node;
        const txt = cleanText(btn) || btn.getAttribute("aria-label") || "";
        const lower = txt.toLowerCase();
        if (lower.includes("library") || lower.includes("save") || lower.includes("saved")) {
          const active =
            btn.getAttribute("aria-pressed") === "true" ||
            lower.includes("saved") ||
            lower.includes("remove");
          pushAction(btn, active ? "In Library" : "Save to Library", "toggle", active);
        }
        continue;
      }

      if (tag === "yt-button-renderer") {
        if (node.closest("ytmusic-subscribe-button-renderer, ytmusic-menu-renderer")) continue;
        const btn = node.querySelector("button, a") || node;
        const txt = cleanText(btn) || btn.getAttribute("aria-label") || "";
        const lower = txt.toLowerCase();
        if (
          !txt ||
          lower === "more" ||
          lower === "less" ||
          lower.includes("read more") ||
          lower.includes("thumbnail")
        ) {
          continue;
        }
        if (lower.includes("edit") || lower.includes("save") || lower.includes("share")) {
          pushAction(btn, txt, "secondary", false);
        } else if (lower.includes("play") || lower === "shuffle") {
          pushAction(btn, txt, actions.length === 0 ? "primary" : "secondary", false);
        } else if (lower.includes("radio") || lower.includes("mix")) {
          pushAction(btn, txt, "secondary", false);
        }
        continue;
      }

      if (tag === "button") {
        if (
          node.closest(
            "ytmusic-subscribe-button-renderer, ytmusic-menu-renderer, yt-button-renderer, ytmusic-toggle-button-renderer, ytmusic-play-button-renderer"
          )
        ) {
          continue;
        }
        const raw = (node.getAttribute("aria-label") || "") + " " + cleanText(node);
        const lower = raw.toLowerCase();
        if (lower.includes("thumbnail")) continue;
        if (lower.includes("action menu") || lower.includes("more actions")) {
          pushAction(node, "More", "menu", false);
        } else if (lower.includes("edit")) {
          pushAction(node, cleanText(node) || "Edit playlist", "secondary", false);
        } else if (lower.includes("share")) {
          pushAction(node, cleanText(node) || "Share", "secondary", false);
        } else if (lower.includes("shuffle")) {
          pushAction(node, "Shuffle", actions.length === 0 ? "primary" : "secondary", false);
        } else if (lower.includes("radio") || lower.includes("mix")) {
          pushAction(node, "Radio", "secondary", false);
        } else if (lower.includes("play")) {
          pushAction(node, "Play", "primary", false);
        } else if (lower.includes("subscribe")) {
          const active =
            node.getAttribute("aria-pressed") === "true" || lower.includes("subscribed");
          pushAction(node, cleanText(node) || "Subscribe", "toggle", active);
        }
      }
    }

    return actions;
  }

  function extractHeaderArtwork(headerEl) {
    if (!headerEl) return null;

    // 1. Prefer the primary header cover thumbnail (skipping the tiny .strapline-thumbnail artist avatar!)
    const primaryThumbSelectors = [
      ".thumbnail ytmusic-thumbnail-renderer",
      "ytmusic-thumbnail-renderer.thumbnail",
      "#thumbnail ytmusic-thumbnail-renderer",
      ".thumbnail img",
      "#thumbnail img",
      "ytmusic-fullbleed-thumbnail-renderer",
    ];
    for (const sel of primaryThumbSelectors) {
      const node = headerEl.querySelector(sel);
      if (node && !node.closest(".strapline-thumbnail")) {
        const src = getImgSrc(node);
        if (src) return src;
      }
    }

    // 2. Check Polymer data directly on headerEl.data.thumbnail (ignoring straplineThumbnail)
    const data = headerEl.data || (headerEl.__data && headerEl.__data.data) || headerEl.__data;
    if (data) {
      const thumbData =
        data.thumbnail ||
        data.foregroundThumbnail ||
        (data.thumbnailRenderer && data.thumbnailRenderer.musicThumbnailRenderer);
      if (thumbData) {
        const src = findBestThumbnailInObject(thumbData);
        if (src) return src;
      }
    }

    // 3. Last resort: any non-strapline thumbnail inside the header
    const allThumbs = headerEl.querySelectorAll("ytmusic-thumbnail-renderer, img");
    for (const node of allThumbs) {
      if (node.closest && node.closest(".strapline-thumbnail, ytmusic-menu-renderer")) continue;
      const src = getImgSrc(node);
      if (src) return src;
    }

    return null;
  }

  function extractHeader(root) {
    if (!root) return null;
    const headerEl = Array.from(
      root.querySelectorAll(
        "ytmusic-responsive-header-renderer, ytmusic-detail-header-renderer, ytmusic-immersive-header-renderer, ytmusic-visual-header-renderer"
      )
    ).find(el => !el.hasAttribute("hidden"));
    if (!headerEl) return null;

    const title = cleanText(headerEl.querySelector("h1, .title"));
    if (!title) return null;

    const straplineEl = headerEl.querySelector(".strapline-text, .subtitle, .second-subtitle");
    const subtitle = cleanText(headerEl.querySelector(".subtitle, .second-subtitle, .strapline-text"));
    const subtitleLinks = extractTextLinks(
      headerEl.querySelector(".strapline-text") || straplineEl
    );
    const description = cleanText(
      headerEl.querySelector(".description, ytmusic-description-shelf-renderer .description")
    );
    const artwork = extractHeaderArtwork(headerEl);
    const tag = headerEl.tagName.toLowerCase();
    const isArtist = tag.includes("immersive") || tag.includes("visual");

    let kind = "COLLECTION";
    if (isArtist) kind = "ARTIST";
    else if (
      subtitle.toLowerCase().includes("album") ||
      subtitle.toLowerCase().includes("single") ||
      subtitle.toLowerCase().includes("ep")
    ) {
      kind = "ALBUM";
    } else if (
      subtitle.toLowerCase().includes("playlist") ||
      window.location.pathname.startsWith("/playlist")
    ) {
      kind = "PLAYLIST";
    }

    return {
      kind,
      title,
      subtitle,
      subtitle_links: subtitleLinks,
      description: description.slice(0, 280),
      artwork_url: artwork,
      is_circular: isArtist,
      actions: extractHeaderActions(headerEl),
    };
  }

  function findMenuButton(el) {
    if (!el || !el.querySelector) return null;
    return (
      el.querySelector(
        "ytmusic-menu-renderer button[aria-label*='Action'], ytmusic-menu-renderer button[aria-label*='More']"
      ) ||
      el.querySelector("ytmusic-menu-renderer yt-icon-button button, ytmusic-menu-renderer button") ||
      el.querySelector("button[aria-label*='Action menu'], button[aria-label*='More actions']")
    );
  }

  function parseTwoRowItem(el, allowHiddenAncestor = false) {
    if (!allowHiddenAncestor && isHiddenEl(el)) return null;
    const titleLink = el.querySelector(".title a, a.yt-simple-endpoint.title, .title");
    const title = cleanText(titleLink || el.querySelector(".title"));
    if (!title) return null;

    const subtitleEl = el.querySelector(".subtitle");
    const subtitle = cleanText(subtitleEl);
    const metaLinks = extractTextLinks(subtitleEl);
    const artwork = getImgSrc(el);
    const href = extractEndpointHref(el);
    const path = cleanHrefPath(href);
    const isNewPlaylist =
      title.toLowerCase() === "new playlist" || !!el.querySelector("[aria-label*='New playlist']");

    const linkEl =
      el.querySelector(".title a.yt-simple-endpoint[href], a.yt-simple-endpoint[href]") || titleLink;
    const playBtn = el.querySelector(
      "ytmusic-play-button-renderer, .play-button, button[aria-label*='Play']"
    );
    const menuBtn = isNewPlaylist ? null : findMenuButton(el);
    const clickTarget = linkEl || playBtn || el;

    const isCircular =
      subtitle.toLowerCase().includes("subscriber") ||
      subtitle.toLowerCase().includes("monthly audience") ||
      subtitle.toLowerCase() === "artist" ||
      !!el.querySelector("[thumbnail-crop-style='MUSIC_THUMBNAIL_CROP_CIRCLE']");

    const isExplicit = !!el.querySelector(
      "ytmusic-inline-badge-renderer[aria-label*='Explicit'], [title='Explicit']"
    );

    return {
      id: registerAction(clickTarget),
      play_id: playBtn && !isNewPlaylist ? registerAction(playBtn) : null,
      add_id: null,
      like_id: null,
      dislike_id: null,
      like_status: "none",
      menu_id: menuBtn ? registerAction(menuBtn) : null,
      title,
      subtitle,
      secondary: "",
      meta_links: metaLinks,
      duration: "",
      artwork_url: artwork,
      href,
      is_explicit: isExplicit,
      is_playing: false,
      is_circular: isCircular,
      is_new_playlist: isNewPlaylist,
      is_browse_item: isBrowsePath(path),
      badge: "",
    };
  }

  function parseListItem(el, allowHiddenAncestor = false) {
    if (!allowHiddenAncestor && isHiddenEl(el)) return null;
    const flexCols = Array.from(
      el.querySelectorAll(".flex-columns yt-formatted-string, .flex-columns .flex-column")
    );
    let title = "";
    let subtitle = "";
    let secondary = "";

    const titleCol = el.querySelector(".title-column, .title.ytmusic-responsive-list-item-renderer");
    if (titleCol) {
      title = cleanText(titleCol);
    } else if (flexCols[0]) {
      title = cleanText(flexCols[0]);
    }
    if (!title) return null;

    const secContainer = el.querySelector(".secondary-flex-columns");
    const rawSecCols = secContainer
      ? Array.from(secContainer.children).filter(c => !isHiddenEl(c))
      : [];
    const seenColText = new Set();
    const secTexts = [];
    for (const col of rawSecCols) {
      const t = cleanText(col);
      if (t && !seenColText.has(t)) {
        seenColText.add(t);
        secTexts.push(t);
      }
    }

    let metaLinks = [];
    if (secContainer) {
      metaLinks = extractTextLinks(secContainer);
    }
    if (secTexts.length > 0) {
      subtitle = secTexts[0];
      if (secTexts.length > 1) {
        secondary = secTexts[1];
      }
    } else if (flexCols.length > 1) {
      subtitle = cleanText(flexCols[1]);
      if (flexCols.length > 2) {
        const s2 = cleanText(flexCols[2]);
        if (s2 !== subtitle) secondary = s2;
      }
      if (metaLinks.length === 0) {
        metaLinks = extractTextLinks(flexCols[1]);
      }
    }

    let duration = "";
    const fixedCols = Array.from(
      el.querySelectorAll(".fixed-columns yt-formatted-string, .fixed-column")
    );
    for (const fc of fixedCols) {
      const t = cleanText(fc);
      if (/^\d+:\d{2}(:\d{2})?$/.test(t)) {
        duration = t;
        break;
      }
    }
    if (!duration && subtitle) {
      const m = subtitle.match(/(\d+:\d{2}(?::\d{2})?)$/);
      if (m) {
        duration = m[1];
        subtitle = subtitle.replace(/[•·\-]\s*\d+:\d{2}(?::\d{2})?$/, "").trim();
      }
    }

    // Only extract artwork if the row actually has a thumbnail element (album tracks intentionally have none)
    const hasThumbEl = !!el.querySelector("ytmusic-thumbnail-renderer, .left-items img");
    const artwork = hasThumbEl ? getImgSrc(el) : null;

    const playBtn = el.querySelector("ytmusic-play-button-renderer, .play-button");
    const linkEl = el.querySelector(".title-column a[href], a.yt-simple-endpoint[href]");
    const href = extractEndpointHref(el);
    const path = cleanHrefPath(href);
    const isBrowseItem = isBrowsePath(path);

    const likeBtn = el.querySelector(
      "ytmusic-like-button-renderer #button-shape-like button, ytmusic-like-button-renderer .like button"
    );
    const dislikeBtn = el.querySelector(
      "ytmusic-like-button-renderer #button-shape-dislike button, ytmusic-like-button-renderer .dislike button"
    );
    let likeStatus = "none";
    if (likeBtn && likeBtn.getAttribute("aria-pressed") === "true") likeStatus = "like";
    else if (dislikeBtn && dislikeBtn.getAttribute("aria-pressed") === "true") likeStatus = "dislike";

    const menuBtn = findMenuButton(el);

    let addBtn = null;
    const actionBtns = el.querySelectorAll("yt-button-renderer button, button");
    for (const btn of actionBtns) {
      if (btn.closest("ytmusic-like-button-renderer, ytmusic-menu-renderer")) continue;
      if (isHiddenEl(btn)) continue;
      const lbl = ((btn.getAttribute("aria-label") || "") + " " + cleanText(btn)).toLowerCase();
      if (lbl.includes("add") && !lbl.includes("address")) {
        addBtn = btn;
        break;
      }
    }

    const primaryTarget = isBrowseItem ? linkEl || el : playBtn || linkEl || el;

    const isExplicit = !!el.querySelector(
      "ytmusic-inline-badge-renderer[aria-label*='Explicit'], [title='Explicit']"
    );
    const playState =
      (playBtn && playBtn.getAttribute("state")) || el.getAttribute("play-button-state") || "";
    const isPlaying = playState === "playing" || el.classList.contains("playing");

    return {
      id: registerAction(primaryTarget),
      play_id: playBtn ? registerAction(playBtn) : null,
      add_id: addBtn ? registerAction(addBtn) : null,
      like_id: likeBtn ? registerAction(likeBtn) : null,
      dislike_id: dislikeBtn ? registerAction(dislikeBtn) : null,
      like_status: likeStatus,
      menu_id: menuBtn ? registerAction(menuBtn) : null,
      title,
      subtitle,
      secondary,
      meta_links: metaLinks,
      duration,
      artwork_url: artwork,
      href,
      is_explicit: isExplicit,
      is_playing: isPlaying,
      is_circular: false,
      is_new_playlist: false,
      is_browse_item: isBrowseItem,
      badge: "",
    };
  }

  function extractShelfMoreAction(shelf, tag, allowHiddenAncestor = false) {
    const empty = {
      more_id: null,
      more_label: "",
      more_href: null,
      more_is_footer: false,
    };
    if (!shelf) return empty;

    if (tag === "ytmusic-shelf-renderer") {
      const moreContainers = [
        shelf.querySelector(":scope > .more-button, .more-button"),
        shelf.querySelector(":scope > #bottom-button, #bottom-button"),
        shelf.querySelector(":scope > .bottom-text, yt-formatted-string.bottom-text"),
      ].filter(Boolean);

      for (const box of moreContainers) {
        if (box.hasAttribute("hidden")) continue;
        if (!allowHiddenAncestor && isHiddenEl(box)) continue;
        const anchor = box.querySelector("a.yt-simple-endpoint[href], a[href]");
        const btn = box.querySelector("button");
        const target = btn || anchor;
        if (!target || target.hasAttribute("hidden")) continue;
        if (!allowHiddenAncestor && isHiddenEl(target)) continue;

        const label =
          cleanText(btn || anchor || box) ||
          (target.getAttribute && target.getAttribute("aria-label")) ||
          "Show more";
        let href = anchor ? anchor.getAttribute("href") : null;
        const data = shelf.data || (shelf.__data && shelf.__data.data) || shelf.__data;
        const ep =
          (anchor && anchor.data && anchor.data.navigationEndpoint) ||
          (data && data.bottomEndpoint) ||
          (data &&
            data.moreContentButton &&
            data.moreContentButton.buttonRenderer &&
            data.moreContentButton.buttonRenderer.navigationEndpoint);
        if (!href && ep) href = hrefFromEndpoint(ep);
        if (href && ep) cacheEndpoint(href, ep);
        const clean = href ? cleanHrefPath(href) : null;

        return {
          more_id: registerAction(target),
          more_label: label,
          more_href: clean && isBrowsePath(clean) ? clean : null,
          more_is_footer: true,
        };
      }

      const titleAnchor = shelf.querySelector(
        ".header .title a.yt-simple-endpoint[href], h2.title a.yt-simple-endpoint[href]"
      );
      if (
        titleAnchor &&
        !titleAnchor.hasAttribute("hidden") &&
        (allowHiddenAncestor || !isHiddenEl(titleAnchor))
      ) {
        const clean = cleanHrefPath(titleAnchor.getAttribute("href"));
        if (clean && isBrowsePath(clean)) {
          const data = shelf.data || (shelf.__data && shelf.__data.data) || shelf.__data;
          const ep =
            (titleAnchor.data && titleAnchor.data.navigationEndpoint) ||
            (data && data.bottomEndpoint) ||
            (data &&
              data.title &&
              data.title.runs &&
              data.title.runs[0] &&
              data.title.runs[0].navigationEndpoint);
          if (ep) cacheEndpoint(clean, ep);
          return {
            more_id: registerAction(titleAnchor),
            more_label: "Show all",
            more_href: clean,
            more_is_footer: true,
          };
        }
      }
    }

    if (tag === "ytmusic-carousel-shelf-renderer") {
      const headerMore = shelf.querySelector(
        "ytmusic-carousel-shelf-basic-header-renderer #more-content-button"
      );
      if (
        headerMore &&
        !headerMore.hasAttribute("hidden") &&
        (allowHiddenAncestor || !isHiddenEl(headerMore))
      ) {
        const target = headerMore.querySelector("button, a.yt-simple-endpoint[href], a[href]");
        if (target && !target.hasAttribute("hidden") && (allowHiddenAncestor || !isHiddenEl(target))) {
          const label =
            cleanText(target) ||
            (target.getAttribute && target.getAttribute("aria-label")) ||
            "More";
          const titleAnchor = shelf.querySelector(
            "ytmusic-carousel-shelf-basic-header-renderer .title a.yt-simple-endpoint[href]"
          );
          const rawHref =
            (target.getAttribute && target.getAttribute("href")) ||
            (titleAnchor && titleAnchor.getAttribute("href")) ||
            null;
          const clean = rawHref ? cleanHrefPath(rawHref) : null;
          return {
            more_id: registerAction(target),
            more_label: label,
            more_href: clean && isBrowsePath(clean) ? clean : null,
            more_is_footer: false,
          };
        }
      }
    }

    return empty;
  }

  function extractShelvesFromContainer(root, route, insidePlayerPage = false, pageHeading = "") {
    if (!root) return [];
    const shelves = [];
    const seenNodes = new Set();
    const allowHiddenAncestor = !insidePlayerPage && isPlayerPageOpen();

    const selector =
      route === "playlist" && !insidePlayerPage
        ? "ytmusic-playlist-shelf-renderer, ytmusic-shelf-renderer"
        : "ytmusic-card-shelf-renderer, ytmusic-music-card-shelf-renderer, ytmusic-carousel-shelf-renderer, ytmusic-shelf-renderer, ytmusic-playlist-shelf-renderer, ytmusic-grid-renderer";

    const shelfEls = Array.from(root.querySelectorAll(selector));

    for (const shelf of shelfEls) {
      if (shelf.hasAttribute("hidden")) continue;
      if (!allowHiddenAncestor && isHiddenEl(shelf)) continue;
      if (!insidePlayerPage && shelf.closest("ytmusic-player-page")) continue;

      let nested = false;
      for (const prev of seenNodes) {
        if (prev.contains(shelf)) {
          nested = true;
          break;
        }
      }
      if (nested) continue;
      seenNodes.add(shelf);

      const tag = shelf.tagName.toLowerCase();
      const titleEl = shelf.querySelector(
        "ytmusic-carousel-shelf-basic-header-renderer .title, ytmusic-card-shelf-header-basic-renderer .title, .header .title, h2.title, #header .title, #title"
      );
      const subtitleEl = shelf.querySelector(
        "ytmusic-carousel-shelf-basic-header-renderer .strapline, .header .strapline"
      );
      const title = cleanText(titleEl);
      const subtitle = cleanText(subtitleEl);
      const moreAction = insidePlayerPage
        ? { more_id: null, more_label: "", more_href: null, more_is_footer: false }
        : extractShelfMoreAction(shelf, tag, allowHiddenAncestor);

      if (tag === "ytmusic-card-shelf-renderer" || tag === "ytmusic-music-card-shelf-renderer") {
        const cardTitle = cleanText(
          shelf.querySelector(".main-card-content-container .title, .title a, .title")
        );
        const cardSubEl = shelf.querySelector(".main-card-content-container .subtitle, .subtitle");
        const cardSub = cleanText(cardSubEl);
        const cardArt = getImgSrc(shelf);
        const cardLink = shelf.querySelector(".title a[href], a.yt-simple-endpoint[href]");
        const href = extractEndpointHref(shelf);
        const path = cleanHrefPath(href);
        const isBrowse = isBrowsePath(path);
        const playBtn = shelf.querySelector(
          "ytmusic-play-button-renderer, button[aria-label*='Play']"
        );
        const menuBtn = findMenuButton(shelf);

        const items = [];
        if (cardTitle) {
          items.push({
            id: registerAction(isBrowse ? cardLink || shelf : playBtn || cardLink || shelf),
            play_id: playBtn ? registerAction(playBtn) : null,
            add_id: null,
            like_id: null,
            dislike_id: null,
            like_status: "none",
            menu_id: menuBtn ? registerAction(menuBtn) : null,
            title: cardTitle,
            subtitle: cardSub,
            secondary: "",
            meta_links: extractTextLinks(cardSubEl),
            duration: "",
            artwork_url: cardArt,
            href,
            is_explicit: false,
            is_playing: false,
            is_circular: false,
            is_new_playlist: false,
            is_browse_item: isBrowse,
            badge: "TOP RESULT",
          });
        }
        const subRows = Array.from(
          shelf.querySelectorAll("ytmusic-responsive-list-item-renderer")
        ).filter(el => !el.hasAttribute("hidden"));
        for (const r of subRows.slice(0, 10)) {
          const parsed = parseListItem(r, allowHiddenAncestor);
          if (parsed) items.push(parsed);
        }
        if (items.length > 0) {
          shelves.push({
            title: title || "Top result",
            subtitle: "",
            kind: "list",
            items,
            more_id: null,
            more_label: "",
            more_href: null,
            more_is_footer: false,
          });
        }
        continue;
      }

      const twoRows = Array.from(shelf.querySelectorAll("ytmusic-two-row-item-renderer")).filter(
        el => !el.hasAttribute("hidden") && (allowHiddenAncestor || !isHiddenEl(el))
      );
      const listRows = Array.from(
        shelf.querySelectorAll("ytmusic-responsive-list-item-renderer")
      ).filter(el => !el.hasAttribute("hidden") && (allowHiddenAncestor || !isHiddenEl(el)));

      if (route === "playlist" && !insidePlayerPage) {
        if (listRows.length > 0) {
          const items = [];
          for (const el of listRows.slice(0, 500)) {
            const item = parseListItem(el, allowHiddenAncestor);
            if (item) items.push(item);
          }
          if (items.length > 0) {
            const defaultTitle =
              tag === "ytmusic-playlist-shelf-renderer" ? "Playlist Tracks" : "Suggestions";
            shelves.push({
              title: title || defaultTitle,
              subtitle,
              kind: "list",
              items,
              ...moreAction,
            });
          }
        }
        continue;
      }

      const hasDedicatedPageHeading = !insidePlayerPage && !!pageHeading;

      if (twoRows.length > 0) {
        const items = [];
        for (const el of twoRows.slice(0, 48)) {
          const item = parseTwoRowItem(el, allowHiddenAncestor);
          if (item) items.push(item);
        }
        if (items.length > 0) {
          const fallbackTitle = hasDedicatedPageHeading
            ? ""
            : route === "library_playlists"
              ? "Your Playlists"
              : "Featured";
          shelves.push({
            title: title || fallbackTitle,
            subtitle,
            kind: "grid",
            items,
            ...moreAction,
          });
        }
      } else if (listRows.length > 0) {
        const maxRows =
          route === "top_songs" || tag === "ytmusic-playlist-shelf-renderer" ? 500 : 120;
        const items = [];
        for (const el of listRows.slice(0, maxRows)) {
          const item = parseListItem(el, allowHiddenAncestor);
          if (item) items.push(item);
        }
        if (items.length > 0) {
          const fallbackTitle =
            route === "top_songs" || hasDedicatedPageHeading ? "" : "Tracks";
          shelves.push({
            title: title || fallbackTitle,
            subtitle,
            kind: "list",
            items,
            ...moreAction,
          });
        }
      }

      if (shelves.length >= 18) break;
    }

    return shelves;
  }

  function extractEmptyState(root) {
    if (!root) return null;
    const msgEl = Array.from(
      root.querySelectorAll("ytmusic-message-renderer, ytmusic-empty-state-renderer")
    ).find(el => !isHiddenEl(el) && !el.closest("ytmusic-player-page"));
    if (!msgEl) return null;

    const title = cleanText(msgEl.querySelector(".text, h2, yt-formatted-string.text"));
    const subtitle = cleanText(
      msgEl.querySelector(".subtext, .subtitle, yt-formatted-string.subtext")
    );
    if (!title && !subtitle) return null;
    return {
      title: title || "Nothing here yet",
      subtitle,
    };
  }

  function detectPageReady(root, isLoading, route, shelvesCount, hasEmptyMsg) {
    if (isLoading || !root) return false;
    if (root.querySelector("ytmusic-skeleton:not([hidden])")) return false;
    if (root.querySelector("tp-yt-paper-spinner-lite[active]")) return false;

    const hasStructure = !!root.querySelector(
      "ytmusic-section-list-renderer, ytmusic-single-column-browse-results-renderer, ytmusic-two-column-browse-results-renderer, ytmusic-tabbed-search-results-renderer, ytmusic-message-renderer"
    );
    if (!hasStructure) return false;

    if (route === "search" && shelvesCount === 0 && !hasEmptyMsg) {
      if (Date.now() - lastUrlChangedAt < 2200) {
        return false;
      }
    }
    return true;
  }

  function detectHasMore(root) {
    if (!root) return false;
    const conts = Array.from(root.querySelectorAll("ytmusic-continuation-item-renderer")).filter(
      el => !isHiddenEl(el) && !el.closest("ytmusic-player-page")
    );
    for (const c of conts) {
      const data = c.data || (c.__data && c.__data.data);
      if (data && (data.continuationEndpoint || data.button)) return true;
      if (c.querySelector("tp-yt-paper-spinner-lite[active], yt-button-renderer")) return true;
    }
    return false;
  }

  function extractPopupMenu() {
    const out = [];
    const popups = Array.from(document.querySelectorAll("ytmusic-menu-popup-renderer")).filter(
      p => !isHiddenEl(p)
    );
    if (popups.length === 0) return out;
    const popup = popups[popups.length - 1];
    const items = popup.querySelectorAll(
      "ytmusic-menu-navigation-item-renderer, ytmusic-menu-service-item-renderer, ytmusic-toggle-menu-service-item-renderer"
    );
    for (const item of items) {
      if (isHiddenEl(item)) continue;
      const label =
        cleanText(item.querySelector("yt-formatted-string.text, .text, a")) || cleanText(item);
      if (!label) continue;
      const target = item.querySelector("a, tp-yt-paper-item") || item;
      out.push({
        id: registerAction(target),
        label,
      });
    }
    return out;
  }

  function extractAddToPlaylist() {
    const out = [];
    const dialog = Array.from(
      document.querySelectorAll("ytmusic-add-to-playlist-renderer")
    ).find(d => !isHiddenEl(d));
    if (!dialog) return out;

    const options = dialog.querySelectorAll("ytmusic-playlist-add-to-option-renderer");
    for (const opt of options) {
      if (isHiddenEl(opt)) continue;
      const title = cleanText(opt.querySelector("#title, yt-formatted-string.title"));
      if (!title) continue;
      const subtitle = cleanText(opt.querySelector("#byline, .subtitle"));
      const target = opt.querySelector("button, #content") || opt;
      out.push({
        id: registerAction(target),
        title,
        subtitle,
      });
    }
    return out;
  }

  /**
   * Captures YouTube Music confirmation dialogs (such as "Unsubscribe from Artist?" or
   * "Delete playlist?") so GPUI can render a native confirmation modal instead of hanging.
   */
  function extractConfirmDialog() {
    const dialogs = Array.from(document.querySelectorAll("yt-confirm-dialog-renderer")).filter(
      d => !isHiddenEl(d)
    );
    if (dialogs.length === 0) return null;
    const dlg = dialogs[dialogs.length - 1];
    const confirmBtn = dlg.querySelector("#confirm-button button, #confirm-button a, #confirm-button");
    if (!confirmBtn) return null;
    const cancelBtn = dlg.querySelector("#cancel-button button, #cancel-button a, #cancel-button");
    const title = cleanText(dlg.querySelector("#title, .title"));
    const body = cleanText(dlg.querySelector("#scroller, .line-text"));
    return {
      title: title || "Confirm action",
      body,
      confirm_id: registerAction(confirmBtn),
      confirm_label: cleanText(confirmBtn) || "Confirm",
      cancel_id: cancelBtn ? registerAction(cancelBtn) : null,
      cancel_label: (cancelBtn && cleanText(cancelBtn)) || "Cancel",
    };
  }

  /**
   * Captures YouTube Music's Share modal (`yt-unified-share-panel-renderer`, `yt-copy-link-renderer`,
   * or playlist share dialogs inside `tp-yt-paper-dialog` / `ytmusic-dialog`) so GPUI can render
   * a native TIDAL-styled Share popup with one-click Copy Link and share targets.
   */
  function extractShareDialog() {
    let panels = Array.from(
      document.querySelectorAll("yt-unified-share-panel-renderer, yt-copy-link-renderer")
    ).filter(p => !isHiddenEl(p));

    if (panels.length === 0) {
      // Also check open dialogs whose heading mentions "Share" or that contain a share URL input
      const openDialogs = Array.from(
        document.querySelectorAll("tp-yt-paper-dialog, ytmusic-dialog")
      ).filter(d => {
        if (isHiddenEl(d)) return false;
        if (d.tagName.toLowerCase() === "tp-yt-paper-dialog" && d.opened === false) return false;
        const txt = cleanText(d.querySelector("#title, h2, .title")).toLowerCase();
        return (
          txt.includes("share") ||
          !!d.querySelector("input#share-url, yt-copy-link-renderer, yt-share-target-renderer")
        );
      });
      if (openDialogs.length > 0) {
        panels = [openDialogs[openDialogs.length - 1]];
      }
    }

    if (panels.length === 0) return null;

    const panel =
      panels.find(p => p.tagName.toLowerCase() === "yt-unified-share-panel-renderer") ||
      panels[panels.length - 1];

    const paperDialog = panel.closest && panel.closest("tp-yt-paper-dialog");
    if (paperDialog && paperDialog.opened === false) {
      return null;
    }

    let url = "";
    const inputs = panel.querySelectorAll("input");
    for (const inp of inputs) {
      const val = typeof inp.value === "string" ? inp.value.trim() : "";
      if (val.startsWith("http://") || val.startsWith("https://")) {
        url = val;
        break;
      }
    }

    if (!url) {
      const copyEl =
        panel.tagName.toLowerCase() === "yt-copy-link-renderer"
          ? panel
          : panel.querySelector("yt-copy-link-renderer");
      const copyData = copyEl && (copyEl.data || (copyEl.__data && copyEl.__data.data));
      if (copyData && typeof copyData.shortUrl === "string" && copyData.shortUrl.startsWith("http")) {
        url = copyData.shortUrl.trim();
      }
    }

    if (!url) {
      // Bounded BFS over Polymer `.data` to find `shortUrl` or any YouTube share URL
      const roots = [
        panel.data,
        panel.__data && panel.__data.data,
        panel.__data,
        paperDialog && paperDialog.data,
      ].filter(Boolean);
      const visited = new Set();
      const queue = [...roots];
      let nodes = 0;
      while (queue.length > 0 && nodes < 500 && !url) {
        const cur = queue.shift();
        if (!cur || typeof cur !== "object" || visited.has(cur)) continue;
        if (typeof Node !== "undefined" && cur instanceof Node) continue;
        visited.add(cur);
        nodes++;
        if (typeof cur.shortUrl === "string" && cur.shortUrl.startsWith("http")) {
          url = cur.shortUrl.trim();
          break;
        }
        if (Array.isArray(cur)) {
          for (const item of cur.slice(0, 12)) {
            if (item && typeof item === "object") queue.push(item);
          }
        } else {
          for (const k of Object.keys(cur)) {
            if (k === "trackingParams" || k === "thumbnails" || k.startsWith("__")) continue;
            const v = cur[k];
            if (
              typeof v === "string" &&
              (v.startsWith("https://music.youtube.com/") || v.startsWith("https://youtu.be/"))
            ) {
              url = v.trim();
              break;
            }
            if (v && typeof v === "object") queue.push(v);
          }
        }
      }
    }

    if (!url && window.location.pathname.startsWith("/playlist")) {
      url = window.location.href;
    }

    if (!url) return null;

    const title = cleanText(panel.querySelector("#title, h2, yt-formatted-string#title")) || "Share";
    const copyBtn = panel.querySelector(
      "#copy-button button, #copy-button yt-button-renderer button, button[aria-label*='Copy']"
    );
    const closeBtn =
      panel.querySelector("#close-button button, button[aria-label='Close'], button[aria-label='Cancel']") ||
      (paperDialog &&
        paperDialog.querySelector("#close-button button, button[aria-label='Close'], button[aria-label='Cancel']"));

    const targets = [];
    const seenLabels = new Set();
    const targetEls = panel.querySelectorAll("yt-share-target-renderer");
    for (const t of targetEls) {
      if (isHiddenEl(t)) continue;
      const btn = t.querySelector("button, a, #target") || t;
      const label =
        cleanText(t.querySelector("#title, yt-formatted-string")) ||
        (btn.getAttribute && btn.getAttribute("aria-label")) ||
        cleanText(t);
      if (!label || seenLabels.has(label.toLowerCase())) continue;
      seenLabels.add(label.toLowerCase());

      let targetUrl = null;
      const anchor = t.querySelector("a[href]");
      if (anchor && anchor.getAttribute("href")) {
        targetUrl = anchor.getAttribute("href");
      } else {
        const td = t.data || (t.__data && t.__data.data) || t.__data;
        const nav = td && (td.navigationEndpoint || td.serviceEndpoint);
        if (nav && nav.urlEndpoint && typeof nav.urlEndpoint.url === "string") {
          targetUrl = nav.urlEndpoint.url;
        }
      }

      targets.push({
        id: registerAction(btn),
        label,
        url: targetUrl,
      });
      if (targets.length >= 12) break;
    }

    return {
      title,
      url,
      targets,
      copy_id: copyBtn ? registerAction(copyBtn) : null,
      close_id: closeBtn ? registerAction(closeBtn) : null,
    };
  }

  let headlessCreateInFlight = false;

  /**
   * Captures YouTube Music's Edit Playlist modal (`ytmusic-playlist-form`) so GPUI can render
   * a native TIDAL-styled Edit Playlist modal and save edits back into the real webapp form.
   */
  function extractPlaylistFormDialog() {
    if (headlessCreateInFlight) return null;
    const forms = Array.from(document.querySelectorAll("ytmusic-playlist-form")).filter(f => {
      if (isHiddenEl(f)) return false;
      const dlg = f.closest && f.closest("tp-yt-paper-dialog");
      if (dlg && dlg.opened === false) return false;
      return true;
    });
    if (forms.length === 0) return null;

    const form = forms[forms.length - 1];
    const titleInput =
      form.querySelector("#title-input input") ||
      form.querySelector("tp-yt-paper-input input") ||
      form.querySelector("input");
    const descInput =
      form.querySelector("#description-input textarea") ||
      form.querySelector("tp-yt-paper-textarea textarea") ||
      form.querySelector("textarea");

    const heading =
      cleanText(form.querySelector("h2, .header, .title, yt-formatted-string.title")) ||
      "Edit Playlist";

    let privacy = "private";
    const dropTxt = cleanText(form.querySelector("ytmusic-dropdown-renderer")).toLowerCase();
    if (dropTxt.includes("public")) privacy = "public";
    else if (dropTxt.includes("unlisted")) privacy = "unlisted";
    else if (dropTxt.includes("private")) privacy = "private";

    let submitLabel = "Save";
    const btns = form.querySelectorAll("yt-button-renderer button, button");
    for (const btn of btns) {
      const txt = cleanText(btn);
      const lower = txt.toLowerCase();
      if (lower === "save" || lower === "create") {
        submitLabel = txt;
        break;
      }
    }

    return {
      heading,
      title: titleInput && typeof titleInput.value === "string" ? titleInput.value : "",
      description: descInput && typeof descInput.value === "string" ? descInput.value : "",
      privacy,
      submit_label: submitLabel,
    };
  }

  function detectModalOpen() {
    const dialogs = document.querySelectorAll(
      "tp-yt-paper-dialog, ytmusic-dialog, ytmusic-playlist-form"
    );
    for (const d of dialogs) {
      if (isHiddenEl(d)) continue;
      if (d.tagName.toLowerCase() === "tp-yt-paper-dialog") {
        if (d.opened) return true;
      } else {
        return true;
      }
    }
    return false;
  }

  function extractSidebarPlaylists() {
    const out = [];
    const seen = new Set();
    const skip = new Set(["home", "explore", "library", "upgrade", "samples", "new playlist", "sign in"]);
    const entries = document.querySelectorAll("ytmusic-guide-renderer ytmusic-guide-entry-renderer");
    for (const entry of entries) {
      if (isHiddenEl(entry)) continue;
      const title = cleanText(entry.querySelector(".title, yt-formatted-string.title"));
      if (!title || skip.has(title.toLowerCase()) || seen.has(title)) continue;
      seen.add(title);
      const subtitle = cleanText(entry.querySelector(".subtitle, yt-formatted-string.subtitle"));
      const clickEl = entry.querySelector("tp-yt-paper-item, a") || entry;
      const href = extractEndpointHref(entry);
      out.push({
        id: registerAction(clickEl),
        title,
        subtitle,
        href,
      });
      if (out.length >= 35) break;
    }
    return out;
  }

  function getActiveQueueContainer() {
    const page = document.querySelector("ytmusic-player-page");
    const candidates = Array.from((page || document).querySelectorAll("ytmusic-player-queue"));
    return candidates.find(q => !isHiddenEl(q)) || candidates[0] || null;
  }

  function getAutoplayToggle() {
    const page = document.querySelector("ytmusic-player-page");
    if (!page) return null;
    const candidates = [
      page.querySelector("ytmusic-tab-renderer tp-yt-paper-toggle-button#automix"),
      page.querySelector("tp-yt-paper-toggle-button#automix"),
      page.querySelector(".autoplay tp-yt-paper-toggle-button"),
    ].filter(Boolean);
    return candidates.find(el => !isHiddenEl(el)) || candidates[0] || null;
  }

  function isAutoplayToggleChecked(toggle, queue) {
    if (toggle) {
      const pressed = toggle.getAttribute("aria-pressed");
      if (pressed === "true") return true;
      if (pressed === "false") return false;
      if (toggle.hasAttribute("checked") || toggle.checked === true) return true;
      if (toggle.hasAttribute("active")) return true;
      return false;
    }
    if (queue && queue.hasAttribute("should-hide-auto-play-content")) {
      return false;
    }
    return false;
  }

  function collectVisibleQueueItemsIn(container, limit = 60) {
    if (!container) return [];
    const out = [];
    const seenWrappers = new Set();
    const raw = container.querySelectorAll("ytmusic-player-queue-item");
    for (const el of raw) {
      if (el.hasAttribute("hidden")) continue;
      if (el.style && (el.style.display === "none" || el.style.visibility === "hidden")) continue;

      const wrapper = el.closest && el.closest("ytmusic-playlist-panel-video-wrapper-renderer");
      if (wrapper) {
        if (wrapper.hasAttribute("hidden") || seenWrappers.has(wrapper)) continue;
        // Skip hidden counterpart slot inside a Song/Video wrapper
        const counterpart = el.closest("#counterpart, [slot='counterpart']");
        if (counterpart) continue;
        try {
          const cs = window.getComputedStyle(el);
          if (cs && (cs.display === "none" || cs.visibility === "hidden")) continue;
        } catch (_) {}
        seenWrappers.add(wrapper);
      } else {
        try {
          const cs = window.getComputedStyle(el);
          if (cs && (cs.display === "none" || cs.visibility === "hidden")) continue;
        } catch (_) {}
      }

      out.push(el);
      if (out.length >= limit) break;
    }
    return out;
  }

  /**
   * Returns only the single active list of visible queue items, deduplicating hidden
   * Song/Video counterparts inside `ytmusic-playlist-panel-video-wrapper-renderer` so
   * "Play next" entries are never double-counted.
   */
  function getVisibleQueueItems() {
    const queue = getActiveQueueContainer();
    if (!queue) return [];
    const contents = queue.querySelector("#contents");
    if (!contents) return [];
    return collectVisibleQueueItemsIn(contents, 60);
  }

  function getVisibleAutoplayItems() {
    const queue = getActiveQueueContainer();
    if (!queue) return [];
    if (queue.hasAttribute("should-hide-auto-play-content")) return [];
    const automix = queue.querySelector("#automix-contents");
    if (!automix || automix.hasAttribute("hidden")) return [];
    try {
      const cs = window.getComputedStyle(automix);
      if (cs && (cs.display === "none" || cs.visibility === "hidden")) return [];
    } catch (_) {}
    return collectVisibleQueueItemsIn(automix, 50);
  }

  function extractQueueItemData(el) {
    const title = cleanText(el.querySelector(".song-title"));
    if (!title) return null;
    const bylineEl = el.querySelector(".byline");
    const artist = cleanText(bylineEl);
    const artistLinks = extractTextLinks(bylineEl);
    const duration = cleanText(el.querySelector(".duration"));
    const artwork = getImgSrc(el);
    const isPlaying =
      el.hasAttribute("selected") || el.getAttribute("play-button-state") === "playing";
    const playTarget =
      el.querySelector("ytmusic-play-button-renderer, .play-button, .left-items") || el;
    const menuBtn = findMenuButton(el);
    return {
      id: registerAction(playTarget),
      menu_id: menuBtn ? registerAction(menuBtn) : null,
      title,
      artist,
      artist_links: artistLinks,
      duration,
      artwork_url: artwork,
      is_playing: isPlaying,
    };
  }

  function extractQueue() {
    const out = [];
    const items = getVisibleQueueItems();
    for (const el of items) {
      const data = extractQueueItemData(el);
      if (data) out.push(data);
    }
    return out;
  }

  function extractAutoplay() {
    const page = document.querySelector("ytmusic-player-page");
    const queue = getActiveQueueContainer();
    const toggle = getAutoplayToggle();
    const toggleRow =
      (toggle && toggle.closest && toggle.closest(".autoplay")) ||
      (page && page.querySelector("ytmusic-tab-renderer .autoplay"));

    const available = !!(
      toggle &&
      !isHiddenEl(toggle) &&
      toggle.getAttribute("aria-disabled") !== "true"
    );
    const enabled = available ? isAutoplayToggleChecked(toggle, queue) : false;

    const subtitle = toggleRow ? cleanText(toggleRow.querySelector(".subtitle")) : "";
    const statusText = queue
      ? cleanText(queue.querySelector(":scope > .autoplay .title, .autoplay .title"))
      : "";

    const chips = [];
    if (enabled && queue && !queue.hasAttribute("should-hide-auto-play-content")) {
      const chipCloud = queue.querySelector("#steering-chips");
      if (chipCloud && !isHiddenEl(chipCloud)) {
        for (const c of extractChips(chipCloud)) {
          chips.push(c);
        }
      }
    }

    const items = [];
    if (enabled) {
      for (const el of getVisibleAutoplayItems()) {
        const data = extractQueueItemData(el);
        if (data) items.push(data);
      }
    }

    return {
      available,
      enabled,
      subtitle: subtitle || "Add similar content to the end of the queue",
      status_text: statusText || (enabled ? "Autoplay is on" : "Autoplay is off"),
      chips,
      items,
    };
  }

  function extractLyrics() {
    if (!lyricsRequested) {
      return { status: "idle", text: "", source: "" };
    }
    const page = document.querySelector("ytmusic-player-page");
    if (!page) return { status: "unavailable", text: "", source: "" };

    const desc = page.querySelector("ytmusic-description-shelf-renderer .description");
    const footer = page.querySelector("ytmusic-description-shelf-renderer .footer");
    const text = desc ? (desc.innerText || desc.textContent || "").trim() : "";
    if (text.length > 0) {
      return {
        status: "available",
        text,
        source: cleanText(footer),
      };
    }

    const msg = cleanText(
      page.querySelector("ytmusic-message-renderer .text, ytmusic-message-renderer .subtext")
    );
    if (msg.toLowerCase().includes("lyrics") || msg.toLowerCase().includes("not available")) {
      return { status: "unavailable", text: msg, source: "" };
    }
    return { status: "loading", text: "", source: "" };
  }

  function extractRelated() {
    if (!relatedRequested) return [];
    const page = document.querySelector("ytmusic-player-page");
    if (!page) return [];
    const tabRenderer = page.querySelector("#tab-renderer, ytmusic-section-list-renderer");
    if (!tabRenderer) return [];
    return extractShelvesFromContainer(tabRenderer, "other", true);
  }

  function collectState() {
    registry.clear();
    nextActionId = 1;

    const url = window.location.href;
    if (url !== lastTrackedUrl) {
      lastTrackedUrl = url;
      lastUrlChangedAt = Date.now();
      const newRoute = inferRoute(url);
      if (newRoute === "playlist" && !isOlakPlaylistUrl(url)) {
        maybeAutoHydratePlaylist(newRoute, url);
      }
    }

    const baseRoute = inferRoute(url);
    const root = getActiveBrowseRoot(baseRoute);
    cacheCanonicalArtistHandleEndpoint(url, root);
    const header = extractHeader(root);
    const rawPageHeading = extractPageHeading(root);
    const route = refineRouteFromDom(url, baseRoute, root, header, rawPageHeading);
    const pendingMatch = !rawPageHeading ? getMatchingPendingShelfNav(url) : null;
    const pageHeading = rawPageHeading || (pendingMatch && pendingMatch.heading) || "";
    const progressEl = document.querySelector("yt-page-navigation-progress");
    const isLoading = !!(
      progressEl &&
      !isHiddenEl(progressEl) &&
      Number(progressEl.getAttribute("aria-valuenow") || 0) > 0 &&
      Number(progressEl.getAttribute("aria-valuenow") || 0) < 100
    );
    const shelves = extractShelvesFromContainer(root, route, false, pageHeading);
    const emptyState = shelves.length === 0 && !header ? extractEmptyState(root) : null;

    return {
      connected: window.location.hostname === "music.youtube.com",
      bridge_session_id: bridgeSessionId,
      url,
      page_title: document.title || "YouTube Music",
      page_heading: pageHeading,
      route,
      is_loading: isLoading,
      page_ready: detectPageReady(root, isLoading, route, shelves.length, !!emptyState),
      has_more: detectHasMore(root),
      modal_open: detectModalOpen(),
      player_page_open: isPlayerPageOpen(),
      can_go_back: window.history.length > 1,
      can_go_forward: true,
      empty_state: emptyState,
      confirm_dialog: extractConfirmDialog(),
      share_dialog: extractShareDialog(),
      playlist_form: extractPlaylistFormDialog(),
      account: extractAccount(),
      player: extractPlayer(),
      chips: extractChips(root),
      header,
      shelves,
      sidebar_playlists: extractSidebarPlaylists(),
      queue: extractQueue(),
      autoplay: extractAutoplay(),
      lyrics: extractLyrics(),
      related_shelves: extractRelated(),
      popup_menu: extractPopupMenu(),
      add_to_playlist: extractAddToPlaylist(),
    };
  }

  function sendState(force = false) {
    try {
      if (!window.ipc || typeof window.ipc.postMessage !== "function") return;
      const state = collectState();
      const json = JSON.stringify(state);
      if (force || json !== lastPayloadJson) {
        lastPayloadJson = json;
        window.ipc.postMessage(json);
      }
    } catch (err) {
      console.debug("[ytm-mask] sync error:", err);
    }
  }

  function scheduleSync(delay = 140) {
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(() => sendState(false), delay);
  }

  function clickEl(el) {
    if (!el) return false;
    try {
      el.scrollIntoView({ block: "nearest", inline: "nearest" });
    } catch (_) {}
    try {
      el.click();
      return true;
    } catch (_) {
      return false;
    }
  }

  function clickGuideNav(label) {
    const entries = document.querySelectorAll("ytmusic-guide-entry-renderer");
    for (const e of entries) {
      const txt = cleanText(e.querySelector(".title, yt-formatted-string")).toLowerCase();
      if (txt === label.toLowerCase()) {
        const target = e.querySelector("tp-yt-paper-item, a") || e;
        return clickEl(target);
      }
    }
    return false;
  }

  function hasVisibleBrowseContent() {
    const route = inferRoute(window.location.href);
    const root = getActiveBrowseRoot(route);
    if (!root) return false;
    return !!(
      root.querySelector(
        "ytmusic-shelf-renderer, ytmusic-carousel-shelf-renderer, ytmusic-grid-renderer, ytmusic-playlist-shelf-renderer, ytmusic-responsive-header-renderer, ytmusic-detail-header-renderer, ytmusic-immersive-header-renderer, ytmusic-card-shelf-renderer, ytmusic-music-card-shelf-renderer"
      )
    );
  }

  function closePlayerOverlayIfOpen() {
    if (!isPlayerPageOpen()) return false;
    const toggle =
      document.querySelector("ytmusic-player-bar .toggle-player-page-button button") ||
      document.querySelector("ytmusic-player-bar .toggle-player-page-button");
    if (toggle && clickEl(toggle)) {
      return true;
    }
    const app = document.querySelector("ytmusic-app");
    if (app && typeof app.closePlayerPage_ === "function") {
      try {
        app.closePlayerPage_();
        return true;
      } catch (_) {}
    }
    return false;
  }

  function openPlayerTab(keyword) {
    const page = document.querySelector("ytmusic-player-page");
    if (!page) return false;

    const selectTab = () => {
      const tabs = page.querySelectorAll("tp-yt-paper-tab, [role='tab']");
      for (const tab of tabs) {
        if (cleanText(tab).toLowerCase().includes(keyword.toLowerCase())) {
          clickEl(tab);
          return true;
        }
      }
      return false;
    };

    if (!isPlayerPageOpen()) {
      const toggle =
        document.querySelector("ytmusic-player-bar .toggle-player-page-button button") ||
        document.querySelector("ytmusic-player-bar .toggle-player-page-button");
      if (toggle) clickEl(toggle);
      setTimeout(() => {
        selectTab();
        setTimeout(() => sendState(true), 450);
        setTimeout(() => sendState(true), 1200);
      }, 220);
      return true;
    }

    selectTab();
    setTimeout(() => sendState(true), 350);
    setTimeout(() => sendState(true), 1100);
    return true;
  }

  function applyVolumeToPlayer(v, muted) {
    const moviePlayer = document.querySelector("#movie_player");
    if (moviePlayer && typeof moviePlayer.setVolume === "function") {
      if (muted && typeof moviePlayer.mute === "function") {
        moviePlayer.mute();
      } else if (!muted && v > 0 && typeof moviePlayer.unMute === "function") {
        moviePlayer.unMute();
      }
      moviePlayer.setVolume(v);
    }
    const video = document.querySelector("video.html5-main-video") || document.querySelector("video");
    if (video) {
      video.volume = v / 100;
      video.muted = !!muted;
    }
    const slider = document.querySelector("ytmusic-player-bar #volume-slider");
    if (slider) {
      slider.value = muted ? 0 : v;
      slider.dispatchEvent(new Event("value-change", { bubbles: true }));
    }
  }

  // Re-apply restored volume the first time a <video> starts loading/playing so YTM doesn't reset it to 100%
  for (const evt of ["loadedmetadata", "play"]) {
    window.addEventListener(
      evt,
      e => {
        if (
          e.target &&
          e.target.tagName === "VIDEO" &&
          typeof window.__ytmDesiredVolume === "number" &&
          !window.__ytmVolumeEnforcedOnMedia
        ) {
          window.__ytmVolumeEnforcedOnMedia = true;
          applyVolumeToPlayer(window.__ytmDesiredVolume, !!window.__ytmDesiredMuted);
        }
      },
      true
    );
  }

  function setNativeInputValue(inputEl, val) {
    if (!inputEl) return;
    const proto =
      inputEl.tagName.toLowerCase() === "textarea"
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(inputEl, val);
    else inputEl.value = val;
    inputEl.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    inputEl.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  }

  function normReleaseText(s) {
    return (s || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[’‘`]/g, "'")
      .replace(/&/g, " and ")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }

  function containsPhrase(haystack, needle) {
    if (!haystack || !needle) return false;
    return (" " + haystack + " ").includes(" " + needle + " ");
  }

  function extractPrimaryHref(el) {
    if (!el) return "";
    const tag = (el.tagName || "").toLowerCase();
    if (tag === "ytmusic-card-shelf-renderer" || tag === "ytmusic-music-card-shelf-renderer") {
      const link =
        el.querySelector(".main-card-content-container .title a[href]") ||
        el.querySelector(".title a[href]") ||
        el.querySelector(".thumbnail-container a[href]") ||
        el.querySelector("a.thumbnail-link[href]");
      if (link) {
        const raw = link.getAttribute("href");
        if (raw && raw !== "#" && !raw.startsWith("javascript:")) {
          return cleanHrefPath(raw);
        }
      }
      const data = el.data || (el.__data && el.__data.data) || el.__data;
      const ep =
        data &&
        (data.onTap ||
          data.navigationEndpoint ||
          (data.title &&
            data.title.runs &&
            data.title.runs[0] &&
            data.title.runs[0].navigationEndpoint));
      return cleanHrefPath(hrefFromEndpoint(ep) || "");
    }

    const titleLink = el.querySelector(
      ".title-column a.yt-simple-endpoint[href], .title a.yt-simple-endpoint[href], .title-column a[href], .title a[href]"
    );
    if (titleLink) {
      const raw = titleLink.getAttribute("href");
      if (raw && raw !== "#" && !raw.startsWith("javascript:")) {
        return cleanHrefPath(raw);
      }
    }

    // Album/EP/Playlist/Artist rows in YTM search have plain-text titles and a row-level overlay <a>
    const anchors = Array.from(el.querySelectorAll("a.yt-simple-endpoint[href], a[href]"));
    for (const a of anchors) {
      if (a.closest && a.closest(".secondary-flex-columns, .subtitle, ytmusic-menu-renderer")) {
        continue;
      }
      const raw = a.getAttribute("href");
      if (raw && raw !== "#" && !raw.startsWith("javascript:")) {
        return cleanHrefPath(raw);
      }
    }

    const data = el.data || (el.__data && el.__data.data) || el.__data;
    const ep = data && data.navigationEndpoint;
    return cleanHrefPath(hrefFromEndpoint(ep) || "");
  }

  function findCardShelfPlayButton(cardShelf) {
    if (!cardShelf) return null;
    // Prefer the main card's visible action Play button (never a sub-item song's play button)
    const actionBtns = Array.from(
      cardShelf.querySelectorAll(
        "#actions yt-button-renderer button, .actions-container yt-button-renderer button, #actions button, .actions-container button"
      )
    );
    for (const btn of actionBtns) {
      if (btn.closest && btn.closest("ytmusic-responsive-list-item-renderer")) continue;
      if (!isElementVisiblyRendered(btn)) continue;
      const lbl = ((btn.getAttribute("aria-label") || "") + " " + cleanText(btn))
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();
      if (
        lbl === "play" ||
        lbl === "play all" ||
        (lbl.startsWith("play ") &&
          !lbl.includes("shuffle") &&
          !lbl.includes("radio") &&
          !lbl.includes("next"))
      ) {
        return btn;
      }
    }

    const playRenderers = Array.from(cardShelf.querySelectorAll("ytmusic-play-button-renderer"));
    for (const pr of playRenderers) {
      if (pr.closest && pr.closest("ytmusic-responsive-list-item-renderer")) continue;
      if (!isElementVisiblyRendered(pr)) continue;
      return pr.querySelector("button") || pr;
    }
    return null;
  }

  function classifySearchCandidate(sub, shelf, href) {
    const firstPart = (sub || "").split(/[•·]/)[0].trim().toLowerCase();
    const shelfLower = (shelf || "").toLowerCase();
    const hrefLower = (href || "").toLowerCase();

    if (firstPart === "album") return "album";
    if (firstPart === "ep") return "ep";
    if (firstPart === "single") return "single";
    if (firstPart === "song") return "song";
    if (firstPart === "video") return "video";
    if (firstPart === "artist") return "artist";
    if (firstPart === "playlist" || firstPart === "community playlist") return "playlist";
    if (firstPart === "episode" || firstPart === "podcast" || firstPart === "profile") {
      return firstPart;
    }

    if (hrefLower.startsWith("channel/") || hrefLower.startsWith("browse/uc")) return "artist";
    if (isReleaseBrowsePath(href)) {
      if (shelfLower.includes("single")) return "single";
      if (shelfLower.includes("ep")) return "ep";
      return "album";
    }
    if (hrefLower.startsWith("playlist?")) return "playlist";
    if (shelfLower.includes("song")) return "song";
    if (shelfLower.includes("video")) return "video";
    if (shelfLower.includes("album")) return "album";
    if (hrefLower.startsWith("watch")) return "song";
    return "other";
  }

  function scoreReleaseCandidate(c, targetTitle, targetArtist, wantType) {
    const nt = normReleaseText(c.title);
    const ns = normReleaseText(c.sub);
    if (!nt || !targetTitle) return -1;

    if (
      c.kind === "artist" ||
      c.kind === "profile" ||
      c.kind === "podcast" ||
      c.kind === "episode" ||
      c.kind === "playlist"
    ) {
      return -1;
    }

    let score = 0;
    if (nt === targetTitle) {
      score += 70;
    } else if (containsPhrase(nt, targetTitle) || containsPhrase(targetTitle, nt)) {
      const ratio =
        Math.min(nt.length, targetTitle.length) / Math.max(nt.length, targetTitle.length);
      score += Math.round(25 + 20 * ratio);
    } else {
      return -1;
    }

    if (targetArtist && ns) {
      if (ns.includes(targetArtist) || (ns.length >= 3 && targetArtist.includes(ns))) {
        score += 35;
      } else {
        score -= 35;
      }
    }

    const isReleaseBrowse = isReleaseBrowsePath(c.href);
    if (isReleaseBrowse) {
      score += 30;
    }

    if (wantType === "album") {
      if (c.kind === "album") score += 45;
      else if (c.kind === "ep") score += 20;
      else if (c.kind === "single") score -= 10;
      else if (c.kind === "song" || c.kind === "video") return -1;
    } else if (wantType === "ep") {
      if (c.kind === "ep") score += 45;
      else if (c.kind === "album") score += 30;
      else if (c.kind === "single") score += 15;
      else if (c.kind === "song" || c.kind === "video") return -1;
    } else if (wantType === "single") {
      if (c.kind === "single" && isReleaseBrowse) score += 45;
      else if (c.kind === "ep" && isReleaseBrowse) score += 25;
      else if (c.kind === "song") score += 20;
      else if (c.kind === "album" && isReleaseBrowse) score += 10;
      else if (c.kind === "video") score -= 15;
    } else {
      if (isReleaseBrowse) score += 20;
      if (c.kind === "album" || c.kind === "ep" || c.kind === "single") score += 20;
    }

    if (c.isTop && isReleaseBrowse) {
      score += 8;
    }

    return score;
  }

  function findAlbumHeaderPlayButton(root) {
    if (!root) return null;
    const headers = Array.from(
      root.querySelectorAll("ytmusic-responsive-header-renderer, ytmusic-detail-header-renderer")
    ).filter(h => !h.hasAttribute("hidden") && !isHiddenEl(h));
    for (const header of headers) {
      const playRenderers = Array.from(header.querySelectorAll("ytmusic-play-button-renderer"));
      for (const pr of playRenderers) {
        if (!isElementVisiblyRendered(pr)) continue;
        return { el: pr.querySelector("button") || pr, renderer: pr };
      }
      const actionBtns = Array.from(
        header.querySelectorAll("yt-button-renderer button, button[aria-label*='Play']")
      );
      for (const btn of actionBtns) {
        if (!isElementVisiblyRendered(btn)) continue;
        const lbl = ((btn.getAttribute("aria-label") || "") + " " + cleanText(btn))
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase();
        if (
          lbl === "play" ||
          lbl === "play all" ||
          (lbl.startsWith("play ") && !lbl.includes("shuffle") && !lbl.includes("radio"))
        ) {
          return { el: btn, renderer: btn };
        }
      }
    }
    return null;
  }

  function navigateAndPlayAlbumPage(href, opToken) {
    if (!href) return;
    closePlayerOverlayIfOpen();
    const clean = cleanHrefPath(href);
    const full = href.startsWith("http")
      ? href
      : "https://music.youtube.com/" + clean;
    const prevUrl = window.location.href;
    let targetToken = "";
    if (clean.startsWith("browse/")) {
      try {
        targetToken = decodeURIComponent(clean.slice("browse/".length).split("?")[0]);
      } catch (_) {}
    } else if (clean.startsWith("playlist?")) {
      try {
        targetToken = new URLSearchParams(clean.split("?")[1] || "").get("list") || "";
      } catch (_) {}
    }
    const alreadyOnTarget =
      urlsMatchLoosely(prevUrl, full) || (!!targetToken && prevUrl.includes(targetToken));

    if (!alreadyOnTarget) {
      spaNavigateEndpoint(endpointForUrl(full), full);
    }

    const startedAt = Date.now();
    let urlChangedAt = alreadyOnTarget ? startedAt : 0;
    let headerSeenAt = 0;

    const step = () => {
      if (opToken !== releaseOpToken) return;
      if (Date.now() - startedAt > 9000) {
        sendState(true);
        return;
      }

      const curUrl = window.location.href;
      const route = inferRoute(curUrl);
      const arrived = alreadyOnTarget || curUrl !== prevUrl;
      if (!arrived || (route !== "album" && route !== "playlist")) {
        setTimeout(step, 180);
        return;
      }
      if (!urlChangedAt) {
        urlChangedAt = Date.now();
        setTimeout(step, 180);
        return;
      }
      if (isNavProgressActive()) {
        setTimeout(step, 180);
        return;
      }

      const root = getActiveBrowseRoot(route);
      if (
        !root ||
        root.querySelector("ytmusic-skeleton:not([hidden]), tp-yt-paper-spinner-lite[active]")
      ) {
        setTimeout(step, 180);
        return;
      }

      const headerBtn = findAlbumHeaderPlayButton(root);
      if (headerBtn) {
        cancelPendingNavFallback();
        const state = (headerBtn.renderer.getAttribute("state") || "").toLowerCase();
        const aria = (
          headerBtn.el.getAttribute("aria-label") ||
          headerBtn.renderer.getAttribute("aria-label") ||
          ""
        )
          .trim()
          .toLowerCase();
        if (alreadyOnTarget && (state === "playing" || aria.startsWith("pause"))) {
          sendState(true);
          return;
        }
        clickEl(headerBtn.el);
        scheduleSync(250);
        setTimeout(() => sendState(true), 800);
        setTimeout(() => sendState(true), 1600);
        return;
      }

      const hasHeader = !!root.querySelector(
        "ytmusic-responsive-header-renderer:not([hidden]), ytmusic-detail-header-renderer:not([hidden])"
      );
      if (hasHeader) {
        if (!headerSeenAt) headerSeenAt = Date.now();
        if (Date.now() - headerSeenAt > 1200) {
          const trackRowBtn = root.querySelector(
            "ytmusic-playlist-shelf-renderer ytmusic-responsive-list-item-renderer ytmusic-play-button-renderer, ytmusic-shelf-renderer ytmusic-responsive-list-item-renderer ytmusic-play-button-renderer"
          );
          if (trackRowBtn && !isHiddenEl(trackRowBtn)) {
            cancelPendingNavFallback();
            clickEl(
              trackRowBtn.querySelector("button, .content-wrapper, #play-button") || trackRowBtn
            );
            scheduleSync(250);
            setTimeout(() => sendState(true), 800);
            setTimeout(() => sendState(true), 1600);
            return;
          }
        }
      }

      setTimeout(step, 200);
    };

    setTimeout(step, alreadyOnTarget ? 120 : 280);
  }

  window.__ytmMask = {
    syncNow() {
      sendState(true);
    },
    togglePlay() {
      const btn = document.querySelector("ytmusic-player-bar #play-pause-button");
      if (btn) clickEl(btn);
      else {
        const v = document.querySelector("video");
        if (v) v.paused ? v.play() : v.pause();
      }
      scheduleSync(80);
    },
    play() {
      const bar = document.querySelector("ytmusic-player-bar");
      const video = document.querySelector("video.html5-main-video") || document.querySelector("video");
      const isPlaying = video ? !video.paused && !video.ended && video.readyState > 1 : false;
      if (isPlaying) {
        scheduleSync(40);
        return;
      }
      const btn = bar && bar.querySelector("#play-pause-button");
      if (btn) clickEl(btn);
      else {
        const moviePlayer = getPlayerApi(bar);
        if (moviePlayer && typeof moviePlayer.playVideo === "function") moviePlayer.playVideo();
        else if (video) video.play();
      }
      scheduleSync(80);
    },
    pause() {
      const bar = document.querySelector("ytmusic-player-bar");
      const video = document.querySelector("video.html5-main-video") || document.querySelector("video");
      const isPlaying = video ? !video.paused && !video.ended && video.readyState > 1 : false;
      if (!isPlaying) {
        scheduleSync(40);
        return;
      }
      const btn = bar && bar.querySelector("#play-pause-button");
      if (btn) clickEl(btn);
      else {
        const moviePlayer = getPlayerApi(bar);
        if (moviePlayer && typeof moviePlayer.pauseVideo === "function") moviePlayer.pauseVideo();
        else if (video) video.pause();
      }
      scheduleSync(80);
    },
    stop() {
      this.pause();
      this.seekSeconds(0);
    },
    next() {
      const btn = document.querySelector("ytmusic-player-bar .next-button");
      if (btn) clickEl(btn);
      scheduleSync(150);
    },
    prev() {
      const btn = document.querySelector("ytmusic-player-bar .previous-button");
      if (btn) clickEl(btn);
      scheduleSync(150);
    },
    seek(fraction) {
      const f = Math.max(0, Math.min(1, Number(fraction) || 0));
      const bar = document.querySelector("ytmusic-player-bar");
      const video = document.querySelector("video.html5-main-video") || document.querySelector("video");
      const moviePlayer = getPlayerApi(bar);
      const timing = getPlayerTiming(bar, moviePlayer, video);
      if (timing.duration <= 0) return;
      this.seekSeconds(f * timing.duration);
    },
    seekSeconds(seconds) {
      const bar = document.querySelector("ytmusic-player-bar");
      const video = document.querySelector("video.html5-main-video") || document.querySelector("video");
      const moviePlayer = getPlayerApi(bar);
      const timing = getPlayerTiming(bar, moviePlayer, video);
      if (timing.duration <= 0) return;
      const target = Math.max(0, Math.min(timing.duration, Number(seconds) || 0));
      if (moviePlayer && typeof moviePlayer.seekTo === "function") {
        moviePlayer.seekTo(target, true);
      } else if (video) {
        const offset =
          Number.isFinite(video.duration) &&
          Number.isFinite(video.currentTime) &&
          video.duration > timing.duration + 3 &&
          video.currentTime >= timing.currentTime
            ? video.currentTime - timing.currentTime
            : 0;
        video.currentTime = offset + target;
      }
      scheduleSync(80);
    },
    seekBy(deltaSeconds) {
      const delta = Number(deltaSeconds) || 0;
      const bar = document.querySelector("ytmusic-player-bar");
      const video = document.querySelector("video.html5-main-video") || document.querySelector("video");
      const moviePlayer = getPlayerApi(bar);
      const timing = getPlayerTiming(bar, moviePlayer, video);
      if (timing.duration <= 0) return;
      this.seekSeconds(timing.currentTime + delta);
    },
    setVolume(vol) {
      const v = Math.max(0, Math.min(100, Math.round(Number(vol) || 0)));
      window.__ytmDesiredVolume = v;
      window.__ytmDesiredMuted = v === 0;
      try {
        localStorage.setItem("__riptide_vol", String(v));
        localStorage.setItem("__riptide_muted", v === 0 ? "1" : "0");
      } catch (_) {}
      applyVolumeToPlayer(v, v === 0);
      scheduleSync(80);
    },
    toggleMute() {
      const btn = document.querySelector("ytmusic-player-bar .volume");
      if (btn) clickEl(btn);
      else {
        const video = document.querySelector("video");
        if (video) video.muted = !video.muted;
      }
      setTimeout(() => {
        const video = document.querySelector("video.html5-main-video") || document.querySelector("video");
        if (video) {
          window.__ytmDesiredMuted = !!video.muted;
          try {
            localStorage.setItem("__riptide_muted", video.muted ? "1" : "0");
          } catch (_) {}
        }
        sendState(true);
      }, 90);
    },
    toggleLike() {
      const btn = document.querySelector(
        "ytmusic-player-bar ytmusic-like-button-renderer #button-shape-like button, ytmusic-player-bar ytmusic-like-button-renderer .like button"
      );
      if (btn) clickEl(btn);
      scheduleSync(150);
    },
    toggleDislike() {
      const btn = document.querySelector(
        "ytmusic-player-bar ytmusic-like-button-renderer #button-shape-dislike button, ytmusic-player-bar ytmusic-like-button-renderer .dislike button"
      );
      if (btn) clickEl(btn);
      scheduleSync(150);
    },
    toggleShuffle() {
      const btn = document.querySelector("ytmusic-player-bar .shuffle button, ytmusic-player-bar .shuffle");
      if (btn) clickEl(btn);
      scheduleSync(150);
    },
    setShuffle(enabled) {
      const want = !!enabled;
      const btn = document.querySelector("ytmusic-player-bar .shuffle button, ytmusic-player-bar .shuffle");
      if (!btn) return;
      const current = btn.getAttribute("aria-pressed") === "true";
      if (current !== want) {
        clickEl(btn);
        scheduleSync(150);
      }
    },
    cycleRepeat() {
      const btn = document.querySelector("ytmusic-player-bar .repeat button, ytmusic-player-bar .repeat");
      if (btn) clickEl(btn);
      scheduleSync(150);
    },
    setRepeatMode(targetMode) {
      const want = String(targetMode || "off").toLowerCase();
      const readCurrent = () => {
        const bar = document.querySelector("ytmusic-player-bar");
        if (!bar) return "off";
        const attr = (
          bar.getAttribute("repeat-mode") ||
          bar.getAttribute("repeat-mode_") ||
          ""
        ).toUpperCase();
        if (attr === "ALL") return "all";
        if (attr === "ONE") return "one";
        const repBtn = bar.querySelector(".repeat");
        const label = (
          (repBtn && (repBtn.getAttribute("aria-label") || repBtn.getAttribute("title"))) ||
          ""
        ).toLowerCase();
        if (label.includes("repeat one")) return "one";
        if (label.includes("repeat all")) return "all";
        return "off";
      };
      const step = attemptsLeft => {
        if (attemptsLeft <= 0 || readCurrent() === want) {
          scheduleSync(120);
          return;
        }
        const btn = document.querySelector("ytmusic-player-bar .repeat button, ytmusic-player-bar .repeat");
        if (!btn) return;
        clickEl(btn);
        setTimeout(() => step(attemptsLeft - 1), 90);
      };
      step(3);
    },
    setPlaybackMode(mode) {
      const wantVideo = String(mode || "").toLowerCase() === "video";
      const avToggle = document.querySelector("ytmusic-av-toggle");
      if (!avToggle || avToggle.hasAttribute("toggle-disabled")) return;
      const target = wantVideo
        ? avToggle.querySelector(".video-button, [aria-label*='Video']")
        : avToggle.querySelector(".song-button, [aria-label*='Song']");
      if (target) {
        clickEl(target);
        scheduleSync(200);
        setTimeout(() => sendState(true), 700);
      }
    },
    navigateRoute(route) {
      releaseOpToken++;
      const map = {
        home: ["Home", "https://music.youtube.com/"],
        explore: ["Explore", "https://music.youtube.com/explore"],
        library: ["Library", "https://music.youtube.com/library"],
        library_playlists: [null, "https://music.youtube.com/library/playlists"],
        library_songs: [null, "https://music.youtube.com/library/songs"],
        library_albums: [null, "https://music.youtube.com/library/albums"],
        library_artists: [null, "https://music.youtube.com/library/artists"],
        search: [null, "https://music.youtube.com/search"],
      };
      const entry = map[route];
      if (!entry) return;
      if (entry[0] && clickGuideNav(entry[0])) {
        spaNavToken++;
        scheduleSync(300);
        return;
      }
      const navToken = spaNavToken + 1;
      spaNavigateEndpoint(endpointForUrl(entry[1]), entry[1]);
      setTimeout(() => {
        if (spaNavToken !== navToken) return;
        if (isPlayerPageOpen() && !isWatchUrl(window.location.href)) {
          closePlayerOverlayIfOpen();
        }
        sendState(true);
      }, 450);
      scheduleSync(350);
    },
    navigateUrl(url) {
      if (!url) return;
      releaseOpToken++;
      const full = url.startsWith("http")
        ? url
        : "https://music.youtube.com/" + url.replace(/^\/+/, "");
      // Never navigate browse history onto a /watch URL (which would restart an old track)
      if (isWatchUrl(full)) {
        closePlayerOverlayIfOpen();
        scheduleSync(200);
        return;
      }
      if (urlsMatchLoosely(window.location.href, full)) {
        spaNavToken++;
        closePlayerOverlayIfOpen();
        scheduleSync(250);
        return;
      }
      // Dispatch SPA browse navigation directly without clicking .toggle-player-page-button first,
      // which triggers a competing close/history transition in YTM that can race with yt-navigate.
      const navToken = spaNavToken + 1;
      spaNavigateEndpoint(endpointForUrl(full), full);
      setTimeout(() => {
        if (spaNavToken !== navToken) return;
        if (isPlayerPageOpen() && !isWatchUrl(window.location.href)) {
          closePlayerOverlayIfOpen();
        }
        sendState(true);
      }, 450);
      setTimeout(() => sendState(true), 1100);
      scheduleSync(300);
    },
    playRelease(href, videoId) {
      const opToken = ++releaseOpToken;
      const clean = cleanHrefPath(href);
      // For albums, EPs, playlists, or any browse release route, always play the full release
      // instead of short-circuiting to track #1's bare video_id (which only queues one song).
      if (clean && isBrowsePath(clean)) {
        navigateAndPlayAlbumPage(clean, opToken);
        return;
      }
      if (videoId && /^[A-Za-z0-9_-]{11}$/.test(videoId)) {
        cancelPendingNavFallback();
        spaNavigateEndpoint(
          { watchEndpoint: { videoId } },
          "https://music.youtube.com/watch?v=" + encodeURIComponent(videoId)
        );
        scheduleSync(250);
        setTimeout(() => sendState(true), 800);
        return;
      }
      if (clean) {
        navigateAndPlayAlbumPage(clean, opToken);
      }
    },
    resolveRelease(artist, title, releaseType, autoPlay) {
      const a = (artist || "").trim();
      const t = (title || "").trim();
      const query = (a + " " + t).trim();
      if (!query) return;

      const opToken = ++releaseOpToken;
      const targetQueryNorm = normReleaseText(query);
      let alreadyOnUnfilteredSearch = false;
      try {
        const curU = new URL(window.location.href);
        alreadyOnUnfilteredSearch =
          inferRoute(window.location.href) === "search" &&
          normReleaseText(getCurrentSearchQuery()) === targetQueryNorm &&
          !curU.searchParams.has("params");
      } catch (_) {}

      closePlayerOverlayIfOpen();
      const searchUrl = "https://music.youtube.com/search?q=" + encodeURIComponent(query);
      if (!alreadyOnUnfilteredSearch) {
        spaNavigateEndpoint({ searchEndpoint: { query } }, searchUrl);
        scheduleSync(300);
      }

      const targetTitle = normReleaseText(t);
      const targetArtist = normReleaseText(a);
      const wantType = (releaseType || "").toLowerCase();
      const isAlbumLike = wantType === "album" || wantType === "ep";
      const minConfidentScore = isAlbumLike ? 100 : 70;
      const startedAt = Date.now();
      let triedAlbumsChip = false;
      let waitingForAlbumsChip = false;
      let chipClickedAt = 0;
      let beforeChipUrl = "";

      const collectSearchCandidates = root => {
        const candidates = [];
        if (!root) return candidates;

        // 1. Top Result card shelf
        const cardShelves = Array.from(
          root.querySelectorAll("ytmusic-card-shelf-renderer, ytmusic-music-card-shelf-renderer")
        ).filter(el => !isHiddenEl(el) && !el.closest("ytmusic-player-page"));
        for (const cs of cardShelves) {
          const cTitle = cleanText(
            cs.querySelector(".main-card-content-container .title, .title a, .title")
          );
          const cSub = cleanText(
            cs.querySelector(".main-card-content-container .subtitle, .subtitle")
          );
          const href = extractPrimaryHref(cs);
          const kind = classifySearchCandidate(cSub, "top result", href);
          const playBtn = findCardShelfPlayButton(cs);
          if (cTitle) {
            candidates.push({
              title: cTitle,
              sub: cSub,
              shelf: "top result",
              href,
              kind,
              playBtn,
              el: cs,
              isTop: true,
            });
          }
        }

        // 2. All result rows (unfiltered YTM search puts rows in ytmusic-item-section-renderer,
        // while filtered search uses ytmusic-shelf-renderer; scan both cleanly).
        const seenRows = new Set();
        const rows = Array.from(
          root.querySelectorAll("ytmusic-responsive-list-item-renderer")
        ).filter(el => !isHiddenEl(el) && !el.closest("ytmusic-player-page"));
        for (const row of rows.slice(0, 32)) {
          if (seenRows.has(row)) continue;
          seenRows.add(row);
          const shelfEl = row.closest("ytmusic-shelf-renderer");
          const shTitle = shelfEl
            ? cleanText(
                shelfEl.querySelector(".header .title, h2.title, #header .title")
              ).toLowerCase()
            : "";
          const rTitle = cleanText(
            row.querySelector(".title-column, .title.ytmusic-responsive-list-item-renderer, .title")
          );
          const rSub = cleanText(row.querySelector(".secondary-flex-columns, .subtitle"));
          const href = extractPrimaryHref(row);
          const kind = classifySearchCandidate(rSub, shTitle, href);
          const playBtn = row.querySelector("ytmusic-play-button-renderer, .play-button");
          if (rTitle) {
            candidates.push({
              title: rTitle,
              sub: rSub,
              shelf: shTitle,
              href,
              kind,
              playBtn,
              el: row,
              isTop: false,
            });
          }
        }

        return candidates;
      };

      const findAlbumsChip = root => {
        if (!root) return null;
        const chips = Array.from(root.querySelectorAll("ytmusic-chip-cloud-chip-renderer"));
        for (const chip of chips) {
          if (isHiddenEl(chip)) continue;
          const clickable = chip.querySelector("a, button") || chip;
          const label = cleanText(clickable).toLowerCase();
          if (label === "albums") {
            const selected =
              chip.hasAttribute("is-selected") ||
              clickable.getAttribute("aria-selected") === "true" ||
              chip.classList.contains("iron-selected");
            return { chip, clickable, selected };
          }
        }
        return null;
      };

      const tryResolve = () => {
        if (opToken !== releaseOpToken) return;

        if (Date.now() - startedAt > 9000) {
          sendState(true);
          return;
        }

        // Wait until the browser has actually navigated to our target search query
        if (
          inferRoute(window.location.href) !== "search" ||
          normReleaseText(getCurrentSearchQuery()) !== targetQueryNorm ||
          isNavProgressActive()
        ) {
          setTimeout(tryResolve, 180);
          return;
        }

        const root = getActiveBrowseRoot("search");
        if (
          !root ||
          root.querySelector("ytmusic-skeleton:not([hidden]), tp-yt-paper-spinner-lite[active]")
        ) {
          setTimeout(tryResolve, 180);
          return;
        }

        if (waitingForAlbumsChip) {
          const albChip = findAlbumsChip(root);
          const chipReady =
            (albChip && albChip.selected) ||
            window.location.href !== beforeChipUrl ||
            !!root.querySelector("ytmusic-shelf-renderer");
          if (!chipReady && Date.now() - chipClickedAt < 3500) {
            setTimeout(tryResolve, 180);
            return;
          }
          waitingForAlbumsChip = false;
        }

        const candidates = collectSearchCandidates(root);
        if (candidates.length === 0) {
          if (Date.now() - startedAt < 6500) {
            setTimeout(tryResolve, 220);
          } else {
            sendState(true);
          }
          return;
        }

        let best = null;
        let bestScore = -1;
        for (const c of candidates) {
          const score = scoreReleaseCandidate(c, targetTitle, targetArtist, wantType);
          if (score > bestScore) {
            bestScore = score;
            best = c;
          }
        }

        // If looking for an Album/EP (or Single release) and the unfiltered search did not surface
        // a matching release page (or only surfaced a Single when we want an Album), click the
        // "Albums" filter chip to surface the exact release.
        const needsAlbumsFilter =
          !triedAlbumsChip &&
          ((isAlbumLike &&
            (!best ||
              bestScore < minConfidentScore ||
              !isReleaseBrowsePath(best.href) ||
              (wantType === "album" && best.kind !== "album"))) ||
            (wantType === "single" && (!best || !isReleaseBrowsePath(best.href))));

        if (needsAlbumsFilter) {
          const albChip = findAlbumsChip(root);
          if (albChip && !albChip.selected) {
            triedAlbumsChip = true;
            waitingForAlbumsChip = true;
            chipClickedAt = Date.now();
            beforeChipUrl = window.location.href;
            cancelPendingNavFallback();
            clickEl(albChip.clickable);
            setTimeout(tryResolve, 420);
            return;
          }
        }

        if (!best || bestScore < minConfidentScore) {
          sendState(true);
          return;
        }

        if (autoPlay) {
          if (isReleaseBrowsePath(best.href)) {
            if (best.isTop && best.playBtn && isElementVisiblyRendered(best.playBtn)) {
              cancelPendingNavFallback();
              clickEl(best.playBtn);
              scheduleSync(250);
              setTimeout(() => sendState(true), 800);
              setTimeout(() => sendState(true), 1600);
              return;
            }
            navigateAndPlayAlbumPage(best.href, opToken);
            return;
          }
          cancelPendingNavFallback();
          if (best.playBtn && !isHiddenEl(best.playBtn)) {
            clickEl(
              best.playBtn.querySelector("button, .content-wrapper, #play-button") || best.playBtn
            );
            scheduleSync(250);
            setTimeout(() => sendState(true), 800);
            return;
          }
          clickEl(best.el);
          scheduleSync(250);
          setTimeout(() => sendState(true), 800);
          return;
        }

        if (isBrowsePath(best.href)) {
          const full = "https://music.youtube.com/" + best.href;
          spaNavigateEndpoint(endpointForUrl(full), full);
          scheduleSync(300);
          setTimeout(() => sendState(true), 900);
        } else {
          const albumLink =
            best.el && best.el.querySelector && best.el.querySelector("a[href*='browse/MPRE']");
          if (albumLink) {
            const aHref = cleanHrefPath(albumLink.getAttribute("href") || "");
            if (isBrowsePath(aHref)) {
              const full = "https://music.youtube.com/" + aHref;
              spaNavigateEndpoint(endpointForUrl(full), full);
              scheduleSync(300);
              setTimeout(() => sendState(true), 900);
              return;
            }
          }
          sendState(true);
        }
      };

      setTimeout(tryResolve, alreadyOnUnfilteredSearch ? 120 : 350);
    },
    search(query) {
      const q = (query || "").trim();
      if (!q) return;
      releaseOpToken++;
      const full = "https://music.youtube.com/search?q=" + encodeURIComponent(q);
      const navToken = spaNavToken + 1;
      spaNavigateEndpoint(endpointForUrl(full), full);
      setTimeout(() => {
        if (spaNavToken !== navToken) return;
        if (isPlayerPageOpen() && !isWatchUrl(window.location.href)) {
          closePlayerOverlayIfOpen();
        }
        sendState(true);
      }, 450);
      scheduleSync(350);
      setTimeout(() => sendState(true), 1000);
      setTimeout(() => sendState(true), 2000);
    },
    clickItem(id) {
      const el = registry.get(id);
      if (el) {
        const prevUrl = window.location.href;
        const clickedAt = Date.now();
        const isActionControl = !!(
          el.closest &&
          el.closest(
            "ytmusic-play-button-renderer, ytmusic-like-button-renderer, ytmusic-menu-renderer, ytmusic-subscribe-button-renderer, yt-confirm-dialog-renderer, ytmusic-chip-cloud-chip-renderer"
          )
        );
        const isCarouselMore = !!(el.closest && el.closest("#more-content-button"));
        const shelfMoreBox =
          el.closest && el.closest(".more-button, #bottom-button, yt-formatted-string.bottom-text");
        const container =
          (el.closest &&
            el.closest("ytmusic-two-row-item-renderer, ytmusic-responsive-list-item-renderer")) ||
          shelfMoreBox ||
          (el.closest && el.closest("a[href]")) ||
          el;
        const cleanHref =
          isActionControl || isCarouselMore ? "" : cleanHrefPath(extractEndpointHref(container));

        // Track shelf "Show all" / "More" navigation so loading state uses the right route & heading
        if (shelfMoreBox || isCarouselMore || (el.closest && el.closest(".header .title a[href], h2.title a[href]"))) {
          const shelfEl =
            el.closest && el.closest("ytmusic-shelf-renderer, ytmusic-carousel-shelf-renderer");
          const shelfTitle = shelfEl
            ? cleanText(
                shelfEl.querySelector(
                  "ytmusic-carousel-shelf-basic-header-renderer .title, .header .title, h2.title, #header .title"
                )
              )
            : "";
          let hintHref = cleanHref;
          if (!hintHref && shelfEl) {
            const titleLink = shelfEl.querySelector(
              "ytmusic-carousel-shelf-basic-header-renderer .title a[href], .header .title a[href], h2.title a[href]"
            );
            if (titleLink) hintHref = cleanHrefPath(titleLink.getAttribute("href"));
          }
          if (hintHref && isBrowsePath(hintHref)) {
            pendingShelfNav = {
              key: normalizeEndpointKey(hintHref),
              route: isTopSongsTitle(shelfTitle)
                ? "top_songs"
                : hintHref.toLowerCase().startsWith("playlist")
                  ? "other"
                  : null,
              heading: shelfTitle,
              ts: Date.now(),
            };
          }
        }

        // If clicking a browse item from inside the player page (e.g. Related tab), close player overlay
        if (cleanHref && isBrowsePath(cleanHref) && el.closest && el.closest("ytmusic-player-page")) {
          closePlayerOverlayIfOpen();
        }

        clickEl(el);

        if (cleanHref && isBrowsePath(cleanHref)) {
          setTimeout(() => {
            if (
              window.location.href === prevUrl &&
              lastYtNavEventAt < clickedAt &&
              !isNavProgressActive()
            ) {
              const full = "https://music.youtube.com/" + cleanHref;
              spaNavigateEndpoint(endpointForUrl(full), full);
            }
          }, 350);
        }
        scheduleSync(200);
        setTimeout(() => sendState(true), 600);
        setTimeout(() => sendState(true), 1400);
      }
    },
    openMenu(id) {
      const el = registry.get(id);
      if (el) {
        clickEl(el);
        setTimeout(() => sendState(true), 140);
        setTimeout(() => sendState(true), 360);
      }
    },
    closeMenu() {
      const shareClose = document.querySelector(
        "yt-unified-share-panel-renderer #close-button button, yt-unified-share-panel-renderer button[aria-label='Close']"
      );
      if (shareClose && !isHiddenEl(shareClose)) clickEl(shareClose);
      const openDialogs = document.querySelectorAll("tp-yt-paper-dialog[opened], tp-yt-paper-dialog");
      for (const d of openDialogs) {
        if (d.opened && typeof d.close === "function") {
          try {
            d.close();
          } catch (_) {}
        }
      }
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
      const backdrops = document.querySelectorAll("tp-yt-iron-overlay-backdrop.opened");
      for (const b of backdrops) clickEl(b);
      setTimeout(() => sendState(true), 120);
    },
    selectMenuItem(id) {
      const el = registry.get(id);
      if (el) {
        clickEl(el);
        setTimeout(() => sendState(true), 220);
        setTimeout(() => sendState(true), 650);
      }
    },
    createPlaylist(title, description, privacy) {
      const trimmedTitle = (title || "").trim();
      if (!trimmedTitle) return;
      headlessCreateInFlight = true;
      setTimeout(() => {
        headlessCreateInFlight = false;
      }, 4500);

      const candidates = Array.from(
        document.querySelectorAll(
          "button[aria-label*='New playlist'], yt-button-renderer button, ytmusic-two-row-item-renderer, ytmusic-guide-entry-renderer"
        )
      );
      for (const el of candidates) {
        if (isHiddenEl(el)) continue;
        const txt = ((el.getAttribute("aria-label") || "") + " " + cleanText(el)).toLowerCase();
        if (txt.includes("new playlist")) {
          const target = el.querySelector("button, a, tp-yt-paper-item") || el;
          clickEl(target);
          break;
        }
      }

      let attempts = 0;
      function tryFill() {
        attempts++;
        const form =
          document.querySelector("ytmusic-playlist-form") ||
          Array.from(document.querySelectorAll("tp-yt-paper-dialog")).find(
            d => !isHiddenEl(d) && d.querySelector("input, textarea")
          );
        if (!form) {
          if (attempts < 25) setTimeout(tryFill, 120);
          else headlessCreateInFlight = false;
          return;
        }

        const titleInput =
          form.querySelector("#title-input input") ||
          form.querySelector("tp-yt-paper-input input") ||
          form.querySelector("input");
        const descInput =
          form.querySelector("#description-input textarea") ||
          form.querySelector("tp-yt-paper-textarea textarea") ||
          form.querySelector("textarea");

        if (titleInput) {
          titleInput.focus();
          setNativeInputValue(titleInput, trimmedTitle);
        }
        if (descInput && description) {
          setNativeInputValue(descInput, description);
        }

        const targetPriv = (privacy || "").toLowerCase();
        if (targetPriv) {
          const dropdown = form.querySelector("ytmusic-dropdown-renderer");
          if (dropdown) {
            const trigger = dropdown.querySelector("tp-yt-paper-button, button, #dropdown-trigger");
            if (trigger) clickEl(trigger);
            setTimeout(() => {
              const items = document.querySelectorAll(
                "ytmusic-dropdown-item-renderer, tp-yt-paper-item"
              );
              for (const item of items) {
                if (cleanText(item).toLowerCase().startsWith(targetPriv)) {
                  clickEl(item);
                  break;
                }
              }
              setTimeout(() => submitCreate(form), 160);
            }, 160);
            return;
          }
        }
        setTimeout(() => submitCreate(form), 160);
      }

      function submitCreate(form) {
        const btns = form.querySelectorAll("yt-button-renderer button, button");
        for (const btn of btns) {
          const txt = ((btn.getAttribute("aria-label") || "") + " " + cleanText(btn)).toLowerCase();
          if (txt.includes("create")) {
            clickEl(btn);
            setTimeout(() => {
              headlessCreateInFlight = false;
              sendState(true);
            }, 600);
            setTimeout(() => sendState(true), 1600);
            return;
          }
        }
        headlessCreateInFlight = false;
      }

      setTimeout(tryFill, 180);
    },
    savePlaylistForm(title, description, privacy) {
      const form = Array.from(document.querySelectorAll("ytmusic-playlist-form")).find(
        f => !isHiddenEl(f)
      );
      if (!form) return;

      const titleInput =
        form.querySelector("#title-input input") ||
        form.querySelector("tp-yt-paper-input input") ||
        form.querySelector("input");
      const descInput =
        form.querySelector("#description-input textarea") ||
        form.querySelector("tp-yt-paper-textarea textarea") ||
        form.querySelector("textarea");

      if (titleInput) {
        titleInput.focus();
        setNativeInputValue(titleInput, (title || "").trim());
      }
      if (descInput) {
        setNativeInputValue(descInput, (description || "").trim());
      }

      const submitSave = () => {
        const btns = form.querySelectorAll("yt-button-renderer button, button");
        for (const btn of btns) {
          const txt = ((btn.getAttribute("aria-label") || "") + " " + cleanText(btn)).toLowerCase();
          if (txt.includes("save") || txt.includes("create")) {
            clickEl(btn);
            setTimeout(() => sendState(true), 400);
            setTimeout(() => sendState(true), 1200);
            return;
          }
        }
      };

      const targetPriv = (privacy || "").toLowerCase();
      const dropdown = form.querySelector("ytmusic-dropdown-renderer");
      const currentDrop = cleanText(dropdown).toLowerCase();
      if (targetPriv && dropdown && !currentDrop.includes(targetPriv)) {
        const trigger = dropdown.querySelector("tp-yt-paper-button, button, #dropdown-trigger");
        if (trigger) clickEl(trigger);
        setTimeout(() => {
          const items = document.querySelectorAll(
            "ytmusic-dropdown-item-renderer, tp-yt-paper-item"
          );
          for (const item of items) {
            if (cleanText(item).toLowerCase().startsWith(targetPriv)) {
              clickEl(item);
              break;
            }
          }
          setTimeout(submitSave, 160);
        }, 160);
      } else {
        setTimeout(submitSave, 120);
      }
    },
    setVideoEmbedMode(mode) {
      const m =
        mode === true
          ? "normal"
          : mode === false || !mode || mode === "off"
            ? "off"
            : String(mode);
      const enabled = m !== "off";

      const postVideoAction = action => {
        try {
          if (window.ipc && typeof window.ipc.postMessage === "function") {
            window.ipc.postMessage(JSON.stringify({ __video_action: action }));
          }
        } catch (_) {}
      };

      let styleEl = document.getElementById("ytm-mask-video-embed-css");
      if (!styleEl) {
        styleEl = document.createElement("style");
        styleEl.id = "ytm-mask-video-embed-css";
        styleEl.textContent = `
          html.ytm-video-embed-mode,
          body.ytm-video-embed-mode,
          body.ytm-video-embed-mode ytmusic-app,
          body.ytm-video-embed-mode ytmusic-app-layout {
            overflow: hidden !important;
            background: #000 !important;
          }
          body.ytm-video-embed-mode ytmusic-nav-bar,
          body.ytm-video-embed-mode ytmusic-guide-renderer,
          body.ytm-video-embed-mode ytmusic-mini-guide-renderer,
          body.ytm-video-embed-mode tp-yt-app-drawer,
          body.ytm-video-embed-mode #mini-guide-background,
          body.ytm-video-embed-mode ytmusic-player-bar,
          body.ytm-video-embed-mode #browse-page,
          body.ytm-video-embed-mode ytmusic-player-page #side-panel,
          body.ytm-video-embed-mode ytmusic-player-page ytmusic-av-toggle,
          body.ytm-video-embed-mode ytmusic-player-page .av-toggle,
          body.ytm-video-embed-mode .song-media-controls,
          body.ytm-video-embed-mode #song-media-window {
            opacity: 0 !important;
            pointer-events: none !important;
            z-index: 0 !important;
          }
          body.ytm-video-embed-mode ytmusic-player-page {
            display: block !important;
            visibility: visible !important;
            opacity: 1 !important;
            position: fixed !important;
            inset: 0 !important;
            top: 0 !important;
            left: 0 !important;
            width: 100vw !important;
            height: 100vh !important;
            margin: 0 !important;
            padding: 0 !important;
            transform: none !important;
            z-index: 2147483640 !important;
            background: #000 !important;
          }
          body.ytm-video-embed-mode ytmusic-player-page #main-panel,
          body.ytm-video-embed-mode #player,
          body.ytm-video-embed-mode #song-video,
          body.ytm-video-embed-mode #player-container,
          body.ytm-video-embed-mode #movie_player {
            display: block !important;
            visibility: visible !important;
            opacity: 1 !important;
            position: fixed !important;
            inset: 0 !important;
            width: 100vw !important;
            height: 100vh !important;
            max-width: none !important;
            max-height: none !important;
            min-width: 100vw !important;
            min-height: 100vh !important;
            margin: 0 !important;
            padding: 0 !important;
            transform: none !important;
            z-index: 2147483640 !important;
            background: #000 !important;
          }
          body.ytm-video-embed-mode #song-image,
          body.ytm-video-embed-mode #movie_player .ytp-chrome-bottom,
          body.ytm-video-embed-mode #movie_player .ytp-chrome-top,
          body.ytm-video-embed-mode #movie_player .ytp-gradient-bottom,
          body.ytm-video-embed-mode #movie_player .ytp-gradient-top,
          body.ytm-video-embed-mode #movie_player .ytp-bezel-text-wrapper,
          body.ytm-video-embed-mode #movie_player .ytp-pause-overlay,
          body.ytm-video-embed-mode #movie_player .ytp-ce-element,
          body.ytm-video-embed-mode #movie_player .ytp-watermark,
          body.ytm-video-embed-mode #movie_player .ytp-cued-thumbnail-overlay {
            display: none !important;
          }
          body.ytm-video-embed-mode #movie_player .html5-video-container {
            display: block !important;
            visibility: visible !important;
            opacity: 1 !important;
            position: fixed !important;
            inset: 0 !important;
            width: 100vw !important;
            height: 100vh !important;
          }
          body.ytm-video-embed-mode video.html5-main-video {
            display: block !important;
            visibility: visible !important;
            opacity: 1 !important;
            position: fixed !important;
            inset: 0 !important;
            width: 100vw !important;
            height: 100vh !important;
            left: 0 !important;
            top: 0 !important;
            object-fit: contain !important;
            background: #000 !important;
          }
          #ytm-mask-video-overlay {
            display: none;
            position: fixed;
            inset: 0;
            z-index: 2147483647;
            cursor: pointer;
            user-select: none;
            background: transparent;
          }
          body.ytm-video-embed-mode #ytm-mask-video-overlay {
            display: block;
          }
          #ytm-mask-video-overlay .ytm-vo-bar {
            position: absolute;
            display: flex;
            align-items: center;
            gap: 8px;
            opacity: 0;
            transition: opacity 0.16s ease;
            pointer-events: none;
          }
          #ytm-mask-video-overlay:hover .ytm-vo-bar,
          #ytm-mask-video-overlay.vo-active .ytm-vo-bar {
            opacity: 1;
            pointer-events: auto;
          }
          #ytm-mask-video-overlay.vo-idle {
            cursor: none;
          }
          #ytm-mask-video-overlay.vo-idle .ytm-vo-bar {
            opacity: 0 !important;
            pointer-events: none !important;
          }
          #ytm-mask-video-overlay .ytm-vo-top {
            top: 10px;
            left: 10px;
            right: 10px;
            justify-content: space-between;
          }
          #ytm-mask-video-overlay .ytm-vo-bottom-right {
            bottom: 12px;
            right: 12px;
          }
          #ytm-mask-video-overlay .ytm-vo-btn {
            width: 34px;
            height: 34px;
            border-radius: 999px;
            border: 1px solid rgba(255, 255, 255, 0.18);
            background: rgba(12, 12, 14, 0.72);
            color: #fff;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            padding: 0;
            backdrop-filter: blur(8px);
            transition: background 0.14s ease, border-color 0.14s ease, transform 0.1s ease;
          }
          #ytm-mask-video-overlay .ytm-vo-btn:hover {
            background: rgba(28, 28, 34, 0.92);
            border-color: rgba(0, 255, 255, 0.75);
            color: #00ffff;
            transform: scale(1.04);
          }
          #ytm-mask-video-overlay .ytm-vo-btn svg {
            width: 17px;
            height: 17px;
            stroke: currentColor;
            fill: none;
            stroke-width: 2;
            stroke-linecap: round;
            stroke-linejoin: round;
          }
          #ytm-mask-video-overlay[data-mode="normal"] .vo-only-pip,
          #ytm-mask-video-overlay[data-mode="normal"] .vo-only-fs {
            display: none !important;
          }
          #ytm-mask-video-overlay[data-mode="pip"] .vo-only-normal,
          #ytm-mask-video-overlay[data-mode="pip"] .vo-only-fs {
            display: none !important;
          }
          #ytm-mask-video-overlay[data-mode="fullscreen"] .vo-only-pip,
          #ytm-mask-video-overlay[data-mode="fullscreen"] .vo-only-not-fs {
            display: none !important;
          }
        `;
        (document.head || document.documentElement).appendChild(styleEl);
      }

      if (document.documentElement) {
        document.documentElement.classList.toggle("ytm-video-embed-mode", enabled);
      }
      if (document.body) {
        document.body.classList.toggle("ytm-video-embed-mode", enabled);
      }

      // Build overlay using Trusted-Types-safe DOM APIs (music.youtube.com blocks innerHTML)
      let overlay = document.getElementById("ytm-mask-video-overlay");
      if (!overlay && document.body) {
        try {
          const SVG_NS = "http://www.w3.org/2000/svg";
          const makeSvg = shapes => {
            const svg = document.createElementNS(SVG_NS, "svg");
            svg.setAttribute("viewBox", "0 0 24 24");
            for (const [tag, attrs] of shapes) {
              const node = document.createElementNS(SVG_NS, tag);
              for (const [k, v] of Object.entries(attrs)) {
                node.setAttribute(k, v);
              }
              svg.appendChild(node);
            }
            return svg;
          };
          const makeBtn = (extraClass, act, title, shapes) => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "ytm-vo-btn" + (extraClass ? " " + extraClass : "");
            btn.setAttribute("data-act", act);
            btn.setAttribute("title", title);
            btn.setAttribute("aria-label", title);
            btn.appendChild(makeSvg(shapes));
            return btn;
          };

          overlay = document.createElement("div");
          overlay.id = "ytm-mask-video-overlay";

          const topBar = document.createElement("div");
          topBar.className = "ytm-vo-bar ytm-vo-top vo-only-pip";
          topBar.appendChild(
            makeBtn("", "exit_pip", "Back to normal view", [
              ["polyline", { points: "15 3 21 3 21 9" }],
              ["line", { x1: "21", y1: "3", x2: "14", y2: "10" }],
              ["polyline", { points: "9 21 3 21 3 15" }],
              ["line", { x1: "3", y1: "21", x2: "10", y2: "14" }],
            ])
          );
          topBar.appendChild(
            makeBtn("", "close_pip", "Close miniplayer (keeps playing)", [
              ["line", { x1: "18", y1: "6", x2: "6", y2: "18" }],
              ["line", { x1: "6", y1: "6", x2: "18", y2: "18" }],
            ])
          );

          const bottomBar = document.createElement("div");
          bottomBar.className = "ytm-vo-bar ytm-vo-bottom-right";
          bottomBar.appendChild(
            makeBtn("vo-only-normal", "enter_pip", "Miniplayer (Picture-in-Picture)", [
              ["rect", { x: "3", y: "4", width: "18", height: "14", rx: "2" }],
              ["rect", { x: "12", y: "10", width: "7", height: "5", rx: "1", fill: "currentColor", stroke: "none" }],
            ])
          );
          bottomBar.appendChild(
            makeBtn("vo-only-not-fs", "toggle_fullscreen", "Fullscreen", [
              ["polyline", { points: "4 9 4 4 9 4" }],
              ["polyline", { points: "15 4 20 4 20 9" }],
              ["polyline", { points: "20 15 20 20 15 20" }],
              ["polyline", { points: "9 20 4 20 4 15" }],
            ])
          );
          bottomBar.appendChild(
            makeBtn("vo-only-fs", "exit_fullscreen", "Exit fullscreen (Esc)", [
              ["polyline", { points: "9 4 9 9 4 9" }],
              ["polyline", { points: "20 9 15 9 15 4" }],
              ["polyline", { points: "15 20 15 15 20 15" }],
              ["polyline", { points: "4 15 9 15 9 20" }],
            ])
          );

          overlay.appendChild(topBar);
          overlay.appendChild(bottomBar);

          let idleTimer = null;
          const bumpActivity = () => {
            overlay.classList.remove("vo-idle");
            overlay.classList.add("vo-active");
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = setTimeout(() => {
              overlay.classList.remove("vo-active");
              if (overlay.getAttribute("data-mode") === "fullscreen") {
                overlay.classList.add("vo-idle");
              }
            }, 2200);
          };
          overlay.addEventListener("mousemove", bumpActivity);
          overlay.addEventListener("mouseleave", () => {
            if (idleTimer) clearTimeout(idleTimer);
            overlay.classList.remove("vo-active");
            overlay.classList.remove("vo-idle");
          });

          overlay.addEventListener("click", e => {
            const btn = e.target && e.target.closest && e.target.closest(".ytm-vo-btn");
            e.preventDefault();
            e.stopPropagation();
            if (btn) {
              const act = btn.getAttribute("data-act");
              if (act) postVideoAction(act);
              return;
            }
            // Single click directly on video cleanly toggles play/pause once (no YTM double-toggle)
            window.__ytmMask.togglePlay();
            bumpActivity();
          });

          overlay.addEventListener("dblclick", e => {
            if (e.target && e.target.closest && e.target.closest(".ytm-vo-btn")) return;
            e.preventDefault();
            e.stopPropagation();
            postVideoAction("toggle_fullscreen");
          });

          window.addEventListener(
            "keydown",
            e => {
              if (
                e.key === "Escape" &&
                document.body &&
                document.body.classList.contains("ytm-video-embed-mode") &&
                overlay.getAttribute("data-mode") === "fullscreen"
              ) {
                e.preventDefault();
                e.stopPropagation();
                postVideoAction("exit_fullscreen");
              }
            },
            true
          );

          document.body.appendChild(overlay);
        } catch (_) {}
      }

      if (overlay) {
        overlay.setAttribute("data-mode", m);
        overlay.classList.remove("vo-idle");
      }
      this.syncVideoSize();
      setTimeout(() => this.syncVideoSize(), 140);
      setTimeout(() => this.syncVideoSize(), 360);
    },
    syncVideoSize() {
      try {
        window.dispatchEvent(new Event("resize"));
        const mp = document.querySelector("#movie_player");
        if (mp && typeof mp.setSize === "function" && window.innerWidth > 0 && window.innerHeight > 0) {
          mp.setSize(window.innerWidth, window.innerHeight);
        }
      } catch (_) {}
    },
    goBack() {
      closePlayerOverlayIfOpen();
      window.history.back();
      scheduleSync(350);
    },
    goForward() {
      closePlayerOverlayIfOpen();
      window.history.forward();
      scheduleSync(350);
    },
    refresh() {
      window.location.reload();
    },
    scrollMore() {
      const root = getActiveBrowseRoot(inferRoute(window.location.href));
      const cont =
        root &&
        Array.from(root.querySelectorAll("ytmusic-continuation-item-renderer")).find(
          el => !isHiddenEl(el) && !el.closest("ytmusic-player-page")
        );
      if (cont) {
        try {
          cont.scrollIntoView({ block: "end", behavior: "instant" });
        } catch (_) {}
      }
      const scroller = document.querySelector("ytmusic-app-layout");
      if (scroller) {
        scroller.scrollTop = Math.max(scroller.scrollTop + 1400, scroller.scrollHeight);
      }
      window.scrollTo(0, Math.max(window.scrollY + 1400, document.documentElement.scrollHeight));
      setTimeout(() => sendState(true), 700);
      setTimeout(() => sendState(true), 1400);
    },
    requestQueue() {
      openPlayerTab("up next");
    },
    playQueueItem(idx) {
      const i = Number(idx);
      const items = getVisibleQueueItems();
      if (!Number.isInteger(i) || i < 0 || i >= items.length) return;
      const item = items[i];
      const wasSelected = item.hasAttribute("selected");
      const playRenderer = item.querySelector("ytmusic-play-button-renderer, .play-button");
      const innerBtn =
        (playRenderer &&
          playRenderer.querySelector(".content-wrapper, button, #play-button, yt-icon")) ||
        playRenderer ||
        item.querySelector(".left-items") ||
        item;

      clickEl(innerBtn);

      if (!wasSelected) {
        setTimeout(() => {
          const curItems = getVisibleQueueItems();
          const curItem = curItems[i] || item;
          if (curItem && curItem.hasAttribute("selected")) {
            sendState(true);
            return;
          }
          if (playRenderer && playRenderer !== innerBtn) {
            clickEl(playRenderer);
          }
          try {
            curItem.dispatchEvent(
              new MouseEvent("dblclick", { bubbles: true, cancelable: true, composed: true })
            );
          } catch (_) {}
          const ep =
            (playRenderer && playRenderer.playNavigationEndpoint) ||
            (curItem.data && curItem.data.navigationEndpoint) ||
            (curItem.__data && curItem.__data.data && curItem.__data.data.navigationEndpoint);
          if (ep) {
            spaNavigateEndpoint(ep, null);
          }
          setTimeout(() => sendState(true), 250);
          setTimeout(() => sendState(true), 750);
        }, 180);
      } else {
        scheduleSync(180);
        setTimeout(() => sendState(true), 500);
      }
    },
    moveQueueItem(fromIdx, toIdx) {
      const from = Number(fromIdx);
      const to = Number(toIdx);
      if (!Number.isInteger(from) || !Number.isInteger(to) || from === to || from < 0 || to < 0) {
        return;
      }

      const queue = getActiveQueueContainer();
      const items = getVisibleQueueItems();
      if (!queue || from >= items.length || to >= items.length) return;

      const movedTitle = cleanText(items[from].querySelector(".song-title"));

      // 1. Primary path: dispatch YouTube Music's real queue-store MOVE_ITEM action / event
      let dispatched = false;
      try {
        const store =
          queue.store ||
          (document.querySelector("ytmusic-app") && document.querySelector("ytmusic-app").store);
        if (store && typeof store.dispatch === "function") {
          store.dispatch({
            type: "MOVE_ITEM",
            payload: { fromIndex: from, toIndex: to },
          });
          dispatched = true;
        } else if (typeof queue.dispatch === "function") {
          queue.dispatch({
            type: "MOVE_ITEM",
            payload: { fromIndex: from, toIndex: to },
          });
          dispatched = true;
        }
      } catch (_) {}

      // 2. Also fire real DOM drag gesture if store dispatch didn't move the item
      setTimeout(() => {
        const after = getVisibleQueueItems();
        const atTarget = after[to] && cleanText(after[to].querySelector(".song-title"));
        if (dispatched && atTarget === movedTitle) {
          sendState(true);
          return;
        }
        try {
          const curItems = getVisibleQueueItems();
          const srcEl = curItems[from];
          const dstEl = curItems[to];
          if (!srcEl || !dstEl) return;
          srcEl.scrollIntoView({ block: "nearest" });
          const sRect = srcEl.getBoundingClientRect();
          const dRect = dstEl.getBoundingClientRect();
          const sx = sRect.left + sRect.width * 0.5;
          const sy = sRect.top + sRect.height * 0.5;
          const dx = dRect.left + dRect.width * 0.5;
          const dy = from < to ? dRect.bottom - 4 : dRect.top + 4;

          const fire = (target, type, x, y, buttons) => {
            target.dispatchEvent(
              new MouseEvent(type, {
                bubbles: true,
                cancelable: true,
                composed: true,
                clientX: x,
                clientY: y,
                buttons,
              })
            );
          };

          fire(srcEl, "mousedown", sx, sy, 1);
          const steps = 6;
          for (let i = 1; i <= steps; i++) {
            const t = i / steps;
            fire(document, "mousemove", sx + (dx - sx) * t, sy + (dy - sy) * t, 1);
          }
          fire(document, "mouseup", dx, dy, 0);
        } catch (_) {}
        setTimeout(() => sendState(true), 260);
      }, 120);
    },
    toggleAutoplay() {
      const toggle = getAutoplayToggle();
      if (!toggle) {
        openPlayerTab("up next");
        setTimeout(() => {
          const retryToggle = getAutoplayToggle();
          if (retryToggle) clickEl(retryToggle);
          setTimeout(() => sendState(true), 250);
          setTimeout(() => sendState(true), 900);
          setTimeout(() => sendState(true), 1800);
        }, 450);
        return;
      }
      clickEl(toggle);
      scheduleSync(120);
      setTimeout(() => sendState(true), 450);
      setTimeout(() => sendState(true), 1200);
      setTimeout(() => sendState(true), 2200);
    },
    playAutoplayItem(idx) {
      const i = Number(idx);
      const items = getVisibleAutoplayItems();
      if (!Number.isInteger(i) || i < 0 || i >= items.length) return;
      const item = items[i];
      const targetTitle = cleanText(item.querySelector(".song-title"));
      const leftItems = item.querySelector(".left-items") || item;

      // Trigger hover/pointer events so Polymer stamps the lazy-rendered #play-button overlay
      for (const el of [item, leftItems]) {
        try {
          el.scrollIntoView({ block: "nearest", inline: "nearest" });
        } catch (_) {}
        for (const evtName of ["pointerenter", "pointerover", "mouseenter", "mouseover", "mousemove"]) {
          try {
            el.dispatchEvent(
              new MouseEvent(evtName, { bubbles: true, cancelable: true, composed: true })
            );
          } catch (_) {}
        }
      }

      const tryClickPlay = () => {
        const playRenderer = item.querySelector(
          "ytmusic-play-button-renderer#play-button, ytmusic-play-button-renderer, .play-button"
        );
        const innerBtn =
          (playRenderer &&
            playRenderer.querySelector(".content-wrapper, button, #play-button, yt-icon")) ||
          playRenderer;

        if (innerBtn) {
          clickEl(innerBtn);
        } else {
          clickEl(leftItems);
        }

        setTimeout(() => {
          const nowPlayingTitle = cleanText(
            document.querySelector(
              "ytmusic-player-bar .title.ytmusic-player-bar, ytmusic-player-bar yt-formatted-string.title"
            )
          );
          const stillInAutomix = getVisibleAutoplayItems().includes(item);
          if (!stillInAutomix || (targetTitle && nowPlayingTitle === targetTitle)) {
            sendState(true);
            setTimeout(() => sendState(true), 500);
            return;
          }

          const retryRenderer = item.querySelector(
            "ytmusic-play-button-renderer#play-button, ytmusic-play-button-renderer, .play-button"
          );
          if (retryRenderer && retryRenderer !== innerBtn) {
            clickEl(retryRenderer);
          }
          try {
            item.dispatchEvent(
              new MouseEvent("dblclick", { bubbles: true, cancelable: true, composed: true })
            );
          } catch (_) {}
          const ep =
            (retryRenderer && retryRenderer.playNavigationEndpoint) ||
            (item.data && item.data.navigationEndpoint) ||
            (item.__data && item.__data.data && item.__data.data.navigationEndpoint);
          if (ep) {
            spaNavigateEndpoint(ep, null);
          }
          setTimeout(() => sendState(true), 250);
          setTimeout(() => sendState(true), 800);
        }, 200);
      };

      if (item.querySelector("ytmusic-play-button-renderer, .play-button")) {
        tryClickPlay();
      } else {
        setTimeout(tryClickPlay, 80);
      }
    },
    requestLyrics() {
      lyricsRequested = true;
      openPlayerTab("lyrics");
    },
    requestRelated() {
      relatedRequested = true;
      openPlayerTab("related");
    },
    closePlayerPage(fallbackUrl) {
      const token = spaNavToken;
      closePlayerOverlayIfOpen();
      setTimeout(() => {
        if (token !== spaNavToken) return;
        if (isPlayerPageOpen()) {
          closePlayerOverlayIfOpen();
        }
        const stillWatch = isWatchUrl(window.location.href);
        const missingBrowse = !hasVisibleBrowseContent();
        if (stillWatch || missingBrowse) {
          const target =
            fallbackUrl && !isWatchUrl(fallbackUrl)
              ? fallbackUrl
              : stillWatch
                ? "https://music.youtube.com/"
                : null;
          if (target) {
            spaNavigateEndpoint(endpointForUrl(target), target);
            setTimeout(() => sendState(true), 450);
            setTimeout(() => sendState(true), 1100);
            return;
          }
        }
        sendState(true);
      }, 240);
    },
    openSignIn() {
      const link = document.querySelector("a.sign-in-link, ytmusic-nav-bar a[href*='ServiceLogin']");
      if (link) clickEl(link);
    },
  };

  function bootObservers() {
    if (!document.body) {
      window.addEventListener("DOMContentLoaded", bootObservers, { once: true });
      return;
    }

    const observer = new MutationObserver(() => scheduleSync(200));
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        "aria-pressed",
        "checked",
        "should-hide-auto-play-content",
        "state",
        "selected",
        "hidden",
        "opened",
        "repeat-mode",
      ],
    });

    setInterval(() => sendState(false), 500);
    window.addEventListener("popstate", () => scheduleSync(250));
    window.addEventListener("yt-navigate-start", () => {
      lastYtNavEventAt = Date.now();
    });
    window.addEventListener("yt-navigate-finish", () => {
      lastYtNavEventAt = Date.now();
      scheduleSync(250);
      setTimeout(() => sendState(true), 700);
      setTimeout(() => sendState(true), 1600);
    });

    setTimeout(() => sendState(true), 600);
    setTimeout(() => sendState(true), 1800);
  }

  bootObservers();
})();
