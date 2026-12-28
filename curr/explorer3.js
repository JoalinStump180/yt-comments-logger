const DEFAULT_COMMENT_HASH_POLICY = [
  "youtube.com:",
  "  ytd-comment-view-model;#author-text:1,3-4;yt-attributed-string#content-text:1-2,5-6",
  "  ytd-backstage-post-renderer;#author-text:1;yt-formatted-string#content-text:1,3-4",
  "end",
  "othersite.com:",
  "  .comment;ti:\"User Said:\";ti:\"Chatgpt Said:\"",
  "end"
].join("\n");







document.addEventListener("keydown", (e) => {
  if (!e.ctrlKey || e.altKey || e.shiftKey || e.metaKey) return;
  if (e.code !== "Digit8" && e.code !== "Numpad8") return;
  e.preventDefault();               // stop the browser's "go to tab 8"
  if (e.repeat) return;
  console.log("vul: Ctrl+8, starting big load");
  loadAll();
});




const $ = (id) => document.getElementById(id);
    let rows = [];
    let diagnosticRows = [];
    let diagnosticLoggingEnabled = true;
    let filter = "all";
    let selectedId = null;
    let editingTitleId = null;

    function pad(n) { return String(n).padStart(2, "0"); }
    function setNow() {
      const d = new Date();
      $("date").value = `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
      $("time").value = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }

    let includeComments = false;
    let expandCommentsOnUrlHit = false;
    let dedupeCommentId = false;
    let dedupeTitleDaily = false;
    const firstRowByCommentId = new Map();
    const openVideos = new Set();
    // Explicit user folds override automatic expansion caused by comment search hits.
    const foldedVideos = new Set();
    let lastFoldQuery = null;
    const commentsByVideo = new Map();
    const recycledByVideo = new Map();
    const selectedComments = new Set();
    const selectedRows = new Set();
    
    
function videoIdFromStoredUrl(url) {
  const s = String(url || "");

  // watch?v=ID or &v=ID, id is 11 chars but accept the usual safe set
  const v = s.match(/[?&]v=([A-Za-z0-9_-]{6,})/);
  if (v) return v[1];

  // youtu.be/ID
  const short = s.match(/youtu\.be\/([A-Za-z0-9_-]{6,})/);
  if (short) return short[1];

  // /post/ID /shorts/ID /embed/ID /live/ID
  const path = s.match(/\/(?:post|shorts|embed|live)\/([A-Za-z0-9_-]{6,})/);
  if (path) return path[1];

  return "";
}
function videoIdFromStoredUrl2(url) {
  try {
    const u = new URL(url);
    if (u.searchParams.get("v")) return u.searchParams.get("v");
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts[0] === "post" || parts[0] === "shorts" || parts[0] === "embed" || parts[0] === "live") {
      return parts[1] || "";
    }
    return "";
  } catch {
    return "";
  }
}

    // Buffered inserts for imports: one transaction per chunk. (A per-day layout
    // rewrites a whole day per write, so row-by-row inserts would be slow.)
    function createRecordBuffer() {
      const pending = [];
      const stats = { added: 0, errors: 0 };
      async function flush() {
        if (!pending.length) return;
        const batch = pending.splice(0, pending.length);
        try {
          stats.added += await recordsAddMany(batch);
        } catch (_) {
          for (const rec of batch) {
            try { stats.added += await recordsAddMany([rec]); }
            catch (err) { console.error("Failed to insert imported record:", err, rec); stats.errors++; }
          }
        }
      }
      return {
        stats,
        flush,
        async push(rec) {
          pending.push(rec);
          if (pending.length >= 500) await flush();
        }
      };
    }

    function normUrl(u) {
      return String(u || "").trim().replace(/\/+$/, "").toLowerCase();
    }
    function normComment(c) {
      return String(c || "").trim().replace(/\s+/g, " ");
    }
    async function pairExists(url, comments) {
      const u = normUrl(url);
      const c = normComment(comments);
      const all = await getAll();
      return all.some((r) => normUrl(r.url) === u && normComment(r.comments) === c);
    }
    async function addRecord(record) {
      if (await pairExists(record.url, record.comments)) return false;
      const bag = await chrome.storage.local.get({ dailyUrlRetentionLimit: "2:1" });
      const addedId = await addRecordWithDailyUrlLimit(record, bag.dailyUrlRetentionLimit);
      return addedId != null;
    }
    async function deleteRecord(id) {
      return recordDelete(id);
    }
    async function saveCustomTitle(id, value) {
      const newTitle = String(value ?? "").replace(/^\s+|\s+$/g, "");
      await recordMutate(id, (stored) => {
        if (newTitle) stored.customTitle = newTitle;
        else delete stored.customTitle;
      });
      const row = rows.find((item) => Number(item.id) === Number(id));
      if (row) {
        const title = String(value ?? "").replace(/^\s+|\s+$/g, "");
        if (title) row.customTitle = title;
        else delete row.customTitle;
      }
      const diagnostic = diagnosticRows.find((item) => Number(item.id) === Number(id));
      if (diagnostic) {
        const title = String(value ?? "").replace(/^\s+|\s+$/g, "");
        if (title) diagnostic.customTitle = title;
        else delete diagnostic.customTitle;
      }
    }
    // Fast path for startup: fetch only the newest records from IndexedDB.
    // The full getAll() path below remains available for complete search and legacy fallbacks.
    async function getRecent(limit = PAGE) {
      try {
        const recent = await recordsGetRecent(limit);
        if (recent.length >= limit) return recent.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      } catch (_) {}

      // Fallback for old databases, storage-cache-only installs, or an empty index.
      const all = await getAll();
      return all.slice(0, limit);
    }

    function currentRangeMs() {
      const fromMs = parseRangeDateTime($("fromDateText") && $("fromDateText").value);
      const tillMs = parseRangeDateTime($("tillDateText") && $("tillDateText").value, true);
      return {
        fromMs: Number.isFinite(fromMs) ? fromMs : null,
        tillMs: Number.isFinite(tillMs) ? tillMs : null
      };
    }
    function rangeKey(fromMs, tillMs) {
      if (fromMs != null && tillMs != null) return IDBKeyRange.bound(fromMs, tillMs);
      if (fromMs != null) return IDBKeyRange.lowerBound(fromMs);
      if (tillMs != null) return IDBKeyRange.upperBound(tillMs);
      return null;
    }
    async function getAll() {
      const { fromMs, tillMs } = currentRangeMs();
      const key = rangeKey(fromMs, tillMs);
      try {
        const fromIdb = await recordsGetAll({ fromMs, tillMs });
        if (fromIdb.length || key) {
          return fromIdb.sort((a,b) => (b.createdAt||0)-(a.createdAt||0));
        }
      } catch (err) {
        // A range-active query must never fall back to an unfiltered cache or
        // background response: that would silently violate the selected range.
        if (key) throw err;
      }
      try {
        const bag = await chrome.storage.local.get("recordsCache");
        if (Array.isArray(bag.recordsCache) && bag.recordsCache.length) {
          return bag.recordsCache.sort((a,b) => (b.createdAt||0)-(a.createdAt||0));
        }
      } catch (_) {}
      try {
        const res = await chrome.runtime.sendMessage({ type: "get-records" });
        return Array.isArray(res?.rows) ? res.rows : [];
      } catch (_) {
        return [];
      }
    }

    const PAGE = 50;   // first page size; also the render step
    const SEEK_CHUNK = 100;
    let matched = [];
    let shown = 0;
    let seekToken = 0;

    function setSeek(pct, label) {
      $("seek").textContent = label || ("Seek " + pct + "%");
    }

    // Split the search box into tokens. Quoted phrases stay together.
    // A leading hyphen marks an exclusion: -dog or -"a big dog".
    function parseQuery(q) {
      const s = String(q || "").trim();
      if (!s) return [];
      const tokens = [];
      const re = /(-?)"([^"]*)"|(\S+)/g;
      let m;
      while ((m = re.exec(s))) {
        let negative;
        let text;
        let quoted = false;
        if (m[2] != null) {
          negative = m[1] === "-";
          text = m[2];
          // "    apple banana    " will not be trimed.   jcxn
          //text = m[2].trim();
          quoted = true;
        } else {
          const raw = m[3];
          negative = raw.startsWith("-") && raw.length > 1;
          text = (negative ? raw.slice(1) : raw).trim();
        }
        text = text.toLowerCase();
        if (text) tokens.push({ text, negative, quoted });
      }
      return tokens;
    }
    // Negative tokens always exclude. Positive tokens use the selected AND/OR mode.
    // Quoted phrases remain one token, so e.g. "red apple" is matched as a phrase.
    let searchOperator = "AND";
    function hayHasAll(hay, tokens) {
      if (!tokens.length) return true;
      const h = String(hay || "").toLowerCase();
      if (tokens.some((t) => t.negative && h.includes(t.text))) return false;
      const positive = tokens.filter((t) => !t.negative);
      if (!positive.length) return true;
      return searchOperator === "OR"
        ? positive.some((t) => h.includes(t.text))
        : positive.every((t) => h.includes(t.text));
    }
    // Search-range switches: datetime is opt-in; URL and title are opt-out.
    let searchInDateTime = false;
    let searchInUrl = true;
    let searchInTitle = true;

    function historyDateTimeHay(r) {
      return [r.date, r.time].filter(Boolean).join(" ");
    }
    // History notes/comments remain searchable; the three switches gate only
    // their corresponding fields, not the visible columns or filtering sidebar.
    function pageHay(r) {
      return [
        searchInDateTime ? historyDateTimeHay(r) : "",
        searchInTitle ? [r.title, r.customTitle].filter(Boolean).join(" ") : "",
        searchInUrl ? r.url : "",
        r.comments,
        String(r.id)
      ].join(" ");
    }
    function videoRowForId(videoId, preferredRow) {
      if (preferredRow && videoIdFromStoredUrl(preferredRow.url) === videoId) return preferredRow;
      return rows.find((r) => videoIdFromStoredUrl(r.url) === videoId) || null;
    }
    function loggedStamp(c) {
      const d = new Date(c.createdAt);
      if (!c.createdAt || Number.isNaN(d.getTime())) return "";
      const p = (n) => String(n).padStart(2, "0");
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    }
    function commentDateTimeHay(c) {
      let created = "";
      if (typeof c.createdAt === "number" && Number.isFinite(c.createdAt)) {
        created = new Date(c.createdAt).toLocaleString();
      } else if (c.createdAt) {
        created = String(c.createdAt);
      }
      return [loggedStamp(c), c.publishedTime, created].filter(Boolean).join(" ");
    }
    // URL/title metadata belongs to the video, so it is searchable from each
    // associated comment as well as from the history row itself.
    function commentHay(c, preferredRow) {
      const videoId = String(c.videoId || "");
      const videoRow = videoRowForId(videoId, preferredRow);
      const videoUrl = videoRow ? videoRow.url : (videoId ? `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}` : "");
      return [
        c.commentId, c.text, c.author, c.handle, c.channelId, String(c.localIndex),
        searchInDateTime ? commentDateTimeHay(c) : "",
        searchInUrl ? [videoUrl, c.sourceUrl].join(" ") : "",
        searchInTitle && videoRow ? [videoRow.title, videoRow.customTitle].filter(Boolean).join(" ") : ""
      ].join(" ");
    }
    function pageHits(r, q) {
      return hayHasAll(pageHay(r), parseQuery(q));
    }
    function commentHits(list, q, preferredRow) {
      const tokens = parseQuery(q);
      return (list || []).filter((c) => hayHasAll(commentHay(c, preferredRow), tokens));
    }
    function commentHitsAny(list, q, preferredRow) {
      const tokens = parseQuery(q);
      if (!tokens.length) return [];
      const positive = tokens.filter((t) => !t.negative);
      const negative = tokens.filter((t) => t.negative);
      return (list || []).filter((c) => {
        const h = commentHay(c, preferredRow).toLowerCase();
        if (negative.some((t) => h.includes(t.text))) return false;
        // For negative-only searches, all comments that pass the exclusions
        // are valid hits. Otherwise this helper finds partial positive hits.
        return positive.length === 0 || positive.some((t) => h.includes(t.text));
      });
    }
    // Fields that belong to the comment itself, excluding video URL/title metadata.
    // This distinction lets the URL-hit checkbox decide whether a URL match alone
    // should expose every comment, rather than making every comment look like a hit.
    function commentOwnHay(c) {
      return [c.commentId, c.text, c.author, c.handle, c.channelId, String(c.localIndex),
        searchInDateTime ? commentDateTimeHay(c) : "", c.sourceUrl].join(" ");
    }
    function commentOwnHitsAny(list, q) {
      const tokens = parseQuery(q);
      if (!tokens.length) return [];
      const positive = tokens.filter(t => !t.negative);
      const negative = tokens.filter(t => t.negative);
      return (list || []).filter(c => {
        const h = commentOwnHay(c).toLowerCase();
        if (negative.some(t => h.includes(t.text))) return false;
        return positive.length === 0 || positive.some(t => h.includes(t.text));
      });
    }
    function matchRow(r, q) {
      if (filter === "diagnostic") {
        if (!q) return true;
        return [r.title, r.customTitle, r.url, r.comments].join(" ").toLowerCase().includes(String(q).toLowerCase());
      }
      const url = (r.url || "").toLowerCase();
      if (filter === "yt" && !url.includes("youtube.com") && !url.includes("youtu.be")) return false;
      if (filter === "other" && (url.includes("youtube.com") || url.includes("youtu.be"))) return false;
      if (filter === "recycle") {
        const vid = videoIdFromStoredUrl(r.url);
        if (!(recycledByVideo.get(vid) || []).length) return false;
      }
      if (!q) return true;
      if (pageHits(r, q)) return true;
      if (!includeComments) return false;
      const vid = videoIdFromStoredUrl(r.url);
      const list = activeComments(vid);
      if (commentHits(list, q, r).length) return true;
      return hayHasAll(pageHay(r) + " " + list.map((c) => commentHay(c, r)).join(" "), parseQuery(q));
    }

    function activeComments(vid) {
      return filter === "recycle" ? (recycledByVideo.get(vid) || []) : (commentsByVideo.get(vid) || []);
    }
    function commentBlock(list, q = "") {
      if (!list.length) return `<div class="cmt">No comments logged for this video.</div>`;
      return list.map((c) =>
        `<div class="cmt ${selectedComments.has(c.recordKey) ? "sel" : ""}" data-key="${esc(c.recordKey)}"><span class="uid">#${highlightSearchText(c.localIndex ?? "?", q)}  ${highlightSearchText(loggedStamp(c), q)}  ${highlightSearchText(c.handle || (c.author ? "@" + c.author : ""), q)}  ${highlightSearchText(c.channelId || "", q)}  ${highlightSearchText(c.publishedTime || "", q)}  ${highlightSearchText(c.commentId || "", q)}</span>\n${highlightSearchText(c.text || "", q)}</div>`
      ).join("");
    }

    // Use the item's own stable identity, not commentId alone. In particular,
    // uploader posts currently share the sentinel commentId "__post__"; their
    // recordKey still distinguishes each post (videoId|commentId).
    function commentIdentityKey(c) {
      const recordKey = String(c?.recordKey || "").trim();
      if (recordKey) return recordKey;
      // Compatibility fallback for imported/older rows that lack recordKey.
      const videoId = String(c?.videoId || "").trim();
      const commentId = String(c?.commentId || "").trim();
      return videoId && commentId ? `${videoId}|${commentId}` : "";
    }

    function onlyFirstRow(list, rowId) {
      if (!dedupeCommentId) return list;
      return (list || []).filter((c) => {
        const key = commentIdentityKey(c);
        return key && firstRowByCommentId.get(key) === rowId;
      });
    }
    function rebuildFirstRowMap() {
      firstRowByCommentId.clear();
      if (!dedupeCommentId) return;
      for (const r of matched) {
        const list = activeComments(videoIdFromStoredUrl(r.url));
        for (const c of list) {
          const key = commentIdentityKey(c);
          if (key && !firstRowByCommentId.has(key)) firstRowByCommentId.set(key, r.id);
        }
      }
    }

    // Keep only the newest row for each canonicalized non-empty title on each date.
    // Canonicalization removes every "time" + 6-digit field (e.g. time123456).
    // This only changes the displayed/matched list; stored history rows are untouched.
    function onlyNewestTitlePerDay(list) {
      if (!dedupeTitleDaily) return list;
      const winnerByKey = new Map();
      const dateTimeValue = (r) => {
        const value = Date.parse(`${String(r.date || "").trim()}T${String(r.time || "00:00").trim()}`);
        return Number.isFinite(value) ? value : -Infinity;
      };
      const canonicalTitle = (r) => String(r.customTitle || r.title || "").trim().replace(/time[0-9]{6}/gi, "").trim();
      const isNewer = (candidate, current) => {
        const a = dateTimeValue(candidate);
        const b = dateTimeValue(current);
        if (a !== b) return a > b;
        return Number(candidate.id) > Number(current.id);
      };
      for (const r of list || []) {
        const originalTitle = String(r.customTitle || r.title || "").trim();
        // Truly empty titles are common for manually-created rows; don't collapse them.
        if (!originalTitle) continue;
        const title = canonicalTitle(r);
        const key = JSON.stringify([String(r.date || ""), title]);
        const current = winnerByKey.get(key);
        if (!current || isNewer(r, current)) winnerByKey.set(key, r);
      }
      const winners = new Set(winnerByKey.values());
      return (list || []).filter((r) => {
        const originalTitle = String(r.customTitle || r.title || "").trim();
        return !originalTitle || winners.has(r);
      });
    }

    // Shared canonical URL rule: the display/export cap and the actual storage
    // retention cap must group URLs identically.
    function canonicalUrlForDailyExport(rawUrl) {
      return canonicalUrlForDailyLimit(rawUrl);
    }

    // Parse a stable:fly setting. Missing second field is explicitly zero.
    function parseStableFlySetting(value) {
      if (typeof value === "number" && Number.isFinite(value)) return { stable: 0, fly: Math.max(0, Math.floor(value)) };
      const raw = String(value == null ? "" : value).trim();
      if (!raw) return { stable: 0, fly: 0 };
      const parts = raw.split(":", 2);
      const parse = v => /^\d+$/.test(String(v || "").trim()) ? Math.max(0, Number(v)) : 0;
      return { stable: parse(parts[0]), fly: parse(parts.length > 1 ? parts[1] : "0") };
    }

    // Display/export filter: classify chronologically into the first N stable
    // rows and the remaining rolling fly rows, then select newest within each.
    // This never changes IndexedDB.
    function limitNewestPerUrlPerDay(list, setting, retentionSetting, classificationRows = list) {
      const displayLimits = parseStableFlySetting(setting);
      const retentionLimits = parseStableFlySetting(retentionSetting);
      const groups = new Map();
      const keepUnkeyed = [];
      // Compare rows by id, not by object identity: Export passes a freshly read
      // list plus the already-loaded `rows`, which are different objects.
      const keyOf = (r) => (r && r.id != null ? "id:" + r.id : r);
      const timestampOf = (r) => {
        const createdAt = Number(r.createdAt);
        if (Number.isFinite(createdAt) && createdAt > 0) return createdAt;
        const parsed = Date.parse(`${String(r.date || "").trim()}T${String(r.time || "00:00").trim()}`);
        return Number.isFinite(parsed) ? parsed : -Infinity;
      };
      for (const r of classificationRows || []) {
        const url = canonicalUrlForDailyExport(r.url);
        if (!url) { keepUnkeyed.push(r); continue; }
        const day = String(r.date || "").trim() || (() => {
          const ts = timestampOf(r);
          if (!Number.isFinite(ts)) return "";
          const d = new Date(ts);
          return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        })();
        const key = JSON.stringify([day, url]);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(r);
      }
      const winners = new Set(keepUnkeyed.map(keyOf));
      for (const group of groups.values()) {
        group.sort((a, b) => {
          const delta = timestampOf(a) - timestampOf(b);
          return delta || Number(a.id || 0) - Number(b.id || 0);
        });
        const stable = group.slice(0, retentionLimits.stable);
        const fly = group.slice(retentionLimits.stable);
        const stableShown = displayLimits.stable > 0 ? stable.slice(-displayLimits.stable) : [];
        const flyShown = displayLimits.fly > 0 ? fly.slice(-displayLimits.fly) : [];
        for (const r of [...stableShown, ...flyShown]) winners.add(keyOf(r));
      }
      return (list || []).filter(r => winners.has(keyOf(r)));
    }

    const listWrap = document.querySelector(".listwrap");
    let lazyNoHitObserver = null;
    let matchedById = new Map();
    let matchedIndexById = new Map();
    const LAZY_NO_HIT_KEY = "lazyNoHitItems";
    function noHitDisplayMode() {
      return !!$("q").value.trim() && $("showNonHitItems").checked;
    }
    function updateHitSlider(activeIndex = -1) {
      const slider = $("hitSlider");
      const count = currentHitRows.length;
      slider.max = String(Math.max(1, count));
      slider.disabled = count === 0;
      if (count) slider.value = String(Math.max(1, Math.min(count, activeIndex >= 0 ? activeIndex + 1 : 1)));
      $("hitPosition").textContent = count
        ? `${activeIndex >= 0 ? activeIndex + 1 : 0} / ${count} hits`
        : "0 / 0 hits";
    }
    function makeLazyPlaceholder(r) {
      return `<tr class="lazy-placeholder" data-id="${r.id}" aria-label="Non-hit item placeholder"><td></td><td></td><td></td><td></td><td></td></tr>`;
    }
    function observeLazyPlaceholders(root = $("tbody")) {
      if (!lazyNoHitObserver) return;
      root.querySelectorAll("tr.lazy-placeholder").forEach(row => lazyNoHitObserver.observe(row));
    }
    if ("IntersectionObserver" in window) {
      lazyNoHitObserver = new IntersectionObserver(entries => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const placeholder = entry.target;
          lazyNoHitObserver.unobserve(placeholder);
          const id = Number(placeholder.dataset.id);
          const record = matchedById.get(id);
          if (!record || !placeholder.isConnected) continue;
          const holder = document.createElement("tbody");
          holder.innerHTML = rowHtml(record);
          const rendered = holder.firstElementChild;
          if (rendered) placeholder.replaceWith(rendered);
        }
      }, { root: listWrap, rootMargin: "300px 0px", threshold: 0 });
    }

    // Rebuild only the detail row and the +/- glyph of every visible row that
    // belongs to one video. Used after a fold change.
    function refreshFoldedRows(vid) {
      const sourceRows = filter === "diagnostic" ? diagnosticRows : rows;
      const buttons = document.querySelectorAll(`#tbody .fold[data-vid="${CSS.escape(vid)}"]`);
      for (const currentFold of buttons) {
        const mainRow = currentFold.closest("tr[data-id]");
        if (!mainRow) continue;
        const rowId = Number(mainRow.dataset.id);
        const record = matchedById.get(rowId) || sourceRows.find((r) => Number(r.id) === rowId);
        if (!record) continue;
        const scratch = document.createElement("tbody");
        scratch.innerHTML = rowHtml(record);
        const renderedMain = scratch.querySelector("tr[data-id]");
        const newDetail = scratch.querySelector("tr.cmt-row");
        const oldDetail = mainRow.nextElementSibling;
        if (oldDetail && oldDetail.matches("tr.cmt-row") && oldDetail.dataset.vid === vid) oldDetail.remove();
        if (newDetail) mainRow.insertAdjacentElement("afterend", newDetail);
        const newFold = renderedMain && renderedMain.querySelector(".fold");
        if (newFold) currentFold.textContent = newFold.textContent;
      }
    }

    function rowHtml(r) {
      const vid = videoIdFromStoredUrl(r.url);
      const q = $("q").value.trim().toLowerCase();
      const all = onlyFirstRow(activeComments(vid), r.id);
      const fullHits = q && includeComments ? commentHits(all, q, r) : [];
      const partHits = q && includeComments ? commentHitsAny(all, q, r) : [];
      const hits = fullHits.length ? fullHits : partHits;
      const tokens = parseQuery(q);
      const positiveTokens = tokens.filter(t => !t.negative);
      const urlHit = !!q && searchInUrl && positiveTokens.length > 0 && hayHasAll(r.url || "", tokens);
      // With the checkbox on, a URL hit OR a hit in any comment-owned field
      // (text, @handle/author, channel ID, etc.) unfolds every comment on that video.
      const commentOwnHits = q && includeComments ? commentOwnHitsAny(all, q) : [];
      const showAllForHit = expandCommentsOnUrlHit && (urlHit || commentOwnHits.length > 0);
      // URL/title metadata repeated in commentHay must not count as a comment hit
      // by itself when the expand-all checkbox is off.
      const urlOnlyHits = urlHit && !showAllForHit ? commentOwnHits : hits;
      const auto = includeComments && !!q && urlOnlyHits.length > 0;
      const show = !noHitDisplayMode() && vid && !foldedVideos.has(vid) && (openVideos.has(vid) || auto || showAllForHit || filter === "recycle");
      const fold = vid && !noHitDisplayMode()
        ? `<button class="fold" data-vid="${esc(vid)}" type="button">${show ? "?" : "+"}</button><button class="selall" data-vid="${esc(vid)}" type="button" title="Select all/none comments">?</button>`
        : "";
      const detail = show
        ? `<tr class="cmt-row" data-vid="${esc(vid)}"><td colspan="5">${commentBlock(showAllForHit ? all : (auto ? urlOnlyHits : all), q)}</td></tr>`
        : "";
      const isSearchHit = !!q && matchRow(r, q);
      const shownTitle = String(r.customTitle || r.title || "");
      const canEditTitle = filter !== "diagnostic";
 
        
          
          
            const openTabBtn = r.url
      ? ` <button type="button" class="open-tab-btn" data-url="${esc(r.url)}" title="Open in new tab" aria-label="Open in new tab">↗</button>`
      : "";
    const titleCell = canEditTitle && editingTitleId === r.id
      ? `<div class="title-editor"><textarea class="title-edit-input" data-title-id="${r.id}" rows="3">${esc(shownTitle)}</textarea><div class="title-edit-actions"><button type="button" class="title-save" data-title-id="${r.id}">Save</button><button type="button" class="title-cancel" data-title-id="${r.id}">Cancel</button></div></div>`
      : `${canEditTitle ? ` <button type="button" class="title-edit-btn" data-title-id="${r.id}" title="Edit title" aria-label="Edit title">✎</button>` : ""}${openTabBtn}   <span class="title-text">${highlightSearchText(shownTitle, q)}</span>`;
        
        
        
        
        
          return `<tr data-id="${r.id}" class="${r.id===selectedId?"sel":""} ${selectedRows.has(r.id)?"row-sel":""} ${isSearchHit?"search-hit-row":"search-non-hit"}">
          <td>${esc(r.date)}</td>
          <td>${esc(r.time)}</td>
          <td class="title-cell" title="${esc(shownTitle)}">${fold}${titleCell}</td>
          <td title="${esc(r.url)}">${highlightSearchText(r.url || "", q)}</td>
          <td>${r.id}</td>
        </tr>${detail}`;
    }

    function paintPreview() {
      const cur = (filter === "diagnostic" ? diagnosticRows : rows).find((x) => x.id === selectedId);
      const box = $("preview");
      if (!cur) {
        box.textContent = "Select a row to preview.";
        return;
      }
      const url = cur.url || "";
      box.innerHTML =
        `${esc(cur.date)} ${esc(cur.time)}<br>` +
        `${esc(cur.customTitle || cur.title || "")}<br>` +
        (cur.diagnostic ? `${esc(cur.diagnostic.author || "")}<br>${esc(cur.diagnostic.text || "")}<br>Parent ID: ${esc(cur.diagnostic.parentId || "")}<br>Candidate hrefs: ${esc((cur.diagnostic.candidateHrefs || []).join(" | "))}<br>` : "") +
        `<button type="button" id="copyUrlBtn" class="copy-url">[copy to clip]</button> ${esc(url)}`;
      const btn = $("copyUrlBtn");
      if (!btn) return;
      btn.onclick = async () => {
        try {
          await navigator.clipboard.writeText(url);
          btn.textContent = "[copied]";
          setTimeout(() => { if (btn.isConnected) btn.textContent = "[copy to clip]"; }, 1200);
        } catch (_) {
          btn.textContent = "[copy failed]";
        }
      };
    }

    function renderSlice(reset) {
      const tb = $("tbody");
      if (reset) {
        shown = 0;
        if (lazyNoHitObserver) lazyNoHitObserver.disconnect();
        tb.innerHTML = "";
      }

      const allRowsMode = noHitDisplayMode();
      const lazyAllRows = allRowsMode && $("lazyNoHitItems").checked && !!lazyNoHitObserver;
      if (reset && allRowsMode && !lazyAllRows) {
        // With non-hits enabled and lazy rendering OFF, render every record
        // in the active From–Till filtered result set immediately.
        const html = matched.map(rowHtml).join("");
        if (html) tb.insertAdjacentHTML("beforeend", html);
        shown = matched.length;
      } else if (reset && lazyAllRows) {
        // In lazy mode, put EVERY record into the middle pane immediately.
        // Non-hits occupy fixed-height empty rows; hits are rendered normally.
        // The observer hydrates non-hit placeholders as they approach the viewport.
        const q = $("q").value.trim().toLowerCase();
        const html = matched.map(r => matchRow(r, q) ? rowHtml(r) : makeLazyPlaceholder(r)).join("");
        if (html) tb.insertAdjacentHTML("beforeend", html);
        shown = matched.length;
        observeLazyPlaceholders(tb);
      } else {
        const next = matched.slice(shown, shown + PAGE);
        if (next.length) {
          tb.insertAdjacentHTML("beforeend", next.map(rowHtml).join(""));
        }
        shown += next.length;
      }
      document.documentElement.classList.toggle("no-hit-mode", noHitDisplayMode());
      $("empty").hidden = matched.length > 0;
      $("status").textContent = shown + " of " + matched.length + " shown";
      paintPreview();
    }

    function renderNavigationKeywords(q) {
      const host = $("navKeywords");
      if (!host) return;
      const tokens = parseQuery(q).filter(t => !t.negative);
      const seen = new Set();
      const unique = tokens.filter(t => {
        const key = t.text;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      // Keep a user's checkbox choices for tokens that remain in the query.
      const nextChecks = new Map();
      host.innerHTML = unique.map((token, index) => {
        const key = token.text;
        const checked = navigationKeywordChecks.has(key) ? navigationKeywordChecks.get(key) : true;
        nextChecks.set(key, checked);
        const label = token.quoted ? `"${token.text}"` : token.text;
        return `<label class="nav-keyword" title="Prev/Next navigation keyword"><input type="checkbox" data-nav-keyword="${esc(key)}" ${checked ? "checked" : ""}><span>${esc(label)}</span></label>`;
      }).join("");
      navigationKeywordChecks = nextChecks;
      host.querySelectorAll('input[data-nav-keyword]').forEach(input => {
        input.addEventListener("change", () => {
          navigationKeywordChecks.set(input.dataset.navKeyword, input.checked);
          rebuildNavigationHitRows();
        });
      });
      rebuildNavigationHitRows();
    }

    function navigationHay(r) {
      const vid = videoIdFromStoredUrl(r.url);
      const comments = includeComments ? activeComments(vid).map(c => commentHay(c, r)).join(" ") : "";
      return (pageHay(r) + " " + comments).toLowerCase();
    }

    function rebuildNavigationHitRows() {
      const selectedKeywords = [...navigationKeywordChecks.entries()]
        .filter(([, checked]) => checked)
        .map(([text]) => text);
      navigationHitRows = selectedKeywords.length
        ? matched.filter(r => {
            const hay = navigationHay(r);
            return selectedKeywords.some(keyword => hay.includes(keyword));
          })
        : [];
      const label = $("navHitPosition");
      if (label) label.textContent = `${navigationHitRows.length} nav hits`;
    }

    function seek(q) {
      // A changed query gets a fresh automatic-expansion decision; a fold click
      // reruns seek with the same query and therefore keeps the user override.
      const foldQuery = String(q || "").trim().toLowerCase();
      if (lastFoldQuery !== null && foldQuery !== lastFoldQuery) foldedVideos.clear();
      lastFoldQuery = foldQuery;
      const sourceRows = filter === "diagnostic" ? diagnosticRows : rows;
      const fromMs = parseRangeDateTime($("fromDateText").value);
      const tillMs = parseRangeDateTime($("tillDateText").value, true);
      const inDateRange = (r) => {
        const stamp = parseRangeDateTime(`${String(r.date || "").trim()} ${String(r.time || "00:00").trim()}`);
        if (!Number.isFinite(stamp)) return false;
        return (!Number.isFinite(fromMs) || stamp >= fromMs) && (!Number.isFinite(tillMs) || stamp <= tillMs);
      };
      let hitRows = sourceRows.filter((r) => inDateRange(r) && matchRow(r, q));
      matched = q && $("showNonHitItems").checked
        ? sourceRows.filter((r) => inDateRange(r) && matchRow(r, ""))
        : hitRows;
      if (filter !== "diagnostic") {
        matched = onlyNewestTitlePerDay(matched);
        hitRows = onlyNewestTitlePerDay(hitRows);

        // Apply the Tab 2 URL/day limit to the on-screen list and hit navigation.
        // This is a display filter only; rows in IndexedDB remain intact.
        const newestLimit = readNewestPerUrlDayLimit();
        const retentionLimit = String($("dailyUrlRetentionLimit")?.value ?? "2:1").trim() || "2:1";
        matched = limitNewestPerUrlPerDay(matched, newestLimit, retentionLimit, rows);
        hitRows = limitNewestPerUrlPerDay(hitRows, newestLimit, retentionLimit, rows);
      }
      currentHitRows = q ? hitRows : [];
      matchedById = new Map(matched.map(r => [Number(r.id), r]));
      matchedIndexById = new Map(matched.map((r, i) => [Number(r.id), i]));
      if (!keepViewOnce) renderNavigationKeywords(q);
      document.documentElement.classList.toggle("no-hit-mode", noHitDisplayMode());
      updateHitSlider(keepViewOnce ? currentHitRows.findIndex((r) => Number(r.id) === Number(selectedId)) : -1);
      rebuildFirstRowMap();
      setSeek(100, "Seek 100% · " + matched.length);
      if (keepViewOnce) {
        // History is still arriving (older days only): keep what is on screen.
        keepViewOnce = false;
        renderAfterGrow();
      } else {
        renderSlice(true);
      }
    }

    function esc(s) {
      return String(s ?? "").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");
    }
    // Highlight positive search tokens in visible URL/title/comment text.
    // Each distinct positive token gets a stable palette color for this query.
    // Longer terms are matched first so a phrase is not split by a shorter token.
    // Source text is escaped before insertion, preventing markup injection.
    function highlightSearchText(value, q) {
      const source = String(value ?? "");
      const terms = [...new Set(parseQuery(q)
        .filter(t => !t.negative)
        .map(t => t.text)
        .filter(Boolean))];
      if (!terms.length) return esc(source);

      const colorsByTerm = new Map(terms.map((term, index) => [term, index % 8]));
      const matchTerms = [...terms].sort((a, b) => b.length - a.length);
      const escapeRegExp = (term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(matchTerms.map(escapeRegExp).join("|"), "ig");
      let out = "", last = 0, m;
      while ((m = re.exec(source))) {
        const colorIndex = colorsByTerm.get(m[0].toLowerCase()) ?? 0;
        out += esc(source.slice(last, m.index)) +
          `<mark class="search-hit search-hit-${colorIndex}">${esc(m[0])}</mark>`;
        last = m.index + m[0].length;
        if (!m[0].length) re.lastIndex++;
      }
      return out + esc(source.slice(last));
    }

    // One piece of comments, newest createdAt first. `after` is where the
    // previous piece stopped: { at: createdAt, pk: primary key }.
    function readCommentPiece(db, key, after, limit) {
      return new Promise((resolve, reject) => {
        const index = db.transaction(COMMENT_STORE, "readonly").objectStore(COMMENT_STORE).index("byCreatedAt");
        let range = key;
        if (after) {
          range = key && key.lower !== undefined
            ? IDBKeyRange.bound(key.lower, after.at, key.lowerOpen, false)
            : IDBKeyRange.upperBound(after.at);
        }
        const rows = [];
        let last = after;
        const req = index.openCursor(range, "prev");
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const cur = req.result;
          if (!cur) return resolve({ rows, last, done: true });
          // Same createdAt as the last piece: skip the ones already read.
          if (after && indexedDB.cmp(cur.key, after.at) === 0 && indexedDB.cmp(cur.primaryKey, after.pk) >= 0) {
            cur.continue();
            return;
          }
          rows.push(cur.value);
          last = { at: cur.key, pk: cur.primaryKey };
          if (rows.length >= limit) return resolve({ rows, last, done: false });
          cur.continue();
        };
      });
    }

    async function loadCommentsIndex(range = currentRangeMs(), runToken = null, token = commentsToken) {
      commentsByVideo.clear();
      recycledByVideo.clear();
      const key = rangeKey(range.fromMs, range.tillMs);
      const stale = () => token !== commentsToken || (runToken != null && runToken !== loadRun);
      const byOrder = (a, b) => (a.localIndex || a.createdAt || 0) - (b.localIndex || b.createdAt || 0);
      const touched = new Set();
      const add = (items) => {
        for (const c of items) {
          const bag = c.recycled ? recycledByVideo : commentsByVideo;
          const list = bag.get(c.videoId) || [];
          list.push(c);
          bag.set(c.videoId, list);
          touched.add(list);
        }
        for (const list of touched) list.sort(byOrder);
        touched.clear();
      };
      try {
        const db = await openDb();
        const store = () => db.transaction(COMMENT_STORE, "readonly").objectStore(COMMENT_STORE);
        const request = (req) => new Promise((resolve, reject) => {
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        if (!store().indexNames.contains("byCreatedAt")) {
          if (key) throw new Error('Date-range query requires the "comments.byCreatedAt" index.');
          const all = await request(store().getAll());
          if (stale()) return;
          add(all);
        } else {
          let after = null, limit = 300, count = 0, drawn = 0;
          for (;;) {
            const piece = await readCommentPiece(db, key, after, limit);
            if (stale()) return;
            add(piece.rows);
            count += piece.rows.length;
            after = piece.last;
            if (piece.done) break;
            limit = 2000;
            // Show what has arrived: after the first piece, then once a second.
            if (!historyLoading) {
              $("status").textContent = "Loading comments… " + count + " so far";
              if (includeComments && Date.now() - drawn >= 1000) {
                rebuildFirstRowMap();
                redrawKeepingScroll();
                drawn = Date.now();
                $("status").textContent = "Loading comments… " + count + " so far";
              }
            }
            await nextTick();
            if (stale()) return;
          }
          // The index leaves out comments without createdAt.
          if (!key && (await request(store().count())) > count) {
            const all = await request(store().getAll());
            if (stale()) return;
            add(all.filter((c) => c.createdAt == null || Number.isNaN(c.createdAt)));
          }
          if (!historyLoading) $("status").textContent = "Comments loaded (" + commentTotal() + ").";
        }
        // Number them only once everything is here.
        for (const list of [...commentsByVideo.values(), ...recycledByVideo.values()]) {
          list.forEach((c, i) => { if (!c.localIndex) c.localIndex = i + 1; });
        }
      } catch (err) {
        // Do not use the unfiltered comments cache when a date range is active.
        if (key) {
          console.error("Could not load comments for selected date range:", err);
          throw err;
        }
      }
      if (!key && !commentsByVideo.size) {
        try {
          const bag = await chrome.storage.local.get("commentsCache");
          if (runToken != null && runToken !== loadRun) return;
          for (const c of bag.commentsCache || []) {
            const list = commentsByVideo.get(c.videoId) || [];
            list.push(c);
            commentsByVideo.set(c.videoId, list);
          }
        } catch (_) {}
      }
    }

    // Comments are loaded only when something needs them: "Including comments"
    // is ticked, a row's "+" / select-all is used, or the recycle view opens.
    // commentsRangeLoaded says which date range the in-memory index belongs to.
    let commentsToken = 0, commentsDone = false, commentsPromise = null, commentsRangeLoaded = null;
    function commentsRangeId(range = currentRangeMs()) {
      return String(range.fromMs ?? "") + "|" + String(range.tillMs ?? "");
    }
    function commentsReady() { return commentsDone && commentsRangeLoaded === commentsRangeId(); }
    function resetCommentsState() {
      commentsToken++;
      commentsDone = false;
      commentsPromise = null;
      commentsRangeLoaded = null;
      commentsByVideo.clear();
      recycledByVideo.clear();
    }
    function startCommentsLoad(range, runToken) {
      const token = ++commentsToken;
      commentsDone = false;
      commentsRangeLoaded = commentsRangeId(range);
      commentsPromise = loadCommentsIndex(range, runToken, token).then(() => {
        if (token === commentsToken && (runToken == null || runToken === loadRun)) {
          commentsDone = true;
          rebuildFirstRowMap();   // "Comment ID once" needs the comments that just arrived
        }
      }, (err) => {
        if (token === commentsToken) { commentsPromise = null; commentsRangeLoaded = null; }
        throw err;
      });
      return commentsPromise;
    }
    function ensureCommentsLoaded() {
      if (commentsReady()) return Promise.resolve();
      if (commentsPromise && commentsRangeLoaded === commentsRangeId()) return commentsPromise;
      return startCommentsLoad(currentRangeMs(), null);
    }
    function commentTotal() {
      return [...commentsByVideo.values(), ...recycledByVideo.values()].reduce((sum, list) => sum + list.length, 0);
    }
    // For click handlers: make sure comments are in memory first.
    async function needComments() {
      if (commentsReady()) return true;
      $("status").textContent = "Loading comments…";
      try {
        await ensureCommentsLoaded();
        $("status").textContent = "Comments loaded (" + commentTotal() + ").";
        return true;
      } catch (err) {
        $("status").textContent = "Comments load failed: " + err;
        return false;
      }
    }

    // ---- Progressive history loading (per-day layout) ----
    // Days are read newest first in pieces. After each piece the list is
    // recomputed from the rows loaded so far, but the table is NOT reset: newer
    // rows are already on screen and new matches are older, so they only extend
    // the end of the list. Typing, scrolling and searching stay possible meanwhile.
    let keepViewOnce = false;
    let historyLoading = false;
    let historyLoadPromise = Promise.resolve();
    async function waitForHistory() {
      if (!historyLoading) return;
      $("status").textContent = "Waiting for history to finish loading…";
      while (historyLoading) await historyLoadPromise;
    }
    // Typing-aware pause between pieces: start the next piece only after the
    // user has been quiet (no key, scroll, wheel or click) for TYPING_QUIET_MS,
    // but never wait longer than TYPING_MAX_WAIT_MS, so loading still progresses.
    const TYPING_QUIET_MS = 750;
    const TYPING_MAX_WAIT_MS = 1500;
    let lastUserActivity = -Infinity;
    for (const type of ["keydown", "input", "wheel", "pointerdown", "touchmove", "scroll"]) {
      // Capture phase, so scrolls of inner elements (which do not bubble) count too.
      document.addEventListener(type, () => { lastUserActivity = performance.now(); }, { capture: true, passive: true });
    }
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)); 
    async function nextTick() {
       console.log("[vul:] nextTick() is called at", Date.now()/1000000);
      const started = performance.now();
      //await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 100));
      for (;;) {
        const now = performance.now();
        const quietFor = now - lastUserActivity;
        let busy = false;
        try { busy = !!(navigator.scheduling && navigator.scheduling.isInputPending && navigator.scheduling.isInputPending()); } catch (_) {}
        if (!busy && quietFor >= TYPING_QUIET_MS) return;
        if (now - started >= TYPING_MAX_WAIT_MS) return;
        await new Promise((resolve) => setTimeout(resolve, busy ? 60 : Math.min(50, TYPING_QUIET_MS - quietFor)));
        //await new Promise((resolve) => setTimeout(resolve, 10000));
      }
      //await rafSlice(5000);
      //await sleep(50000);
    }
    
   
 function rafSlice(maxMs = 8) {
  return new Promise((resolve) => {
    if (document.hidden) return resolve();
    requestAnimationFrame(() => {
      const start = performance.now();
      const pump = () => {
        if (performance.now() - start >= maxMs) return resolve();
        setTimeout(pump, 0);
      };
      setTimeout(pump, 0);
    });
  });
}

    
    
    
    
    
    
    
    
    
    
    // Rebuild the rows on screen (comments changed them) without losing the place.
    function redrawKeepingScroll() {
      const top = listWrap.scrollTop;
      const want = shown;
      seek($("q").value.trim().toLowerCase());
      while (shown < want && shown < matched.length) renderSlice(false);
      listWrap.scrollTop = top;
    }
    function renderAfterGrow() {
      if (noHitDisplayMode()) { renderSlice(true); return; }
      let guard = 0;
      while (shown < matched.length && guard++ < 5 &&
             (shown < PAGE || listWrap.scrollHeight <= listWrap.clientHeight + 40)) {
        renderSlice(false);
      }
      $("empty").hidden = matched.length > 0;
    }
    async function loadHistoryProgressive(run, range, rangeActive) {
    console.log("loadHistoryProgressive is called at", Date.now()/1000000);
      const commentsLoad = !includeComments
        ? (resetCommentsState(), Promise.resolve({ error: null, skipped: true }))
        : startCommentsLoad(range, run).then(() => ({ error: null }), (error) => ({ error }));
      let finish;
      historyLoadPromise = new Promise((resolve) => { finish = resolve; });
      historyLoading = true;
      const query = () => $("q").value.trim().toLowerCase();
      try {
        let state = null, budget = 300, first = true;
        for (;;) {
          const piece = await recordsReadPiece(range, state, budget);
          if (run !== loadRun) return;
          state = piece.state;
          if (piece.rows.length) {
            piece.rows.sort((a, b) => recordTimestampForDailyLimit(b) - recordTimestampForDailyLimit(a));
            rows = rows.concat(piece.rows);
            keepViewOnce = !first;
            try { seek(query()); } finally { keepViewOnce = false; }
            first = false;
          }
          if (piece.done) break;
          $("status").textContent = shown + " of " + matched.length + " shown · loading history… " + rows.length + " rows so far";
          //budget = Math.min(20000, Math.max(budget, rows.length));
          budget = Math.min(2000, Math.max(budget, rows.length));
          console.log("vul:  budget 2000 is called");
          await nextTick();
          if (run !== loadRun) return;
        }
        if (first) seek(query());                 // nothing found: show the empty state
        setSeek(100, rangeActive ? "Loaded " + rows.length + " records in date range" : "Loaded " + rows.length);
        $("status").textContent = rows.length
          ? (shown + " of " + matched.length + " shown · " + (rangeActive ? rows.length + " records in range" : "loaded " + rows.length))
          : (rangeActive ? "0 records in the selected date range." : "0 items. Popup has data? Reload extension, visit a page, then click Refresh.");
        historyLoading = false;
        const commentsResult = await commentsLoad;
        if (run !== loadRun) return;
        if (commentsResult.error) {
          console.error("Could not load comments index:", commentsResult.error);
          if (rangeActive) $("status").textContent += " · comments load failed: " + commentsResult.error;
        } else if (commentsResult.skipped) {
          if (rangeActive) $("status").textContent += " · comments not loaded (tick Including comments, or open a row with +)";
        } else if (rangeActive) {
          $("status").textContent += " · " + commentTotal() + " comments in range";
        }
        // Comment hits can appear anywhere in the list, so rebuild once from the top.
        if (includeComments && !commentsResult.skipped && !commentsResult.error) {
          redrawKeepingScroll();
        }
      } catch (err) {
        if (run !== loadRun) return;
        if (String((err && err.message) || err).includes("LAYOUT_NOT_PERDAY")) {
          historyLoading = false;
          finish();
          await loadLazy();                       // layout changed under us: start over
          return;
        }
        throw err;
      } finally {
        if (run === loadRun) historyLoading = false;
        finish();
      }
    }

    let loadRun = 0;
    async function loadLazy() {
    console.log("vul: loadLazy() is called");
      const run = ++loadRun;
      historyLoading = false;
      const range = currentRangeMs();
      const rangeActive = range.fromMs != null || range.tillMs != null;
      rows = [];
      matched = [];
      shown = 0;
      $("tbody").innerHTML = "";
      setSeek(0, rangeActive ? "Loading history in selected date range…" : "Loading recent history…");
      $("empty").hidden = true;
      if (!location.protocol.startsWith("chrome") && !location.protocol.startsWith("edge") && !location.protocol.startsWith("extension")) {
        $("status").textContent = "Wrong page: open explorer from the extension popup, not a file:// path.";
      }
      try {
        let layout = "perRecord";
        try { layout = await getRecordsLayout(); } catch (_) {}
        if (run !== loadRun) return;
        if (layout === "perDay") {
          await loadHistoryProgressive(run, range, rangeActive);
          return;
        }
        // With a date range, query only matching records and comments from the
        // outset. Do not first fetch PAGE newest records outside that range.
        if (rangeActive) {
          // Convert comment-load failures into a result so they cannot become
          // an unhandled rejection if the records query fails first.
          const commentsLoad = !includeComments
            ? (resetCommentsState(), Promise.resolve({ error: null, skipped: true }))
            : startCommentsLoad(range, run).then(
                () => ({ error: null }),
                (error) => ({ error })
              );
          
          
          
                  const recent = await getRecent(PAGE);
        if (run !== loadRun) return;
        rows = recent;
        seek($("q").value.trim().toLowerCase());
        setSeek(0, "Recent rows · loading full history…");
        $("status").textContent = recent.length
          ? (shown + " of " + matched.length + " recent rows shown · loading full history…")
          : "Checking history…";

          const all = await getAll();
          if (run !== loadRun) return;
          rows = all;
          setSeek(100, "Loaded " + rows.length + " records in date range");
          seek($("q").value.trim().toLowerCase());
          $("status").textContent = rows.length
            ? (shown + " of " + matched.length + " shown · " + rows.length + " records in range")
            : "0 records in the selected date range.";
          const commentsResult = await commentsLoad;
          if (run !== loadRun) return;
          if (commentsResult.error) {
            $("status").textContent += " · comments load failed: " + commentsResult.error;
          } else if (commentsResult.skipped) {
            $("status").textContent += " · comments not loaded (tick Including comments, or open a row with +)";
          } else {
            const commentCount = [...commentsByVideo.values(), ...recycledByVideo.values()]
              .reduce((sum, list) => sum + list.length, 0);
            $("status").textContent += " · " + commentCount + " comments in range";
          }
          // Comments become available after their index is ready; refresh matches
          // so searches that include comments see the newly loaded data.
          seek($("q").value.trim().toLowerCase());
          return;
        }

        // No range: preserve the original startup behavior (recent page first,
        // then complete history and complete comments index).
        //const recent = await getRecent(PAGE);
        const recent = await getRecent(2000);
        if (run !== loadRun) return;
        rows = recent;
        seek($("q").value.trim().toLowerCase());
        setSeek(0, "Recent rows · loading full history…");
        $("status").textContent = recent.length
          ? (shown + " of " + matched.length + " recent rows shown · loading full history…")
          : "Checking history…";

        //const fullLoad = getAll();
        const commentsLoad = !includeComments
          ? (resetCommentsState(), Promise.resolve())
          : startCommentsLoad({ fromMs: null, tillMs: null }, run).catch((err) => {
              console.error("Could not load comments index:", err);
            });
        const all = await fullLoad;
        if (run !== loadRun) return;
        rows = all;
        setSeek(100, "Loaded " + rows.length);
        seek($("q").value.trim().toLowerCase());
        $("status").textContent = rows.length
          ? (shown + " of " + matched.length + " shown · loaded " + rows.length)
          : "0 items. Popup has data? Reload extension, visit a page, then click Refresh.";
        void commentsLoad;
      } catch (err) {
        if (run !== loadRun) return;
        $("status").textContent = "Load error: " + err;
        $("empty").hidden = false;
        $("empty").textContent = String(err);
      }
    }

    // ---- Lazy history: first PAGE records now, older ones on the first search ----
    let allPromise = null;
    const curQ = () => $("q").value.trim().toLowerCase();

    async function refresh() {
      const range = currentRangeMs();
      allPromise = null;
      const run = ++loadRun;
      historyLoading = false;
      resetCommentsState();
      try {
        const recent = (range.fromMs != null || range.tillMs != null)
          ? await getRecentInRange(range, 2200)
          : await getRecent(2200);
        if (includeComments) await ensureCommentsLoaded();
        if (run !== loadRun) return;
        rows = recent;
        seek(curQ());
        if (curQ()) loadAll();
      } catch (err) {
        if (run === loadRun) $("status").textContent = "Load error: " + err;
      }
    }

    // Newest `limit` records inside From-Till, without reading the whole range.
    async function getRecentInRange(range, limit) {
      const newestFirst = (a, b) => recordTimestampForDailyLimit(b) - recordTimestampForDailyLimit(a);
      if (await getRecordsLayout() === "perDay") {
        const piece = await recordsReadPiece(range, null, limit);   // whole days
        return piece.rows.sort(newestFirst).slice(0, limit);
      }
      return recordsGetRecent(limit, range);
    }

    const CHUNK_SIZE = 5000;   // records per background read (per-record layout)
    const QUIET_MS = 800;     // required pause in user activity before each read

    async function waitQuiet() {
      let left;
      while ((left = QUIET_MS - (performance.now() - lastUserActivity)) > 0) await sleep(left);
    }

    // Append records not yet loaded, without resetting the table.
    function appendOlder(list, seen) {
      const extra = list
        .filter((r) => !seen.has(r.id))
        .sort((a, b) => recordTimestampForDailyLimit(b) - recordTimestampForDailyLimit(a));
      if (!extra.length) return;
      for (const r of extra) seen.add(r.id);
      rows = rows.concat(extra);
      // Keep the view only if the table was drawn for the current query.
      keepViewOnce = curQ() === lastFoldQuery;
      try { seek(curQ()); } finally { keepViewOnce = false; }
      rebuildNavigationHitRows();
    }

    // Read only records at or before the oldest one already loaded.
    function loadAll() {
      if (allPromise || !rows.length) return;
      const run = loadRun;
      allPromise = (async () => {
        const { fromMs } = currentRangeMs();
        const seen = new Set(rows.map((r) => r.id));
        let tillMs = recordTimestampForDailyLimit(rows[rows.length - 1]);
        let tillOpen = false;                       // first chunk includes the boundary
        if (!Number.isFinite(tillMs)) tillMs = null;
        if (includeComments) await ensureCommentsLoaded();
        for (;;) {
          if (run !== loadRun) return;
          $("status").textContent = shown + " of " + matched.length + " shown · loading older… " + rows.length + " loaded";
          await waitQuiet();
          if (run !== loadRun) return;
          console.log("vul: no activity for", QUIET_MS, "ms, loading next", CHUNK_SIZE);
          const chunk = await recordsGetChunk(fromMs, tillMs, tillOpen, CHUNK_SIZE);
          if (run !== loadRun) return;
          if (!chunk) {                             // per-day layout: one read, as before
            const older = await recordsGetAll({ fromMs, tillMs });
            if (run !== loadRun) return;
            appendOlder(older, seen);
            break;
          }
          appendOlder(chunk.list, seen);
          if (chunk.lastKey == null) break;
          tillMs = chunk.lastKey;
          tillOpen = true;
        }
        console.log("vul: history loaded,", rows.length, "records");
        $("status").textContent = shown + " of " + matched.length + " shown · loaded " + rows.length;
      })().catch((err) => {
        if (run !== loadRun) return;
        allPromise = null;                          // allow a retry
        $("status").textContent = "Load error: " + err;
      });
    }

    function visibleCommentKeys() {
      const keys = [];
      for (const tr of document.querySelectorAll("#tbody tr.cmt-row")) {
        tr.querySelectorAll(".cmt[data-key]").forEach((el) => keys.push(el.dataset.key));
      }
      return keys;
    }
    function findComment(key) {
      for (const bag of [commentsByVideo, recycledByVideo]) {
        for (const list of bag.values()) {
          const hit = list.find((c) => c.recordKey === key);
          if (hit) return hit;
        }
      }
      return null;
    }
    async function putComment(row) {
      const db = await openDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(COMMENT_STORE, "readwrite");
        tx.objectStore(COMMENT_STORE).put(row);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    }
    async function eraseComment(key) {
      const db = await openDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(COMMENT_STORE, "readwrite");
        tx.objectStore(COMMENT_STORE).delete(key);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    }
    function hideMenu() { $("menu").style.display = "none"; }
    function showMenu(x, y, items) {
      const menu = $("menu");
      menu.innerHTML = items.map((it, i) => `<button type="button" data-i="${i}">${esc(it.label)}</button>`).join("");
      menu.style.left = x + "px";
      menu.style.top = y + "px";
      menu.style.display = "block";
      menu.onclick = async (ev) => {
        const btn = ev.target.closest("button");
        if (!btn) return;
        hideMenu();
        await items[Number(btn.dataset.i)].run();
      };
    }
    function selectRange() {
      const keys = visibleCommentKeys();
      const picked = keys.filter((k) => selectedComments.has(k));
      if (picked.length < 2) return;
      const a = keys.indexOf(picked[0]);
      const b = keys.indexOf(picked[picked.length - 1]);
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) selectedComments.add(keys[i]);
      seek($("q").value.trim().toLowerCase());
    }
    async function recycleSelected() {
      for (const key of [...selectedComments]) {
        const c = findComment(key);
        if (!c || c.recycled) continue;
        c.recycled = true;
        await putComment(c);
      }
      selectedComments.clear();
      await refresh();
    }
    async function recoverSelected() {
      for (const key of [...selectedComments]) {
        const c = findComment(key);
        if (!c || !c.recycled) continue;
        c.recycled = false;
        await putComment(c);
      }
      selectedComments.clear();
      selectedRows.clear();
      await refresh();
    }
    async function purgeSelected() {
      if (!selectedComments.size) return;
      if (!confirm("Permanently delete " + selectedComments.size + " comment(s)?")) return;
      for (const key of [...selectedComments]) await eraseComment(key);
      selectedComments.clear();
      selectedRows.clear();
      await refresh();
    }

    $("tbody").addEventListener("click", async (e) => {
    //the original edit and control button, 
    if (0) { const editTitle = e.target.closest(".title-edit-btn");
      if (editTitle) {
        e.stopPropagation();
        editingTitleId = Number(editTitle.dataset.titleId);
        seek($("q").value.trim().toLowerCase());
        const input = document.querySelector(`.title-edit-input[data-title-id="${editingTitleId}"]`);
        if (input) { input.focus(); input.setSelectionRange(0, input.value.length); }
        return;
      }
      const cancelTitle = e.target.closest(".title-cancel");
      if (cancelTitle) {
        e.stopPropagation();
        editingTitleId = null;
       // seek($("q").value.trim().toLowerCase());
        return;
      }
      }
      const editTitle = e.target.closest(".title-edit-btn");
      if (editTitle) {
        e.stopPropagation();
        const prevEditingId = editingTitleId;
        editingTitleId = Number(editTitle.dataset.titleId);
        const sourceRows = filter === "diagnostic" ? diagnosticRows : rows;

        if (prevEditingId != null && prevEditingId !== editingTitleId) {
          const prevRecord = sourceRows.find((item) => Number(item.id) === prevEditingId);
          const prevRow = document.querySelector(`#tbody tr[data-id="${CSS.escape(String(prevEditingId))}"]`);
          if (prevRecord && prevRow) {
            const holder = document.createElement("tbody");
            holder.innerHTML = rowHtml(prevRecord);
            const restored = holder.querySelector(`tr[data-id="${CSS.escape(String(prevEditingId))}"]`);
            if (restored) prevRow.replaceWith(restored);
          }
        }

        const record = sourceRows.find((item) => Number(item.id) === editingTitleId);
        const mainRow = document.querySelector(`#tbody tr[data-id="${CSS.escape(String(editingTitleId))}"]`);
        if (record && mainRow) {
          const holder = document.createElement("tbody");
          holder.innerHTML = rowHtml(record);
          const editorRow = holder.querySelector(`tr[data-id="${CSS.escape(String(editingTitleId))}"]`);
          if (editorRow) mainRow.replaceWith(editorRow);
        }

        const input = document.querySelector(`.title-edit-input[data-title-id="${editingTitleId}"]`);
        if (input) { input.focus(); input.setSelectionRange(0, input.value.length); }
        return;
      }

      const cancelTitle = e.target.closest(".title-cancel");
      if (cancelTitle) {
        e.stopPropagation();
        const id = Number(cancelTitle.dataset.titleId ?? editingTitleId);
        editingTitleId = null;
        const sourceRows = filter === "diagnostic" ? diagnosticRows : rows;
        const record = sourceRows.find((item) => Number(item.id) === id);
        const mainRow = document.querySelector(`#tbody tr[data-id="${CSS.escape(String(id))}"]`);
        if (record && mainRow) {
          const holder = document.createElement("tbody");
          holder.innerHTML = rowHtml(record);
          const restored = holder.querySelector(`tr[data-id="${CSS.escape(String(id))}"]`);
          if (restored) mainRow.replaceWith(restored);
        }
        return;
      }
      //the original save button
      if (0)  {
      
            const saveTitle = e.target.closest(".title-save");
      if (saveTitle) {
        e.stopPropagation();
        const id = Number(saveTitle.dataset.titleId);
        const input = document.querySelector(`.title-edit-input[data-title-id="${id}"]`);
        if (!input) return;
        saveTitle.disabled = true;
        try {
          await saveCustomTitle(id, input.value);
          editingTitleId = null;
          seek($("q").value.trim().toLowerCase());
          $("status").textContent = "Title saved";
        } catch (err) {
          saveTitle.disabled = false;
          $("status").textContent = "Title save failed: " + err;
        }
        return;
      }
      
      
      
      
      
      
      }
      
      
      
const saveTitle = e.target.closest(".title-save");
if (saveTitle) {
  e.stopPropagation();
  const id = Number(saveTitle.dataset.titleId);
  const input = document.querySelector(`.title-edit-input[data-title-id="${id}"]`);
  if (!input) return;
  saveTitle.disabled = true;
  try {
    await saveCustomTitle(id, input.value);
    editingTitleId = null;

    const sourceRows = filter === "diagnostic" ? diagnosticRows : rows;
    const record = sourceRows.find((item) => Number(item.id) === id);
    const mainRow = document.querySelector(`#tbody tr[data-id="${CSS.escape(String(id))}"]`);

    if (record && mainRow) {
      const holder = document.createElement("tbody");
      holder.innerHTML = rowHtml(record);
      const updatedMain = holder.querySelector(`tr[data-id="${CSS.escape(String(id))}"]`);
      if (updatedMain) mainRow.replaceWith(updatedMain);
    }

    if (Number(selectedId) === id) {
      paintPreview();
    }

    $("status").textContent = "Title saved";
  } catch (err) {
    saveTitle.disabled = false;
    $("status").textContent = "Title save failed: " + err;
  }
  return;
}
      
      
      
      if (e.target.closest(".title-edit-input")) {
        e.stopPropagation();
        return;
      }
      const selAll = e.target.closest(".selall");
      if (selAll) {
        if (!(await needComments())) return;
        const keys = activeComments(selAll.dataset.vid).map((c) => c.recordKey);
        const allOn = keys.length && keys.every((k) => selectedComments.has(k));
        keys.forEach((k) => allOn ? selectedComments.delete(k) : selectedComments.add(k));
        // Only the highlight changes: update the visible comments in place
        // instead of re-filtering and re-rendering the whole table.
        document
          .querySelectorAll(`#tbody tr.cmt-row[data-vid="${CSS.escape(selAll.dataset.vid)}"] .cmt[data-key]`)
          .forEach((el) => el.classList.toggle("sel", selectedComments.has(el.dataset.key)));
        return;
      }
      const cmt = e.target.closest(".cmt[data-key]");
      if (cmt && e.ctrlKey) {
        const key = cmt.dataset.key;
        if (selectedComments.has(key)) selectedComments.delete(key);
        else selectedComments.add(key);
        cmt.classList.toggle("sel", selectedComments.has(key));
        return;
      }
      const fold = e.target.closest(".fold");
      if (fold) {
        const vid = fold.dataset.vid;
        if (!(await needComments())) return;
        // Inspect the current DOM before rerendering: if the detail row exists,
        // the user is closing it; otherwise they are explicitly opening it.
        const query = $("q").value.trim().toLowerCase();
        const clickedMainRow = fold.closest("tr[data-id]");
        const adjacentDetail = clickedMainRow && clickedMainRow.nextElementSibling;
        const currentlyShown = query
          ? !!document.querySelector(`#tbody tr.cmt-row[data-vid="${CSS.escape(vid)}"]`)
          : !!(adjacentDetail && adjacentDetail.matches("tr.cmt-row") && adjacentDetail.dataset.vid === vid);
        if (currentlyShown) {
          foldedVideos.add(vid);
          openVideos.delete(vid);
        } else {
          foldedVideos.delete(vid);
          openVideos.add(vid);
        }
        // Fold state never changes which rows match the query, so patch the
        // DOM in place in normal AND search mode (no seek / full re-render).
        refreshFoldedRows(vid);
        return;
      }
      const openTab = e.target.closest(".open-tab-btn");
    if (openTab) {
      e.stopPropagation();
      const url = openTab.dataset.url || "";
      if (/^https?:\/\//i.test(url)) {
        window.open(url, "_blank", "noopener,noreferrer");
      }
      return;
    }
          
      const tr = e.target.closest("tr[data-id]");
      if (!tr) return;
      selectedId = Number(tr.dataset.id);
      const selectedHitIndex = currentHitRows.findIndex(r => Number(r.id) === selectedId);
      if (selectedHitIndex >= 0) updateHitSlider(selectedHitIndex);
      if (filter === "recycle" && e.ctrlKey) {
        if (selectedRows.has(selectedId)) selectedRows.delete(selectedId);
        else selectedRows.add(selectedId);
      }
      document.querySelectorAll("#tbody tr").forEach((x) => x.classList.toggle("sel", Number(x.dataset.id) === selectedId));
      document.querySelectorAll("#tbody tr[data-id]").forEach((x) => x.classList.toggle("row-sel", selectedRows.has(Number(x.dataset.id))));
      paintPreview();
    });
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    $("tbody").addEventListener("keydown", (e) => {
      const input = e.target.closest(".title-edit-input");
      if (!input) return;
      if (e.key === "Escape") {
        e.preventDefault();
        editingTitleId = null;
        seek($("q").value.trim().toLowerCase());
      } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        const save = document.querySelector(`.title-save[data-title-id="${input.dataset.titleId}"]`);
        if (save) save.click();
      }
    });
    $("tbody").addEventListener("contextmenu", (e) => {
      const cmt = e.target.closest(".cmt[data-key]");
      const tr = e.target.closest("tr[data-id]");
      if (!cmt && !(filter === "recycle" && tr)) return;
      e.preventDefault();
      if (cmt && !selectedComments.has(cmt.dataset.key)) selectedComments.add(cmt.dataset.key);
      if (filter === "recycle") {
        showMenu(e.clientX, e.clientY, [
          { label: "Select range", run: async () => selectRange() },
          { label: "Recover", run: recoverSelected },
          { label: "Delete permanently", run: purgeSelected }
        ]);
      } else {
        showMenu(e.clientX, e.clientY, [
          { label: "Select range", run: async () => selectRange() },
          { label: "Delete selected (recycle)", run: recycleSelected }
        ]);
      }
    });
    document.addEventListener("click", (e) => { if (!e.target.closest("#menu")) hideMenu(); });

    document.querySelector(".listwrap").addEventListener("scroll", (e) => {
      const el = e.target;
      if (el.scrollTop + el.clientHeight >= el.scrollHeight - 40) {
        if (shown < matched.length) renderSlice(false);
      }
    });

    const RECENT_SEARCHES_KEY = "recentSearchPatterns";
    const MAX_RECENT_SEARCHES = 40;
    const recentSearchesSelect = $("recentSearches");
    let recentSearchPatterns = [];

    function renderRecentSearches() {
      recentSearchesSelect.replaceChildren();
      const placeholder = document.createElement("option");
      placeholder.value = "";
      placeholder.textContent = `Recent searches (${recentSearchPatterns.length}/${MAX_RECENT_SEARCHES})`;
      recentSearchesSelect.appendChild(placeholder);
      for (const pattern of recentSearchPatterns) {
        const option = document.createElement("option");
        option.value = pattern;
        option.textContent = pattern;
        option.title = pattern;
        recentSearchesSelect.appendChild(option);
      }
    }

    async function loadRecentSearches() {
      try {
        const bag = await chrome.storage.local.get({ [RECENT_SEARCHES_KEY]: [] });
        const saved = bag[RECENT_SEARCHES_KEY];
        recentSearchPatterns = Array.isArray(saved)
          ? saved.filter((x) => typeof x === "string" && x.trim()).slice(0, MAX_RECENT_SEARCHES)
          : [];
      } catch (err) {
        console.warn("Could not load recent search patterns:", err);
        recentSearchPatterns = [];
      }
      renderRecentSearches();
    }

    async function rememberSearchPattern(value) {
      const pattern = String(value || "").trim();
      if (!pattern) return;
      // Treat case variants as the same pattern; keep the most recently used spelling.
      recentSearchPatterns = [pattern, ...recentSearchPatterns.filter(
        (old) => old.toLowerCase() !== pattern.toLowerCase()
      )].slice(0, MAX_RECENT_SEARCHES);
      renderRecentSearches();
      try {
        await chrome.storage.local.set({ [RECENT_SEARCHES_KEY]: recentSearchPatterns });
      } catch (err) {
        console.warn("Could not save recent search patterns:", err);
      }
    }

    let currentHitRows = [];
    let navigationHitRows = [];
    let navigationKeywordChecks = new Map();
    function parseRangeDateTime(value, endOfMinute = false) {
      const raw = String(value || "").trim();
      if (!raw) return NaN;
      const normalized = raw.replace("T", " ");
      const m = normalized.match(/^(\d{4})-(\d{2})-(\d{2})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?$/);
      if (!m) return Date.parse(raw);
      const [, y, mo, d, hh = "00", mm = "00", ss = endOfMinute ? "59" : "00"] = m;
      return new Date(Number(y), Number(mo)-1, Number(d), Number(hh), Number(mm), Number(ss), endOfMinute ? 999 : 0).getTime();
    }
    function formatPickerValue(value) {
      if (!value) return "";
      return value.replace("T", " ");
    }
    function saveRange() {
      try {
        chrome.storage.local.set({
          fromDateText: $("fromDateText").value,
          tillDateText: $("tillDateText").value
        });
      } catch (_) {}
    }
    function applyDateRange() {
      saveRange();
      // Re-run the IndexedDB reads so both stores are queried only inside
      // the newly selected range, rather than filtering an already-loaded set.
      refresh();
    }
    async function loadSavedRange() {
      try {
        const bag = await chrome.storage.local.get({ fromDateText: "", tillDateText: "" });
        if ($("fromDateText")) $("fromDateText").value = bag.fromDateText || "";
        if ($("tillDateText")) $("tillDateText").value = bag.tillDateText || "";
      } catch (_) {}
    }
    for (const [side, pickerId, textId, buttonId, clearId] of [
      ["from", "fromDatePicker", "fromDateText", "fromDatePickerBtn", "clearFromDate"],
      ["till", "tillDatePicker", "tillDateText", "tillDatePickerBtn", "clearTillDate"]
    ]) {
      const picker = $(pickerId), text = $(textId);
      $(buttonId).addEventListener("click", () => {
        try { if (picker.showPicker) picker.showPicker(); else picker.click(); } catch (_) { picker.click(); }
      });
      picker.addEventListener("change", () => { text.value = formatPickerValue(picker.value); applyDateRange(); });
      text.addEventListener("change", applyDateRange);
      text.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); applyDateRange(); } });
      $(clearId).addEventListener("click", () => { text.value = ""; picker.value = ""; applyDateRange(); });
    }
    // ---- Prev / Next range: shift From and Till by the interval between them ----
    // An empty box counts as now.
    function shiftRange(direction) {
      const now = Date.now();
      const read = (id) => {
        const raw = $(id).value.trim();
        return raw ? parseRangeDateTime(raw) : now;
      };
      let from = read("fromDateText");
      let till = read("tillDateText");
      if (!Number.isFinite(from) || !Number.isFinite(till)) {
        $("status").textContent = "Enter times like 2026-11-15 12:00.";
        return;
      }
      if (from > till) [from, till] = [till, from];
      // The boxes hold whole minutes.
      from = Math.floor(from / 60000) * 60000;
      till = Math.floor(till / 60000) * 60000;
      const span = till - from;
      if (!span) {
        $("status").textContent = "From and Till are the same, so there is no interval to shift by.";
        return;
      }
      const format = (ms) => {
        const d = new Date(ms);
        const p = (n) => String(n).padStart(2, "0");
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
      };
      $("fromDateText").value = format(from + direction * span);
      $("tillDateText").value = format(till + direction * span);
      applyDateRange();
    }
    $("prevRangeBtn").addEventListener("click", () => shiftRange(-1));
    $("nextRangeBtn").addEventListener("click", () => shiftRange(1));
    $("showNonHitItems").addEventListener("change", () => seek($("q").value.trim().toLowerCase()));
    $("clearTp").addEventListener("click", () => seek($("q").value.trim().toLowerCase()));

    // ---- Time point: binary-search the nearest record and jump to it ----
    function rowTimeMs(r) {
      const c = Number(r.createdAt);
      if (Number.isFinite(c) && c > 0) return c;
      const t = parseRangeDateTime(`${r.date || ""} ${r.time || "00:00"}`);
      return Number.isFinite(t) ? t : 0;
    }
    // `list` is newest first. Find the first index whose time is <= target,
    // then pick the closer of that row and the one just before it.
    function nearestIndexByTime(list, target) {
      let lo = 0, hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (rowTimeMs(list[mid]) > target) lo = mid + 1; else hi = mid;
      }
      if (lo === 0) return 0;
      if (lo === list.length) return list.length - 1;
      const newer = rowTimeMs(list[lo - 1]) - target;
      const older = target - rowTimeMs(list[lo]);
      return older <= newer ? lo : lo - 1;
    }
    function humanGap(ms) {
      const s = Math.round(Math.abs(ms) / 1000);
      if (s < 90) return s + " s";
      if (s < 5400) return Math.round(s / 60) + " min";
      if (s < 129600) return (s / 3600).toFixed(1) + " h";
      return (s / 86400).toFixed(1) + " days";
    }
    // all = false: search only the rows shown now.
    // all = true : ignore the search (turn on "Also display non-hit items"),
    //              then also open the comments of the record found.
    async function goToTimePoint(all) {
      await waitForHistory();
      const raw = $("timePointInput").value.trim();
      const target = parseRangeDateTime(raw);
      if (!Number.isFinite(target)) {
        $("status").textContent = "Enter a time like 2026-11-15 12:00.";
        return;
      }
      const q = $("q").value.trim().toLowerCase();
      if (all && q && !$("showNonHitItems").checked) {
        $("showNonHitItems").checked = true;
        seek(q);
      }
      if (!matched.length) {
        $("status").textContent = "No records to search.";
        return;
      }
      const index = nearestIndexByTime(matched, target);
      const rec = matched[index];
      const vid = videoIdFromStoredUrl(rec.url);
      const openComments = all && !noHitDisplayMode() && !!vid;
      if (openComments) { foldedVideos.delete(vid); openVideos.add(vid); }
      navigateHitTo(index, matched);
      if (openComments) refreshFoldedRows(vid);
      document.querySelectorAll("#tbody tr.sel").forEach((x) => {
        if (Number(x.dataset.id) !== Number(selectedId)) x.classList.remove("sel");
      });
      $("status").textContent =
        `Nearest to ${raw}: ${rec.date} ${rec.time} (${humanGap(rowTimeMs(rec) - target)} off) · #${index + 1} of ${matched.length}`;
    }
    $("goTimePointBtn").addEventListener("click", () => goToTimePoint(false));
    $("goTimePointAllBtn").addEventListener("click", () => goToTimePoint(true));
    (function initTimePointInput() {
      const input = $("timePointInput");
      const save = () => {
        try { chrome.storage.local.set({ explorerTimePointValue: String(input.value || "") }); } catch (_) {}
      };
      input.addEventListener("input", save);
      input.addEventListener("change", save);
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); goToTimePoint(false); }
      });
      input.addEventListener("wheel", (e) => {
        e.preventDefault();
        let base = parseRangeDateTime(input.value);
        if (!Number.isFinite(base)) base = Date.now();
        const d = new Date(base + (e.deltaY > 0 ? -3600000 : 3600000));
        input.value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
        save();
      }, { passive: false });
    })();
    $("searchOperator").addEventListener("change", () => {
      searchOperator = $("searchOperator").value === "OR" ? "OR" : "AND";
      seek($("q").value.trim().toLowerCase());
    });
    function navigateHitTo(hitIndex, hitRows = currentHitRows) {
      if (!hitRows.length) return;
      const safeIndex = Math.max(0, Math.min(hitRows.length - 1, hitIndex));
      const target = hitRows[safeIndex];
      selectedId = target.id;
      const targetIndex = matchedIndexById.get(Number(target.id));
      if (targetIndex == null) return;

      const tb = $("tbody");
      let row = tb.querySelector(`tr[data-id="${CSS.escape(String(target.id))}"]`);
      // A slider jump should not append every intervening page. Replace the
      // current rendered window with one page centered around the requested hit.
      if (!row) {
        const start = Math.max(0, Math.min(targetIndex - Math.floor(PAGE / 2), Math.max(0, matched.length - PAGE)));
        const end = Math.min(matched.length, start + PAGE);
        const lazyAllRows = noHitDisplayMode() && $("lazyNoHitItems").checked && !!lazyNoHitObserver;
        const q = $("q").value.trim().toLowerCase();
        if (lazyAllRows) {
          // All placeholders should normally already exist in this mode. This
          // is a defensive full-list rebuild if the target row was removed.
          tb.innerHTML = matched.map(r => matchRow(r, q) ? rowHtml(r) : makeLazyPlaceholder(r)).join("");
          shown = matched.length;
          observeLazyPlaceholders(tb);
        } else {
          tb.innerHTML = matched.slice(start, end).map(rowHtml).join("");
          shown = end;
        }
        listWrap.scrollTop = 0;
        $("status").textContent = `${start + 1}-${end} of ${matched.length} shown`;
        row = tb.querySelector(`tr[data-id="${CSS.escape(String(target.id))}"]`);
      }
      if (hitRows === currentHitRows) updateHitSlider(safeIndex);
      if (row) {
        // A hit is always fully rendered, even if it was represented by a placeholder.
        if (row.classList.contains("lazy-placeholder")) {
          if (lazyNoHitObserver) lazyNoHitObserver.unobserve(row);
          const holder = document.createElement("tbody");
          holder.innerHTML = rowHtml(target);
          const fullRow = holder.firstElementChild;
          if (fullRow) row.replaceWith(fullRow);
          row = fullRow;
        }
        row.scrollIntoView({ block: "center" });
        row.classList.add("sel");
      }
      paintPreview();
    }
    function navigateHit(direction) {
      if (!navigationHitRows.length) return;

      // Prev/Next use the checked keyword set in the second toolbar row.
      // Search results remain the master collection; this is a lightweight
      // derived list, independent of whether rows are currently rendered.
      const selectedPosition = selectedId == null ? undefined : matchedIndexById.get(Number(selectedId));
      let nextIndex = -1;
      if (selectedPosition == null) {
        nextIndex = direction > 0 ? 0 : navigationHitRows.length - 1;
      } else if (direction > 0) {
        nextIndex = navigationHitRows.findIndex(r => matchedIndexById.get(Number(r.id)) > selectedPosition);
        if (nextIndex < 0) nextIndex = 0;
      } else {
        for (let i = navigationHitRows.length - 1; i >= 0; i--) {
          if (matchedIndexById.get(Number(navigationHitRows[i].id)) < selectedPosition) {
            nextIndex = i;
            break;
          }
        }
        if (nextIndex < 0) nextIndex = navigationHitRows.length - 1;
      }
      navigateHitTo(nextIndex, navigationHitRows);
    }
    $("prevHitBtn").addEventListener("click", () => navigateHit(-1));
    $("nextHitBtn").addEventListener("click", () => navigateHit(1));
    $("hitSlider").addEventListener("change", () => {
      const index = Number($("hitSlider").value) - 1;
      if (Number.isFinite(index)) navigateHitTo(index);
    });
    $("lazyNoHitItems").addEventListener("change", async () => {
      try { await chrome.storage.local.set({ [LAZY_NO_HIT_KEY]: $("lazyNoHitItems").checked }); } catch (_) {}
      seek($("q").value.trim().toLowerCase());
    });

    let searchTimer = null;
    $("q").addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(async () => {
        if (includeComments) await ensureCommentsLoaded();
        seek(curQ());
        loadAll();
      }, 800);
    });
    // Save a completed pattern on Enter or when the search box loses focus,
    // rather than saving every intermediate keystroke as a separate pattern.
    $("q").addEventListener("keydown", (e) => {
      if (e.key === "Enter") rememberSearchPattern($("q").value);
    });
    $("q").addEventListener("change", () => rememberSearchPattern($("q").value));
    recentSearchesSelect.addEventListener("change", () => {
      const pattern = recentSearchesSelect.value;
      if (!pattern) return;
      $("q").value = pattern;
      seek(pattern.trim().toLowerCase());
      loadAll();
      rememberSearchPattern(pattern);
      recentSearchesSelect.value = "";
      recentSearchesSelect.options[0].textContent = `Recent searches (${recentSearchPatterns.length}/${MAX_RECENT_SEARCHES})`;
    });
    loadRecentSearches();
    void loadDiagnosticSetting();
    void loadDiagnosticRows();
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes.vulDiagnosticItems) void loadDiagnosticRows();
    });

    async function loadDiagnosticRows() {
      try {
        const bag = await chrome.storage.local.get({ vulDiagnosticItems: [], vulDiagnosticLoggingEnabled: true });
        diagnosticLoggingEnabled = bag.vulDiagnosticLoggingEnabled !== false;
        diagnosticRows = (Array.isArray(bag.vulDiagnosticItems) ? bag.vulDiagnosticItems : []).map((d, i) => ({
          id: -(i + 1), date: new Date(d.createdAt || Date.now()).toLocaleDateString(),
          time: new Date(d.createdAt || Date.now()).toLocaleTimeString(),
          title: "[Diagnostic] " + (d.reason || "Unresolved item"),
          url: d.sourceUrl || "", comments: d.text || "", diagnostic: d
        }));
        const count = $("diagnosticCount");
        if (count) count.textContent = String(diagnosticRows.length);
        if (filter === "diagnostic") seek($("q").value.trim().toLowerCase());
      } catch (_) {}
    }
    async function loadDiagnosticSetting() {
      try {
        const bag = await chrome.storage.local.get({ vulDiagnosticLoggingEnabled: true });
        diagnosticLoggingEnabled = bag.vulDiagnosticLoggingEnabled !== false;
        $("diagnosticLoggingEnabled").checked = diagnosticLoggingEnabled;
      } catch (_) {}
    }
    $("diagnosticLoggingEnabled").addEventListener("change", async () => {
      diagnosticLoggingEnabled = $("diagnosticLoggingEnabled").checked;
      await chrome.storage.local.set({ vulDiagnosticLoggingEnabled: diagnosticLoggingEnabled });
    });
    $("diagnosticConfigClose").addEventListener("click", () => $("diagnosticConfigDlg").classList.remove("on"));
    $("commentHashConfigCancel").addEventListener("click", () => $("commentHashConfigDlg").classList.remove("on"));
    $("commentHashConfigSave").addEventListener("click", async () => {
      const policy = $("commentHashPolicy").value.trim() || DEFAULT_COMMENT_HASH_POLICY;
      await chrome.storage.local.set({ vulCommentHashPolicy: policy });
      $("commentHashConfigDlg").classList.remove("on");
      $("status").textContent = "Extraction rules saved. Open YouTube tabs will pick them up automatically.";
    });
    document.querySelector(".side").addEventListener("contextmenu", async (e) => {
      const el = e.target.closest("[data-filter]");
      if (!el || !["all", "diagnostic"].includes(el.dataset.filter)) return;
      e.preventDefault();
      if (el.dataset.filter === "all") {
        showMenu(e.clientX, e.clientY, [{ label: "Config…", run: async () => {
          const bag = await chrome.storage.local.get({ vulCommentHashPolicy: DEFAULT_COMMENT_HASH_POLICY });
          $("commentHashPolicy").value = bag.vulCommentHashPolicy;
          $("commentHashConfigDlg").classList.add("on");
        }}]);
      } else {
        await loadDiagnosticSetting();
        showMenu(e.clientX, e.clientY, [{ label: (diagnosticLoggingEnabled ? "☑" : "☐") + " Log diagnostic items", run: async () => {
          diagnosticLoggingEnabled = !diagnosticLoggingEnabled;
          await chrome.storage.local.set({ vulDiagnosticLoggingEnabled: diagnosticLoggingEnabled });
          await loadDiagnosticSetting();
        }}]);
      }
    });

    document.querySelector(".side").addEventListener("click", (e) => {
      const el = e.target.closest("[data-filter]");
      if (!el) return;
      document.querySelectorAll(".side [data-filter]").forEach((x) => x.classList.remove("on"));
      el.classList.add("on");
      filter = el.dataset.filter;
      if (filter === "diagnostic") void loadDiagnosticRows();
      if (filter === "recycle" && !commentsReady()) {
        void needComments().then((ok) => { if (ok) seek($("q").value.trim().toLowerCase()); });
        return;
      }
      seek($("q").value.trim().toLowerCase());
    });

    // Search-range controls live in the top banner and immediately re-run search.
    const inDateTimeBox = $("searchInDateTime");
    const inUrlBox = $("searchInUrl");
    const inTitleBox = $("searchInTitle");
    function applySearchRange() {
      searchInDateTime = inDateTimeBox.checked;
      searchInUrl = inUrlBox.checked;
      searchInTitle = inTitleBox.checked;
      seek($("q").value.trim().toLowerCase());
    }
    inDateTimeBox.checked = false;
    inUrlBox.checked = true;
    inTitleBox.checked = true;
    for (const box of [inDateTimeBox, inUrlBox, inTitleBox]) {
      box.addEventListener("change", applySearchRange);
    }

    const includeBox = $("includeComments");
    const includeLabel = $("includeCommentsLabel");
    function paintInclude(on) {
      includeComments = !!on;
      includeBox.checked = includeComments;
      includeLabel.textContent = includeComments ? "on" : "off";
    }
    // Turning the box on loads the comments first (if not loaded yet), then re-searches.
    function applyIncludeComments() {
      const rerun = () => seek($("q").value.trim().toLowerCase());
      if (includeComments && !commentsReady()) {
        $("status").textContent = "Loading comments…";
        ensureCommentsLoaded().then(
          () => { redrawKeepingScroll(); $("status").textContent = "Comments loaded (" + commentTotal() + ")."; },
          (err) => { $("status").textContent = "Comments load failed: " + err; }
        );
        return;
      }
      rerun();
    }
    chrome.storage.local.get({ includeComments: false }).then((bag) => {
      paintInclude(bag.includeComments);
      applyIncludeComments();
    });
    includeBox.addEventListener("change", () => {
      paintInclude(includeBox.checked);
      chrome.storage.local.set({ includeComments: includeComments });
      applyIncludeComments();
    });

    const expandUrlHitBox = $("expandCommentsOnUrlHit");
    const expandUrlHitLabel = $("expandCommentsOnUrlHitLabel");
    function paintExpandUrlHit(on) {
      expandCommentsOnUrlHit = !!on;
      expandUrlHitBox.checked = expandCommentsOnUrlHit;
      expandUrlHitLabel.textContent = expandCommentsOnUrlHit ? "on" : "off";
    }
    chrome.storage.local.get({ expandCommentsOnUrlHit: false }).then((bag) => {
      paintExpandUrlHit(bag.expandCommentsOnUrlHit);
      seek($("q").value.trim().toLowerCase());
    });
    expandUrlHitBox.addEventListener("change", () => {
      paintExpandUrlHit(expandUrlHitBox.checked);
      chrome.storage.local.set({ expandCommentsOnUrlHit });
      seek($("q").value.trim().toLowerCase());
    });

    const dedupeBox = $("dedupeCommentId");
    const dedupeLabel = $("dedupeCommentIdLabel");
    function paintDedupe(on) {
      dedupeCommentId = !!on;
      dedupeBox.checked = dedupeCommentId;
      dedupeLabel.textContent = dedupeCommentId ? "on" : "off";
    }
    chrome.storage.local.get({ dedupeCommentId: false }).then((bag) => {
      paintDedupe(bag.dedupeCommentId);
      seek($("q").value.trim().toLowerCase());
    });
    dedupeBox.addEventListener("change", () => {
      paintDedupe(dedupeBox.checked);
      chrome.storage.local.set({ dedupeCommentId: dedupeCommentId });
      seek($("q").value.trim().toLowerCase());
    });

    const dedupeTitleDailyBox = $("dedupeTitleDaily");
    const dedupeTitleDailyLabel = $("dedupeTitleDailyLabel");
    function paintDedupeTitleDaily(on) {
      dedupeTitleDaily = !!on;
      dedupeTitleDailyBox.checked = dedupeTitleDaily;
      dedupeTitleDailyLabel.textContent = dedupeTitleDaily ? "on" : "off";
    }
    chrome.storage.local.get({ dedupeTitleDaily: false }).then((bag) => {
      paintDedupeTitleDaily(bag.dedupeTitleDaily);
      seek($("q").value.trim().toLowerCase());
    });
    dedupeTitleDailyBox.addEventListener("change", () => {
      paintDedupeTitleDaily(dedupeTitleDailyBox.checked);
      chrome.storage.local.set({ dedupeTitleDaily: dedupeTitleDaily });
      seek($("q").value.trim().toLowerCase());
    });

    // Tab 2: stable:fly display and retention settings.
    function readNewestPerUrlDayLimit() {
      return String($("exportNewestPerUrlDay")?.value ?? "3:2").trim() || "3:2";
    }
    const newestPerUrlDayInput = $("exportNewestPerUrlDay");
    const dailyUrlRetentionInput = $("dailyUrlRetentionLimit");
    // Load/migrate Tab 2 settings before the first refresh. The old numeric
    // defaults (display=0 / retention=0:0) must not overwrite the new
    // stable:fly defaults or make the middle pane appear empty.
    const tab2SettingsReady = (async () => {
      const bag = await chrome.storage.local.get(["newestPerUrlDayLimit", "dailyUrlRetentionLimit"]);

      let displayValue;
      if (bag.newestPerUrlDayLimit === undefined || bag.newestPerUrlDayLimit === "999999:999999" || bag.newestPerUrlDayLimit === 0) {
        displayValue = "3:2";
      } else if (typeof bag.newestPerUrlDayLimit === "number") {
        displayValue = `0:${Math.max(0, Math.floor(bag.newestPerUrlDayLimit))}`;
      } else {
        displayValue = String(bag.newestPerUrlDayLimit || "3:2");
      }

      let retentionValue;
      let migrateRetention = false;
      if (bag.dailyUrlRetentionLimit === undefined || bag.dailyUrlRetentionLimit === "0:0" || bag.dailyUrlRetentionLimit === 0) {
        retentionValue = "2:1";
        migrateRetention = true;
      } else if (typeof bag.dailyUrlRetentionLimit === "number") {
        retentionValue = `0:${Math.max(0, Math.floor(bag.dailyUrlRetentionLimit))}`;
      } else {
        retentionValue = String(bag.dailyUrlRetentionLimit || "2:1");
      }

      newestPerUrlDayInput.value = displayValue;
      dailyUrlRetentionInput.value = retentionValue;
      await chrome.storage.local.set({ newestPerUrlDayLimit: displayValue, dailyUrlRetentionLimit: retentionValue });
      // If the old unlimited default is being replaced, enforce the new actual
      // retention policy against existing history rows as well.
      if (migrateRetention) await applyDailyUrlRetentionLimits(retentionValue);
    })();
    newestPerUrlDayInput.addEventListener("input", () => {
      const value = readNewestPerUrlDayLimit();
      chrome.storage.local.set({ newestPerUrlDayLimit: value });
      seek($("q").value.trim().toLowerCase());
    });
    dailyUrlRetentionInput.addEventListener("change", async () => {
      const value = String(dailyUrlRetentionInput.value ?? "").trim() || "0:0";
      const parsed = parseStableFlySetting(value);
      const normalized = `${parsed.stable}:${parsed.fly}`;
      dailyUrlRetentionInput.value = normalized;
      await chrome.storage.local.set({ dailyUrlRetentionLimit: normalized });
      await applyDailyUrlRetentionLimits(normalized);
      await refresh();
    });

    $("reloadBtn").onclick = () => refresh();
    $("newBtn").onclick = () => { setNow(); $("url").value=""; $("comments").value=""; $("dlg").classList.add("on"); };
    $("cancelBtn").onclick = () => $("dlg").classList.remove("on");
    $("saveBtn").onclick = async () => {
      if (!$("date").value || !$("time").value || !$("url").value.trim()) return;
      const added = await addRecord({
        date: $("date").value,
        time: $("time").value,
        url: $("url").value.trim(),
        title: "",
        comments: $("comments").value,
        createdAt: Date.now()
      });
      if (!added) {
        $("status").textContent = "Skipped: duplicate or excluded by the daily retention limit";
        $("dlg").classList.remove("on");
        return;
      }
      $("dlg").classList.remove("on");
      await refresh();
    };

    $("delBtn").onclick = async () => {
      if (!selectedId) return;
      await deleteRecord(selectedId);
      selectedId = null;
      await refresh();
    };

    async function refreshLayoutStatus() {
      try {
        const info = await recordsLayoutInfo();
        $("layoutStatus").textContent = info.layout === "perDay"
          ? "Key layout: per-day (" + info.rows + " records in " + info.days + " days). Old store: " + info.oldRows + " rows."
          : "Key layout: old per-record (" + info.rows + " records).";
        $("convertKeysBtn").disabled = info.layout === "perDay";
        $("deleteOldStoreBtn").disabled = info.layout !== "perDay" || info.oldRows === 0;
      } catch (err) {
        $("layoutStatus").textContent = "Key layout: unknown (" + err + ")";
      }
    }
    $("convertKeysBtn").onclick = async () => {
      const info = await recordsLayoutInfo();
      if (info.layout === "perDay") { await refreshLayoutStatus(); return; }
      if (!confirm("Convert " + info.rows + " records to one entry per day (key records_YYYYMMDD)?\n\n" +
        "The old store is kept until you press 'Delete old records store'. " +
        "Export a backup first if you have not. Close other Explorer tabs before continuing.")) return;
      $("convertKeysBtn").disabled = true;
      try {
        const res = await convertRecordsToPerDay((m) => { $("layoutStatus").textContent = m; });
        if (!res.ok) alert("Not converted: " + res.reason);
        else alert("Converted " + res.rows + " records into " + res.days + " days" + (res.extra ? " (" + res.extra + " logged during the copy)" : "") + ".");
      } catch (err) {
        console.error(err);
        alert("Conversion failed; nothing was switched: " + err);
      }
      await refreshLayoutStatus();
      await refresh();
    };
    $("deleteOldStoreBtn").onclick = async () => {
      if (!confirm("Empty the OLD records store? The per-day data stays. This cannot be undone (keep your backup).")) return;
      try { await deleteOldRecordsStore(); } catch (err) { alert("Could not delete: " + err); }
      await refreshLayoutStatus();
    };
    void refreshLayoutStatus();

    $("exportBtn").onclick = async () => {
      await waitForHistory();
      // getAll() continues to enforce the existing From–Till calendar range.
      const rangeRows = await getAll();
      const limit = readNewestPerUrlDayLimit();
      const retentionLimit = String($("dailyUrlRetentionLimit")?.value ?? "2:1").trim() || "2:1";
      const exportRows = limitNewestPerUrlPerDay(rangeRows, limit, retentionLimit, rows);
      const blob = new Blob([JSON.stringify(exportRows, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "visit-comment-log.json";
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    };

    // Export the authoritative COMMENT_STORE records, plus one metadata entry per
    // video. The title comes from the newest history row for that video which has
    // a useful (non-placeholder) title; a canonical watch URL is the fallback.
    async function readAllFromStore(storeName) {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        let tx;
        try {
          tx = db.transaction(storeName, "readonly");
        } catch (err) {
          reject(err);
          return;
        }
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error || new Error("Could not read " + storeName));
        tx.onabort = () => reject(tx.error || new Error("Read transaction aborted: " + storeName));
      });
    }

    function historyTimestamp(row) {
      const createdAt = row && row.createdAt;
      if (typeof createdAt === "number" && Number.isFinite(createdAt)) return createdAt;
      if (createdAt) {
        const parsed = Date.parse(createdAt);
        if (Number.isFinite(parsed)) return parsed;
      }
      const dateTime = [row && row.date, row && row.time].filter(Boolean).join("T");
      const parsedDateTime = Date.parse(dateTime);
      return Number.isFinite(parsedDateTime) ? parsedDateTime : 0;
    }

    function usefulVideoTitle(value) {
      const title = String(value || "").trim();
      if (!title) return "";
      if (/^(?:youtube|youtube\s*[-|:]?\s*(?:home|loading)|loading(?:\.\.\.)?)$/i.test(title)) return "";
      return title;
    }

    function triggerJsonDownload(filename, payload) {
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objectUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    }

    async function exportComments() {
      const [comments, history] = await Promise.all([
        readAllFromStore(COMMENT_STORE),
        getAll()
      ]);

      // Build the newest-first candidate history list for each video ID.
      const historyByVideo = new Map();
      for (const row of history) {
        const videoId = videoIdFromStoredUrl(row && row.url);
        if (!videoId) continue;
        const list = historyByVideo.get(videoId) || [];
        list.push(row);
        historyByVideo.set(videoId, list);
      }
      for (const list of historyByVideo.values()) {
        list.sort((a, b) => historyTimestamp(b) - historyTimestamp(a));
      }

      const videoIds = [...new Set(comments.map(c => String(c && c.videoId || "").trim()).filter(Boolean))].sort();
      const videos = videoIds.map(videoId => {
        const candidates = historyByVideo.get(videoId) || [];
        const titledRow = candidates.find(row => usefulVideoTitle(row.title));
        return {
          videoId,
          url: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
          title: titledRow ? usefulVideoTitle(titledRow.title) : "",
          customTitle: titledRow ? String(titledRow.customTitle || "") : "",
          titleSource: titledRow ? "history" : "unavailable",
          titleRecordedAt: titledRow ? (titledRow.createdAt || null) : null,
          titleSourceUrl: titledRow ? String(titledRow.url || "") : ""
        };
      });

      triggerJsonDownload("youtube-comments.json", {
        format: "ai-chat-logger-comments",
        version: 1,
        exportedAt: new Date().toISOString(),
        videos,
        comments
      });
      $("status").textContent = `Exported ${comments.length} comments for ${videos.length} videos`;
    }

    $("exportCommentsBtn").onclick = async () => {
      const button = $("exportCommentsBtn");
      button.disabled = true;
      const oldText = button.textContent;
      button.textContent = "Exporting…";
      try {
        await exportComments();
      } catch (err) {
        console.error("Export Comments failed:", err);
        $("status").textContent = "Export Comments failed: " + (err && err.message ? err.message : String(err));
      } finally {
        button.disabled = false;
        button.textContent = oldText;
      }
    };
    let importMode = "history";
     $("importBtn").onclick = async () => {
     
                 {
              const [handle] = await showOpenFilePicker({ types: [{ accept: { "application/json": [".json"] } }] });
              const parsed = JSON.parse(await (await handle.getFile()).text());
              const rows = Array.isArray(parsed) ? parsed : (parsed.records ?? []);
              const res = await importRecordsDup(rows, { allowDuplicates: true });
              console.log("Summary:", res);
              if (typeof render === "function") await render();
            }
     }
     
     $("importBtn").onclick = async () => {
  const [handle] = await showOpenFilePicker({
    types: [{ accept: { "application/json": [".json"] } }]
  });
  const parsed = JSON.parse(await (await handle.getFile()).text());
  const rows = Array.isArray(parsed) ? parsed : (parsed.records ?? []);

  const existing = await getAll();
  const seen = new Set(
    existing.map((r) => `${normUrl(r.url)}\u0000${normComment(r.comments)}`)
  );

  let added = 0;
  let skipped = 0;
  let errors = 0;

  const buffer = createRecordBuffer();
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") {
      errors++;
      continue;
    }

    const key = `${normUrl(raw.url)}\u0000${normComment(raw.comments)}`;
    if (seen.has(key)) {
      skipped++;
      continue;
    }

    try {
      const record = { ...raw };
      delete record.id;
      await buffer.push(record);
      seen.add(key);
    } catch (err) {
      errors++;
    }
  }
  await buffer.flush();
  added += buffer.stats.added;
  errors += buffer.stats.errors;

  console.log("Summary:", { total: rows.length, added, skipped, errors });
  if (typeof render === "function") await render();
};
     
     
     
     
     
     
     
     
     
     
     
     
     
     
     
     
     
     
     
     
    if (0) $("importBtn").onclick = () => {
      importMode = "history";
      $("fileInput").accept = "application/json,.json";
      $("fileInput").click();
    };
     if (0) $("importCommentsBtn").onclick = () => {
      importMode = "comments";
      $("fileInput").accept = "application/json,.json";
      $("fileInput").click();
    };

    function dateTimeParts(value, fallbackValue = Date.now()) {
      let ms = 0;
      if (typeof value === "number" && Number.isFinite(value)) ms = value;
      else if (value) {
        const parsed = Date.parse(String(value));
        if (Number.isFinite(parsed)) ms = parsed;
      }
      if (!ms) {
        if (typeof fallbackValue === "number" && Number.isFinite(fallbackValue)) ms = fallbackValue;
        else ms = Date.now();
      }
      const d = new Date(ms);
      return {
        date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
        time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
        createdAt: ms
      };
    }

    async function addHistoryVideoIfMissing(video, exportedAt) {
      const videoId = String(video.videoId || "").trim();
      const url = String(video.url || (videoId ? `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}` : "")).trim();
      if (!url) return false;
      const title = String(video.title || "").trim();
      const customTitle = String(video.customTitle || "");
      const current = await getAll();
      // Exact URL+title pair semantics: same URL with a different title is a
      // distinct history row and must not be collapsed by addRecord()'s URL+notes rule.
      const existing = current.find((r) => normUrl(r.url) === normUrl(url) && String(r.title || "").trim() === title);
      if (existing) {
        if (customTitle && !existing.customTitle) {
          existing.customTitle = customTitle;
          await recordPut(existing);
        }
        return false;
      }
      const dt = dateTimeParts(video.titleRecordedAt || exportedAt || Date.now());
      await recordsAddMany([{
        date: dt.date,
        time: dt.time,
        url,
        title,
        ...(customTitle ? { customTitle } : {}),
        comments: "",
        createdAt: dt.createdAt
      }]);
      return true;
    }

    async function addImportedCommentIfMissing(input) {
      const videoId = String(input.videoId || "").trim();
      const commentId = String(input.commentId || "").trim();
      if (!videoId || !commentId) return false;
      const recordKey = String(input.recordKey || `${videoId}|${commentId}`);
      const row = { ...input, recordKey, videoId, commentId };
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(COMMENT_STORE, "readwrite");
        const store = tx.objectStore(COMMENT_STORE);
        const req = store.get(recordKey);
        let inserted = false;
        req.onsuccess = () => {
          if (req.result) return;
          try {
            store.add(row);
            inserted = true;
          } catch (err) {
            reject(err);
          }
        };
        req.onerror = () => reject(req.error || new Error("Could not check existing comment"));
        tx.oncomplete = () => resolve(inserted);
        tx.onerror = () => reject(tx.error || new Error("Could not import comment"));
        tx.onabort = () => reject(tx.error || new Error("Comment import transaction aborted"));
      });
    }


