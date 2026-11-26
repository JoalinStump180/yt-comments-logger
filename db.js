const DB_NAME = "visitCommentLog";
const DB_VERSION = 3;
const STORE = "records";
const COMMENT_STORE = "comments";

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      let store;
      if (!db.objectStoreNames.contains(STORE)) {
        store = db.createObjectStore(STORE, { keyPath: "id", autoIncrement: true });
      } else {
        store = req.transaction.objectStore(STORE);
      }
      // Ensure indexes also exist on databases created by older builds.
      if (!store.indexNames.contains("byDate")) store.createIndex("byDate", "date");
      if (!store.indexNames.contains("byUrl")) store.createIndex("byUrl", "url");
      if (!store.indexNames.contains("byCreatedAt")) store.createIndex("byCreatedAt", "createdAt");

      let comments;
      if (!db.objectStoreNames.contains(COMMENT_STORE)) {
        comments = db.createObjectStore(COMMENT_STORE, { keyPath: "recordKey" });
      } else {
        comments = req.transaction.objectStore(COMMENT_STORE);
      }
      if (!comments.indexNames.contains("byVideoId")) comments.createIndex("byVideoId", "videoId");
      if (!comments.indexNames.contains("byCommentId")) comments.createIndex("byCommentId", "commentId");
      if (!comments.indexNames.contains("byCreatedAt")) comments.createIndex("byCreatedAt", "createdAt");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}



