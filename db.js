const DB_NAME = "visitCommentLog";
const DB_VERSION = 4;
const STORE = "records";            // old layout: one row per record (autoIncrement id)
const COMMENT_STORE = "comments";
const DAY_STORE = "recordsByDay";   // new layout: key "records_YYYYMMDD" -> array of that day's records
const META_STORE = "meta";          // small settings; key "layout" says which layout is active
const DAY_KEY_PREFIX = "records_";
const DAY_ID_MULT = 1000000;        // per-day record id = YYYYMMDD * 1e6 + sequence (1..999999)
const MIN_DAY_ID = 10000101 * DAY_ID_MULT; // anything smaller is an old autoIncrement id

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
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

      if (!db.objectStoreNames.contains(DAY_STORE)) db.createObjectStore(DAY_STORE);   // out-of-line string keys
      if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE, { keyPath: "key" });
      // A brand-new database (no earlier version) starts directly in the per-day
      // layout. Existing databases keep the old layout until converted.
      if (event.oldVersion === 0) {
        req.transaction.objectStore(META_STORE).put({ key: "layout", value: "perDay", createdFresh: true, convertedAt: Date.now() });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // Let a future version upgrade proceed instead of being blocked by this connection.
      db.onversionchange = () => db.close();
      resolve(db);
    };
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

// ---------------------------------------------------------------------------
// Records layer. Two layouts live in the same database:
//   perRecord (old): store "records", one row per record, autoIncrement id.
//   perDay   (new): store "recordsByDay", key "records_YYYYMMDD", value = array
//                   of that day's records; id = YYYYMMDD * 1e6 + sequence.
// The active layout is the "layout" row in the "meta" store. Every operation
// reads it INSIDE its own transaction, so the switch is atomic and no writer
// can land a row in the wrong store.
// ---------------------------------------------------------------------------
function localDayDigits(ms) {
  const d = new Date(ms);
  return String(d.getFullYear()) + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0");
}
function recordDayDigits(r) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String((r && r.date) || "").trim());
  if (m) return m[1] + m[2] + m[3];
  const c = Number(r && r.createdAt);
  return localDayDigits(Number.isFinite(c) && c > 0 ? c : Date.now());
}
function dayStoreKey(digits) { return DAY_KEY_PREFIX + digits; }
function isDayId(id) { return Number(id) >= MIN_DAY_ID; }
function idDayDigits(id) { return String(Math.floor(Number(id) / DAY_ID_MULT)); }

function dayBucketGet(ctx, digits, cb) {
  const req = ctx.days.get(dayStoreKey(digits));
  req.onsuccess = () => cb(Array.isArray(req.result) ? req.result : []);
}
function dayBucketPut(ctx, digits, arr) {
  if (arr.length) ctx.days.put(arr, dayStoreKey(digits));
  else ctx.days.delete(dayStoreKey(digits));
}
// Bucket plus the day's highest sequence number ever handed out (kept in the
// meta store), so an id is never reused after a row was deleted or rotated out.
function dayBucketGetWithSeq(ctx, digits, cb) {
  dayBucketGet(ctx, digits, (arr) => {
    const req = ctx.meta.get("seq_" + digits);
    req.onsuccess = () => cb(arr, req.result && Number(req.result.value) > 0 ? Number(req.result.value) : 0);
  });
}
function daySeqSave(ctx, digits, lastSeq) {
  ctx.meta.put({ key: "seq_" + digits, value: lastSeq });
}
function nextDaySeq(arr, counter) {
  let max = counter || 0;
  for (const r of arr) { const n = Number(r.id) % DAY_ID_MULT; if (n > max) max = n; }
  return max + 1;
}
function createdAtRange(fromMs, tillMs) {
  if (fromMs != null && tillMs != null) return IDBKeyRange.bound(fromMs, tillMs);
  if (fromMs != null) return IDBKeyRange.lowerBound(fromMs);
  if (tillMs != null) return IDBKeyRange.upperBound(tillMs);
  return null;
}
// Day keys that can contain rows between fromMs and tillMs (one day of slack on
// each side; the rows are then filtered exactly by their own timestamp).
function dayRangeKey(fromMs, tillMs) {
  const lo = fromMs != null ? dayStoreKey(localDayDigits(fromMs - 86400000)) : null;
  const hi = tillMs != null ? dayStoreKey(localDayDigits(tillMs + 86400000)) : null;
  if (lo && hi) return IDBKeyRange.bound(lo, hi);
  if (lo) return IDBKeyRange.lowerBound(lo);
  if (hi) return IDBKeyRange.upperBound(hi);
  return null;
}