//this is the original import routine for import history.
    $("fileInput").onchange = async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const mode = importMode;
      try {
        const data = JSON.parse(await file.text());
        if (mode === "history") {
          if (!Array.isArray(data)) throw new Error("History import expects a JSON array.");
          let added = 0;
          for (const row of data) {
            const { id, ...rest } = row;
            if (await addRecord({
              date: rest.date || "",
              time: rest.time || "",
              url: rest.url || "",
              title: rest.title || "",
              customTitle: rest.customTitle || "",
              comments: rest.comments || "",
              createdAt: rest.createdAt || Date.now()
            })) added++;
          }
          await refresh();
          $("status").textContent = `History import complete · ${added} rows added`;
        } else {
          if (!data || !Array.isArray(data.videos) || !Array.isArray(data.comments)) {
            throw new Error("Comments import expects youtube-comments.json with videos[] and comments[].");
          }
          let videosAdded = 0;
          let commentsAdded = 0;
          let commentsSkipped = 0;
          for (const video of data.videos) {
            if (await addHistoryVideoIfMissing(video || {}, data.exportedAt)) videosAdded++;
          }
          for (const comment of data.comments) {
            if (await addImportedCommentIfMissing(comment || {})) commentsAdded++;
            else commentsSkipped++;
          }
          await refresh();
          await loadCommentsIndex();
          seek($("q").value.trim().toLowerCase());
          $("status").textContent = `Comments import complete · ${videosAdded} video history rows added · ${commentsAdded} comments added · ${commentsSkipped} skipped (duplicate/invalid)`;
        }
      } catch (err) {
        console.error("Import failed:", err);
        $("status").textContent = "Import failed: " + (err && err.message ? err.message : String(err));
      } finally {
        e.target.value = "";
      }
    };

    (async () => {
      try {
        const pref = await chrome.storage.local.get({ [LAZY_NO_HIT_KEY]: false });
        $("lazyNoHitItems").checked = !!pref[LAZY_NO_HIT_KEY];
      } catch (_) {}
      try {
        const tp = await chrome.storage.local.get({ explorerTimePointValue: "" });
        $("timePointInput").value = tp.explorerTimePointValue || "";
      } catch (_) {}
      try {
        await tab2SettingsReady;
      } catch (err) {
        console.error("Tab 2 settings initialization failed:", err);
      }
      await loadSavedRange();
      await refresh();
    })();