// Shared canonical URL rule for the Tab 2 display/export cap and actual
// daily retention. Tracking parameters are ignored; meaningful parameters
// are sorted so parameter order does not split one logical URL.
function canonicalUrlForDailyLimit(rawUrl) {
  let raw = String(rawUrl || "").trim();
  if (!raw) return "";
  // Older onBeforeNavigate rows may carry this diagnostic suffix in the URL field.
  raw = raw.replace(/\s+by Navigation\.onBeforeNavigate$/i, "");
  try {
    const u = new URL(raw);
    const trackingNames = new Set([
      "fbclid", "gclid", "dclid", "gclsrc", "msclkid", "mc_cid", "mc_eid",
      "igshid", "ttclid", "twclid", "li_fat_id", "yclid", "gbraid", "wbraid"
    ]);
    const params = [];
    for (const [name, value] of u.searchParams.entries()) {
      const lowerName = name.toLowerCase();
      if (lowerName.startsWith("utm_") || trackingNames.has(lowerName)) continue;
      params.push([name, value]);
    }
    params.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    const query = new URLSearchParams();
    for (const [name, value] of params) query.append(name, value);
    const pathname = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${pathname}${query.toString() ? `?${query.toString()}` : ""}`;
  } catch (_) {
    // Keep malformed/legacy URLs distinct rather than grouping them together.
    return raw.replace(/\/+$/, "").toLowerCase();
  }
}

function recordTimestampForDailyLimit(row) {
  const createdAt = Number(row && row.createdAt);
  if (Number.isFinite(createdAt) && createdAt > 0) return createdAt;
  const parsed = Date.parse(`${String(row && row.date || "").trim()}T${String(row && row.time || "00:00").trim()}`);
  return Number.isFinite(parsed) ? parsed : -Infinity;
}

// Parse a stable:fly limit. A missing second field means fly=0.
function parseDailyStableFlyLimit(value) {
  // Legacy numeric settings meant "keep/show newest N"; migrate them to 0:N.
  if (typeof value === "number" && Number.isFinite(value)) {
    return { stable: 0, fly: Math.max(0, Math.floor(value)) };
  }
  if (value && typeof value === "object") {
    return { stable: Math.max(0, Math.floor(Number(value.stable) || 0)), fly: Math.max(0, Math.floor(Number(value.fly) || 0)) };
  }
  const raw = String(value == null ? "" : value).trim();
  if (!raw) return { stable: 0, fly: 0 };
  const parts = raw.split(":", 2);
  const parse = v => /^\d+$/.test(String(v || "").trim()) ? Math.max(0, Number(v)) : 0;
  return { stable: parse(parts[0]), fly: parse(parts.length > 1 ? parts[1] : "0") };
}

function dailyLimitDay(row) { return String(row && row.date || "").trim(); }
function dailyGroupKey(row) {
  const url = canonicalUrlForDailyLimit(row && row.url);
  const day = dailyLimitDay(row);
  return url && day ? JSON.stringify([day, url]) : "";
}
function sortDailyOldestFirst(rows) {
  return rows.sort((a, b) => {
    const delta = recordTimestampForDailyLimit(a) - recordTimestampForDailyLimit(b);
    return delta || Number(a.id || 0) - Number(b.id || 0);
  });
}
function dailyRowsToKeep(rows, limits) {
  const ordered = sortDailyOldestFirst(rows.slice());
  // 0:0 preserves the historical unlimited behavior.
  if (limits.stable === 0 && limits.fly === 0) return new Set(ordered.map(r => r.id));
  const stable = ordered.slice(0, limits.stable);
  const fly = limits.fly > 0 ? ordered.slice(limits.stable).slice(-limits.fly) : [];
  return new Set([...stable, ...fly].map(r => r.id));
}

// Rebalance all existing groups when the retention setting changes. This is
// deliberately a one-time full-store pass on setting change, not on each insert.
async function applyDailyUrlRetentionLimits(value) {
  const limits = parseDailyStableFlyLimit(value);
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    const req = store.getAll();
    req.onsuccess = () => {
      const groups = new Map();
      for (const row of req.result || []) {
        const key = dailyGroupKey(row);
        if (!key) continue;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row);
      }
      for (const rows of groups.values()) {
        const keep = dailyRowsToKeep(rows, limits);
        for (const row of rows) if (!keep.has(row.id)) store.delete(row.id);
      }
    };
    req.onerror = () => reject(req.error || new Error("Could not read records for daily retention rebalance"));
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error || new Error("Daily retention rebalance failed"));
    tx.onabort = () => reject(tx.error || new Error("Daily retention rebalance aborted"));
  });
}

// Insert a row, retaining the earliest stable slots plus the newest rolling
// fly slots for its (date, canonical URL). Comments are deliberately untouched.
async function addRecordWithDailyUrlLimit(record, value) {
  const db = await openDb();
  const limits = parseDailyStableFlyLimit(value);
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    let addedId = null;
    const insert = () => {
      const req = store.add(record);
      req.onsuccess = () => { addedId = req.result; };
      req.onerror = () => reject(req.error || new Error("Could not insert history record"));
    };
    if (record && record.id != null) {
      const req = store.put(record);
      req.onsuccess = () => { addedId = req.result; };
      req.onerror = () => reject(req.error || new Error("Could not update history record"));
    } else {
      const canonical = canonicalUrlForDailyLimit(record && record.url);
      const day = dailyLimitDay(record);
      if ((limits.stable === 0 && limits.fly === 0) || !canonical || !day) {
        insert();
      } else {
        const now = new Date();
        const isoToday = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
        const dayKeys = [...new Set(day === isoToday ? [day, now.toLocaleDateString()] : [day])];
        const rowsById = new Map();
        let pending = dayKeys.length;
        const finish = () => {
          if (--pending !== 0) return;
          const matching = [...rowsById.values()].filter(row => canonicalUrlForDailyLimit(row.url) === canonical);
          // Include the incoming row in chronological classification before inserting.
          const candidate = { ...record, id: Number.MAX_SAFE_INTEGER };
          matching.push(candidate);
          const keep = dailyRowsToKeep(matching, limits);
          for (const row of matching) if (row !== candidate && !keep.has(row.id)) store.delete(row.id);
          if (keep.has(candidate.id)) insert();
          // If fly=0 and the stable slots are already occupied, the new row is discarded.
          else addedId = null;
        };
        for (const dayKey of dayKeys) {
          const dayReq = store.index("byDate").getAll(dayKey);
          dayReq.onsuccess = () => {
            for (const row of dayReq.result || []) rowsById.set(row.id, row);
            finish();
          };
          dayReq.onerror = () => reject(dayReq.error || new Error("Could not read daily URL records"));
        }
      }
    }
    tx.oncomplete = () => resolve(addedId);
    tx.onerror = () => reject(tx.error || new Error("Daily URL retention transaction failed"));
    tx.onabort = () => reject(tx.error || new Error("Daily URL retention transaction aborted"));
  });
}

function commentKey(videoId, commentId) {
  return `${videoId}|${commentId}`;
}

async function addCommentOnce(row) {
  const recordKey = commentKey(row.videoId, row.commentId);
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(COMMENT_STORE, "readwrite");
    const store = tx.objectStore(COMMENT_STORE);
    const getReq = store.get(recordKey);
    getReq.onsuccess = () => {
      if (getReq.result) {
        resolve(false);
        return;
      }
      const countReq = store.index("byVideoId").count(row.videoId);
      countReq.onsuccess = () => {
        store.add({
          recordKey,
          videoId: row.videoId,
          commentId: row.commentId,
          itemType: row.itemType || (row.commentId === "__post__" ? "uploader-post" : "comment"),
          author: row.author || "",
          handle: row.handle || "",
          channelId: row.channelId || "",
          publishedTime: row.publishedTime || "",
          text: row.text || "",
          sourceUrl: row.sourceUrl || "",
          localIndex: (countReq.result || 0) + 1,
          createdAt: Date.now()
        });
      };
    };
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => {
      if (tx.error && /constraint/i.test(String(tx.error))) resolve(false);
      else reject(tx.error);
    };
  });
}

async function getCommentsByVideo(videoId) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(COMMENT_STORE, "readonly");
    const idx = tx.objectStore(COMMENT_STORE).index("byVideoId");
    const req = idx.getAll(videoId);
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

async function commentCounts() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(COMMENT_STORE, "readonly").objectStore(COMMENT_STORE).getAll();
    req.onsuccess = () => {
      const map = {};
      for (const c of req.result || []) {
        map[c.videoId] = (map[c.videoId] || 0) + 1;
      }
      resolve(map);
    };
    req.onerror = () => reject(req.error);
  });
}