// Run `run(ctx)` inside ONE transaction that can see both layouts. ctx.perDay
// says which layout is active. Set ctx.result to resolve with a value.
async function recTx(mode, run) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    let tx;
    try { tx = db.transaction([STORE, DAY_STORE, META_STORE], mode); }
    catch (err) { db.close(); reject(err); return; }
    let failure = null;
    const ctx = {
      tx,
      old: tx.objectStore(STORE),
      days: tx.objectStore(DAY_STORE),
      meta: tx.objectStore(META_STORE),
      perDay: false,
      result: undefined,
      fail(err) { failure = err; try { tx.abort(); } catch (_) {} }
    };
    const layoutReq = ctx.meta.get("layout");
    layoutReq.onsuccess = () => {
      ctx.perDay = !!(layoutReq.result && layoutReq.result.value === "perDay");
      try { run(ctx); } catch (err) { ctx.fail(err); }
    };
    tx.oncomplete = () => { db.close(); resolve(ctx.result); };
    tx.onerror = () => { /* the abort handler reports it */ };
    tx.onabort = () => { db.close(); reject(failure || tx.error || new Error("Records transaction aborted")); };
  });
}

async function getRecordsLayout() {
  return recTx("readonly", (ctx) => { ctx.result = ctx.perDay ? "perDay" : "perRecord"; });
}

// { layout, rows, days, oldRows }
async function recordsLayoutInfo() {
  return recTx("readonly", (ctx) => {
    const oldCount = ctx.old.count();
    oldCount.onsuccess = () => {
      if (!ctx.perDay) { ctx.result = { layout: "perRecord", rows: oldCount.result, days: 0, oldRows: oldCount.result }; return; }
      let rows = 0, days = 0;
      const cur = ctx.days.openCursor();
      cur.onsuccess = () => {
        const c = cur.result;
        if (c) { rows += c.value.length; days++; c.continue(); return; }
        ctx.result = { layout: "perDay", rows, days, oldRows: oldCount.result };
      };
    };
  });
}

// All records, optionally limited to [fromMs, tillMs]. Order is not guaranteed.
async function recordsGetAll(range) {
  const fromMs = range && Number.isFinite(range.fromMs) ? range.fromMs : null;
  const tillMs = range && Number.isFinite(range.tillMs) ? range.tillMs : null;
  return recTx("readonly", (ctx) => {
    if (!ctx.perDay) {
      const key = createdAtRange(fromMs, tillMs);
      const req = key ? ctx.old.index("byCreatedAt").getAll(key) : ctx.old.getAll();
      req.onsuccess = () => { ctx.result = req.result || []; };
      return;
    }
    const key = dayRangeKey(fromMs, tillMs);
    const req = key ? ctx.days.getAll(key) : ctx.days.getAll();
    req.onsuccess = () => {
      let out = [];
      for (const day of req.result || []) out = out.concat(day);
      if (fromMs != null || tillMs != null) {
        out = out.filter((r) => {
          const ts = recordTimestampForDailyLimit(r);
          return (fromMs == null || ts >= fromMs) && (tillMs == null || ts <= tillMs);
        });
      }
      ctx.result = out;
    };
  });
}