// Tab 3: show/hide individual UI elements
(function buildTab3Toggles() {
  const panel = document.getElementById("tab3Toggles");
  if (!panel) return;
  const byIds = (...ids) => ids.map((id) => "#" + id).join(", ");
  // [storage key, checkbox text, CSS selector]. A "-" key starts a group title.
  const targets = [
    ["-", "Search row"],
    ["path", "Path text", ".toolbar-search-row .path"],
    ["q", "Search box", "#q"],
    ["searchOperator", "AND/OR", "#searchOperator"],
    ["recentSearches", "Recent searches", "#recentSearches"],
    ["seek", "Seek", "#seek"],
    ["-", "Keyword row"],
    ["navKeywordRow", "Whole keyword row", "#navKeywordRow"],
    ["navTitle", "Row title", "#navKeywordRow > strong"],
    ["navKeywords", "Keyword boxes", "#navKeywords"],
    ["navHitPosition", "Nav hit count", "#navHitPosition"],
    ["-", "Hit row"],
    ["hitNavigationRow", "Whole hit row", "#hitNavigationRow"],
    ["nonHit", "Non-hit items box", "label:has(> #showNonHitItems)"],
    ["prevHit", "Prev Hit", "#prevHitBtn"],
    ["nextHit", "Next Hit", "#nextHitBtn"],
    ["hitPosition", "Hit position", "#hitPosition"],
    ["hitSlider", "Hit slider", "#hitSlider"],
    ["lazyNonHit", "Lazy-render box", "label:has(> #lazyNoHitItems)"],
    ["-", "Date controls"],
    ["from", "From", 'label[for="fromDateText"], ' + byIds("fromDateText", "fromDatePickerBtn", "clearFromDate")],
    ["till", "Till", 'label[for="tillDateText"], ' + byIds("tillDateText", "tillDatePickerBtn", "clearTillDate")],
    ["rangeShift", "Prev/Next range", "#prevRangeBtn, #nextRangeBtn"],
    ["timePoint", "Time point", 'label[for="timePointInput"], ' + byIds("timePointInput", "clearTp")],
    ["goBtn", "Go", "#goTimePointBtn"],
    ["goAllBtn", "Go All", "#goTimePointAllBtn"],
    ["-", "Other"],
    ["preview", "Preview pane", ".preview"],
    ["statusBar", "Status bar", ".status"]
  ];
  const style = document.createElement("style");
  style.textContent = ".ui-off { display: none !important; }";
  document.head.appendChild(style);

  const keys = targets.filter((t) => t[0] !== "-").map((t) => "uiHide_" + t[0]);
  chrome.storage.local.get(keys, function (bag) {
    for (const [key, name, sel] of targets) {
      if (key === "-") {
        const title = document.createElement("strong");
        title.style.display = "block";
        title.textContent = name;
        panel.appendChild(title);
        continue;
      }
      const els = document.querySelectorAll(sel);
      if (!els.length) continue;
      const apply = (hidden) => els.forEach((el) => el.classList.toggle("ui-off", hidden));
      const hidden = bag["uiHide_" + key] === true;
      apply(hidden);
      const label = document.createElement("label");
      label.style.display = "block";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = !hidden;
      cb.addEventListener("change", function () {
        apply(!cb.checked);
        chrome.storage.local.set({ ["uiHide_" + key]: !cb.checked });
      });
      label.append(cb, " " + name);
      panel.appendChild(label);
    }
  });
})();