// Read history newest-first in pieces (per-day layout only). Each piece holds
// whole days: it keeps reading days until it has at least `maxRows` rows.
// Start with state = null; pass back the returned `state` for the next piece.
// Resolves { rows, state, done }. Rejects with LAYOUT_NOT_PERDAY if the active
// layout is the old one (the caller then falls back to its normal loading).
async function recordsReadPiece(range, state, maxRows) {
  const fromMs = range && Number.isFinite(range.fromMs) ? range.fromMs : null;
  const tillMs = range && Number.isFinite(range.tillMs) ? range.tillMs : null;
  return recTx("readonly", (ctx) => {
    if (!ctx.perDay) { ctx.fail(new Error("LAYOUT_NOT_PERDAY")); return; }
    const lo = fromMs != null ? dayStoreKey(localDayDigits(fromMs - 86400000)) : null;
    let hi = tillMs != null ? dayStoreKey(localDayDigits(tillMs + 86400000)) : null;
    let hiOpen = false;
    if (state && state.upperKey && (hi == null || state.upperKey <= hi)) { hi = state.upperKey; hiOpen = true; }
    if (lo != null && hi != null && (lo > hi || (lo === hi && hiOpen))) {
      ctx.result = { rows: [], state: state || { upperKey: null }, done: true };
      return;
    }
    let key = null;
    if (lo != null && hi != null) key = IDBKeyRange.bound(lo, hi, false, hiOpen);
    else if (lo != null) key = IDBKeyRange.lowerBound(lo);
    else if (hi != null) key = IDBKeyRange.upperBound(hi, hiOpen);
    const out = [];
    let lastKey = state ? state.upperKey : null;
    const cur = ctx.days.openCursor(key, "prev");
    cur.onsuccess = () => {
      const c = cur.result;
      if (!c) { ctx.result = { rows: out, state: { upperKey: lastKey }, done: true }; return; }
      for (const r of c.value) {
        if (fromMs != null || tillMs != null) {
          const ts = recordTimestampForDailyLimit(r);
          if ((fromMs != null && ts < fromMs) || (tillMs != null && ts > tillMs)) continue;
        }
        out.push(r);
      }
      lastKey = c.key;
      if (out.length >= maxRows) { ctx.result = { rows: out, state: { upperKey: lastKey }, done: false }; return; }
      c.continue();
    };
  });
}

// The newest `limit` records (newest first).
async function recordsGetRecent(limit, range) {
  return recTx("readonly", (ctx) => {
    const out = [];
    if (!ctx.perDay) {
      // Find the limit-th newest key, then read that span with one getAll().
      // `range` ({fromMs, tillMs}) applies to this layout only.
      const fromMs = range && Number.isFinite(range.fromMs) ? range.fromMs : null;
      const tillMs = range && Number.isFinite(range.tillMs) ? range.tillMs : null;
      const idx = ctx.old.index("byCreatedAt");
      const key = createdAtRange(fromMs, tillMs);
      const req = idx.openKeyCursor(key, "prev");
      let jumped = false;
      req.onsuccess = () => {
        const c = req.result;
        if (c && !jumped && limit > 1) { jumped = true; c.advance(limit - 1); return; }
        // c == null means there are fewer than `limit` records: read them all.
        const all = idx.getAll(c ? createdAtRange(c.key, tillMs) : key);
        all.onsuccess = () => { ctx.result = all.result.reverse().slice(0, limit); };
      };
      return;
    }
    const req = ctx.days.openCursor(null, "prev");
    req.onsuccess = () => {
      const c = req.result;
      if (!c || out.length >= limit) {
        out.sort((a, b) => recordTimestampForDailyLimit(b) - recordTimestampForDailyLimit(a));
        ctx.result = out.slice(0, limit);
        return;
      }
      for (const r of c.value) out.push(r);
      c.continue();
    };
  });
}

// Per-record layout only: the next `size` records going back from tillMs
// (more if several share the last timestamp). Resolves { list, lastKey };
// lastKey is null when nothing older remains. Resolves null for per-day.
async function recordsGetChunk(fromMs, tillMs, tillOpen, size) {
  const rangeFrom = (lo) => {
    if (lo != null && tillMs != null) return IDBKeyRange.bound(lo, tillMs, false, tillOpen);
    if (lo != null) return IDBKeyRange.lowerBound(lo);
    return tillMs != null ? IDBKeyRange.upperBound(tillMs, tillOpen) : null;
  };
  return recTx("readonly", (ctx) => {
    if (ctx.perDay) { ctx.result = null; return; }
    if (fromMs != null && tillMs != null && (tillMs < fromMs || (tillOpen && tillMs === fromMs))) {
      ctx.result = { list: [], lastKey: null };
      return;
    }
    const idx = ctx.old.index("byCreatedAt");
    const key = rangeFrom(fromMs);
    const req = idx.openKeyCursor(key, "prev");
    let jumped = false;
    req.onsuccess = () => {
      const c = req.result;
      if (c && !jumped && size > 1) { jumped = true; c.advance(size - 1); return; }
      const all = idx.getAll(c ? rangeFrom(c.key) : key);
      all.onsuccess = () => { ctx.result = { list: all.result, lastKey: c ? c.key : null }; };
    };
  });
}

// Change one record in place: fn(row) edits the row object. Resolves true if found.
async function recordMutate(id, fn) {
  return recTx("readwrite", (ctx) => {
    ctx.result = false;
    if (!ctx.perDay) {
      const req = ctx.old.get(id);
      req.onsuccess = () => {
        const row = req.result;
        if (!row) return;
        fn(row); ctx.old.put(row); ctx.result = true;
      };
      return;
    }
    if (!isDayId(id)) return;
    const digits = idDayDigits(id);
    dayBucketGet(ctx, digits, (arr) => {
      const row = arr.find((x) => Number(x.id) === Number(id));
      if (!row) return;
      fn(row); dayBucketPut(ctx, digits, arr); ctx.result = true;
    });
  });
}

// Replace an existing record (the row must carry its id).
async function recordPut(rec) {
  return recTx("readwrite", (ctx) => {
    ctx.result = false;
    if (!ctx.perDay) { ctx.old.put(rec); ctx.result = true; return; }
    if (!isDayId(rec.id)) return;
    const digits = idDayDigits(rec.id);
    dayBucketGet(ctx, digits, (arr) => {
      const i = arr.findIndex((x) => Number(x.id) === Number(rec.id));
      if (i >= 0) arr[i] = rec; else arr.push(rec);
      dayBucketPut(ctx, digits, arr); ctx.result = true;
    });
  });
}

async function recordDelete(id) {
  return recTx("readwrite", (ctx) => {
    ctx.result = false;
    if (!ctx.perDay) { ctx.old.delete(id); ctx.result = true; return; }
    if (!isDayId(id)) return;
    const digits = idDayDigits(id);
    dayBucketGet(ctx, digits, (arr) => {
      const next = arr.filter((x) => Number(x.id) !== Number(id));
      if (next.length === arr.length) return;
      dayBucketPut(ctx, digits, next); ctx.result = true;
    });
  });
}

// Insert records into day buckets: one read + one write per day, ids assigned here.
function insertIntoDays(ctx, recs, done) {
  const byDay = new Map();
  for (const rec of recs) {
    const d = recordDayDigits(rec);
    let list = byDay.get(d);
    if (!list) byDay.set(d, list = []);
    list.push(rec);
  }
  const entries = [...byDay.entries()];
  let i = 0, total = 0;
  const step = () => {
    if (i >= entries.length) { done(total); return; }
    const [digits, list] = entries[i++];
    dayBucketGetWithSeq(ctx, digits, (arr, counter) => {
      let seq = nextDaySeq(arr, counter);
      if (seq + list.length > DAY_ID_MULT) { ctx.fail(new Error("Too many records in one day: " + digits)); return; }
      for (const rec of list) { rec.id = Number(digits) * DAY_ID_MULT + seq++; arr.push(rec); total++; }
      daySeqSave(ctx, digits, seq - 1);
      dayBucketPut(ctx, digits, arr);
      step();
    });
  };
  step();
}

// Add many records at once (no retention rule). Any `id` on the input is ignored.
// Resolves with the number added.
async function recordsAddMany(list) {
  return recTx("readwrite", (ctx) => {
    ctx.result = 0;
    const copies = list.map((r) => { const c = { ...r }; delete c.id; return c; });
    if (!ctx.perDay) {
      for (const rec of copies) { ctx.old.add(rec); ctx.result++; }
      return;
    }
    insertIntoDays(ctx, copies, (n) => { ctx.result = n; });
  });
}