/**
 * Imports records from a JSON array while allowing or skipping duplicates
 * based on `allowDuplicates`.
 *
 * @param {Array<Object>} rows
 * @param {{ allowDuplicates?: boolean, onProgress?: (info: { processed: number, total: number, added: number, skipped: number }) => void }} [options]
 * @returns {Promise<{ total: number, added: number, skipped: number, errors: number }>}
 */
async function importRecordsDup(rows, options = {}) {
  const { allowDuplicates = true, onProgress } = options;
  if (!Array.isArray(rows)) {
    throw new TypeError("importRecordsDup expected an array of records.");
  }

  // Load existing keys once so duplicate checks stay O(1) instead of O(N) per row.
  const existingKeys = new Set();
  if (!allowDuplicates) {
    const existing = await getAll();
    for (const r of existing) {
      existingKeys.add(`${normUrl(r.url)}\u0000${normComment(r.comments)}`);
    }
  }

  let added = 0;
  let skipped = 0;
  let errors = 0;

  const buffer = createRecordBuffer();
  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i];
    if (!raw || typeof raw !== "object") {
      errors++;
      onProgress?.({ processed: i + 1, total: rows.length, added, skipped, errors });
      continue;
    }

    const key = `${normUrl(raw.url)}\u0000${normComment(raw.comments)}`;
    if (!allowDuplicates && existingKeys.has(key)) {
      skipped++;
      onProgress?.({ processed: i + 1, total: rows.length, added, skipped, errors });
      continue;
    }

    // Strip any old primary key so `store.add()` generates a fresh auto-increment `id`
    // and never collides with existing keys in IndexedDB.
    const record = { ...raw };
    delete record.id;

    try {
      await buffer.push(record);
      existingKeys.add(key);
    } catch (err) {
      console.error("Failed to insert imported record:", err, record);
      errors++;
    }

    onProgress?.({ processed: i + 1, total: rows.length, added: added + buffer.stats.added, skipped, errors: errors + buffer.stats.errors });
  }

  await buffer.flush();
  added += buffer.stats.added;
  errors += buffer.stats.errors;
  onProgress?.({ processed: rows.length, total: rows.length, added, skipped, errors });

  return { total: rows.length, added, skipped, errors };
}