// Old-layout insert with the daily (stable:fly) rule. Behaviour unchanged.
function addRecordPerRecord(ctx, store, record, limits) {
  const insert = () => {
    const req = store.add(record);
    req.onsuccess = () => { ctx.result = req.result; };
  };
  if (record && record.id != null) {
    const req = store.put(record);
    req.onsuccess = () => { ctx.result = req.result; };
    return;
  }
  const canonical = canonicalUrlForDailyLimit(record && record.url);
  const day = dailyLimitDay(record);
  if ((limits.stable === 0 && limits.fly === 0) || !canonical || !day) { insert(); return; }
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
    else ctx.result = null;
  };
  for (const dayKey of dayKeys) {
    const dayReq = store.index("byDate").getAll(dayKey);
    dayReq.onsuccess = () => {
      for (const row of dayReq.result || []) rowsById.set(row.id, row);
      finish();
    };
  }
}

// Per-day insert with the same rule: only the one day bucket is read and written.
function addRecordPerDay(ctx, record, limits) {
  const rec = { ...record };
  if (rec.id != null) {                       // update of an existing row
    if (!isDayId(rec.id)) return;             // stale old-layout id: ignore
    const digits = idDayDigits(rec.id);
    dayBucketGet(ctx, digits, (arr) => {
      const i = arr.findIndex((x) => Number(x.id) === Number(rec.id));
      if (i >= 0) arr[i] = rec; else arr.push(rec);
      dayBucketPut(ctx, digits, arr);
      ctx.result = rec.id;
    });
    return;
  }
  const digits = recordDayDigits(rec);
  dayBucketGetWithSeq(ctx, digits, (arr, counter) => {
    const canonical = canonicalUrlForDailyLimit(rec.url);
    const day = dailyLimitDay(rec);
    const unlimited = (limits.stable === 0 && limits.fly === 0) || !canonical || !day;
    if (!unlimited) {
      const matching = arr.filter((row) => canonicalUrlForDailyLimit(row.url) === canonical);
      const candidate = { ...rec, id: Number.MAX_SAFE_INTEGER };
      matching.push(candidate);
      const keep = dailyRowsToKeep(matching, limits);
      const drop = new Set(matching.filter((r) => r !== candidate && !keep.has(r.id)).map((r) => r.id));
      if (drop.size) arr = arr.filter((r) => !drop.has(r.id));
      if (!keep.has(candidate.id)) {          // rejected by the rule
        dayBucketPut(ctx, digits, arr);
        ctx.result = null;
        return;
      }
    }
    const seq = nextDaySeq(arr, counter);
    if (seq >= DAY_ID_MULT) { ctx.fail(new Error("Too many records in one day: " + digits)); return; }
    rec.id = Number(digits) * DAY_ID_MULT + seq;
    daySeqSave(ctx, digits, seq);
    arr.push(rec);
    dayBucketPut(ctx, digits, arr);
    ctx.result = rec.id;
  });
}

// Insert a row, retaining the earliest stable slots plus the newest rolling
// fly slots for its (date, canonical URL). Comments are deliberately untouched.
async function addRecordWithDailyUrlLimit(record, value) {
  const limits = parseDailyStableFlyLimit(value);
  return recTx("readwrite", (ctx) => {
    ctx.result = null;
    if (ctx.perDay) addRecordPerDay(ctx, record, limits);
    else addRecordPerRecord(ctx, ctx.old, record, limits);
  });
}