/**
 * Opens a JSON file picker, parses the selected file, and runs `importRecordsDup`.
 *
 * @param {{ allowDuplicates?: boolean, accept?: string, onProgress?: Function }} [options]
 * @returns {Promise<{ cancelled?: boolean, fileName?: string, total?: number, added?: number, skipped?: number, errors?: number }>}
 */
function pickAndImportDup(options = {}) {
  const { allowDuplicates = true, accept = ".json,application/json", onProgress } = options;

  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.style.display = "none";

    let settled = false;
    const cleanup = () => {
      window.removeEventListener("focus", onWindowFocus, true);
      input.remove();
    };

    const onWindowFocus = () => {
      // Slight delay lets `change` fire first if a file was chosen.
      setTimeout(() => {
        if (!settled && (!input.files || input.files.length === 0)) {
          settled = true;
          cleanup();
          resolve({ cancelled: true });
        }
      }, 300);
    };

    input.addEventListener("change", async () => {
      if (settled) return;
      settled = true;
      cleanup();

      const file = input.files?.[0];
      if (!file) {
        resolve({ cancelled: true });
        return;
      }

      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        const rows = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed?.records)
            ? parsed.records
            : null;

        if (!rows) {
          throw new Error("JSON root must be an array of records or an object with a `records` array.");
        }

        const result = await importRecordsDup(rows, { allowDuplicates, onProgress });
        resolve({ cancelled: false, fileName: file.name, ...result });
      } catch (err) {
        reject(err);
      }
    }, { once: true });

    window.addEventListener("focus", onWindowFocus, true);
    document.body.appendChild(input);
    input.click();
  });
}