// Rebalance all existing groups when the retention setting changes. This is
// deliberately a one-time full-store pass on setting change, not on each insert.
async function applyDailyUrlRetentionLimits(value) {
  const limits = parseDailyStableFlyLimit(value);
  const dropFrom = (arr) => {
    const groups = new Map();
    for (const row of arr) {
      const key = dailyGroupKey(row);
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    const drop = new Set();
    for (const rows of groups.values()) {
      const keep = dailyRowsToKeep(rows, limits);
      for (const row of rows) if (!keep.has(row.id)) drop.add(row.id);
    }
    return drop;
  };
  return recTx("readwrite", (ctx) => {
    ctx.result = true;
    if (!ctx.perDay) {
      const req = ctx.old.getAll();
      req.onsuccess = () => {
        for (const id of dropFrom(req.result || [])) ctx.old.delete(id);
      };
      return;
    }
    const cur = ctx.days.openCursor();
    cur.onsuccess = () => {
      const c = cur.result;
      if (!c) return;
      const drop = dropFrom(c.value);
      if (drop.size) {
        const next = c.value.filter((r) => !drop.has(r.id));
        if (next.length) c.update(next); else c.delete();
      }
      c.continue();
    };
  });
}

// One-time conversion: copy the old "records" store into per-day buckets, verify
// the counts, then flip the layout flag in ONE transaction together with a
// catch-up copy of any row logged during the conversion. The old store is kept.
// onProgress(text) receives short status messages.
async function convertRecordsToPerDay(onProgress) {
  const say = (m) => { try { if (onProgress) onProgress(m); } catch (_) {} };
  if ((await getRecordsLayout()) === "perDay") return { ok: false, reason: "Already converted." };

  const db = await openDb();
  try {
    const oldRows = await new Promise((resolve, reject) => {
      const req = db.transaction(STORE, "readonly").objectStore(STORE).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    say("Read " + oldRows.length + " records…");
    let lastId = 0;
    const byDay = new Map();
    for (const r of oldRows) {
      const n = Number(r.id);
      if (n > lastId) lastId = n;
      const d = recordDayDigits(r);
      let list = byDay.get(d);
      if (!list) byDay.set(d, list = []);
      list.push(r);
    }
    const digitsList = [...byDay.keys()].sort();
    for (const d of digitsList) {
      if (byDay.get(d).length >= DAY_ID_MULT) return { ok: false, reason: "Too many records on day " + d };
    }

    // Leftovers of an interrupted earlier run are discarded (the old store is untouched).
    await new Promise((resolve, reject) => {
      const tx = db.transaction([DAY_STORE, META_STORE], "readwrite");
      tx.objectStore(DAY_STORE).clear();
      const metaSt = tx.objectStore(META_STORE);
      const keysReq = metaSt.getAllKeys();
      keysReq.onsuccess = () => { for (const k of keysReq.result || []) if (String(k).startsWith("seq_")) metaSt.delete(k); };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("Clearing the new store was aborted"));
    });

    let written = 0, doneDays = 0;
    for (let i = 0; i < digitsList.length; i += 20) {
      const batch = digitsList.slice(i, i + 20);
      await new Promise((resolve, reject) => {
        const tx = db.transaction([DAY_STORE, META_STORE], "readwrite");
        const st = tx.objectStore(DAY_STORE);
        const metaSt = tx.objectStore(META_STORE);
        for (const d of batch) {
          const rows = byDay.get(d).slice().sort((a, b) =>
            (recordTimestampForDailyLimit(a) - recordTimestampForDailyLimit(b)) || (Number(a.id) - Number(b.id)));
          const arr = rows.map((r, k) => ({ ...r, id: Number(d) * DAY_ID_MULT + k + 1 }));
          st.put(arr, dayStoreKey(d));
          metaSt.put({ key: "seq_" + d, value: arr.length });
          written += arr.length;
        }
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error("Writing day buckets was aborted"));
      });
      doneDays += batch.length;
      say("Copied " + doneDays + " / " + digitsList.length + " days…");
    }

    say("Verifying and switching…");
    const final = await recTx("readwrite", (ctx) => {
      ctx.result = { ok: false, reason: "Unknown" };
      const newer = ctx.old.getAll(IDBKeyRange.lowerBound(lastId, true));
      newer.onsuccess = () => {
        const extra = (newer.result || []).map((r) => { const c = { ...r }; delete c.id; return c; });
        let sum = 0;
        const cur = ctx.days.openCursor();
        cur.onsuccess = () => {
          const c = cur.result;
          if (c) { sum += c.value.length; c.continue(); return; }
          if (sum !== written) {
            ctx.result = { ok: false, reason: "Verification failed: wrote " + written + " records but found " + sum + ". Nothing was switched." };
            return;
          }
          insertIntoDays(ctx, extra, (n) => {
            ctx.meta.put({ key: "layout", value: "perDay", convertedAt: Date.now(), rows: sum + n });
            ctx.result = { ok: true, rows: sum + n, days: digitsList.length, extra: n };
          });
        };
      };
    });
    return final;
  } finally {
    db.close();
  }
}

// After a successful conversion: free the old store. Refuses while perRecord.
async function deleteOldRecordsStore() {
  return recTx("readwrite", (ctx) => {
    ctx.result = false;
    if (!ctx.perDay) { ctx.fail(new Error("Not converted yet: the old store is still the active one.")); return; }
    ctx.old.clear();
    ctx.result = true;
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
