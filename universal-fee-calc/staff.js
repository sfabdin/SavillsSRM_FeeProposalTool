/* ============================================================
   SAVILLS SRM · RESOURCE / STAFFING MODULE — data store + engine
   ------------------------------------------------------------
   A SEPARATE localStorage store (savills-srm-staff-db:v1) holding the
   bandwidth-allocation matrix (person → project → month-range → %), a
   people roster with capacity, and Paylocity ACTUALS (hours logged per
   person × project × month). It answers three questions the fee tool
   can't yet, until every project is fully staffed:

     1. BANDWIDTH  — who is over/under-allocated, per calendar month
                     (point-in-time sum of % across live allocations).
     2. EXPECTED   — planned hours = capacity hrs × allocation %.
     3. ACTUAL     — hours logged in Paylocity, and the variance vs. expected.

   Deliberately kept apart from projects.json: this is interim planning +
   decision notes. Where a project name matches a fee-tool project we link
   across, so the two converge as proposals get built out.

   Nothing here is confidential (no rates); it rides alongside the rest of
   the offline/localStorage app and can later sync as its own Box file.
   ============================================================ */
(function () {
  'use strict';
  const KEY = 'savills-srm-staff-db:v1';
  const SCHEMA = 1;

  /* Working hours in a month at 100% capacity — per SA: assume 172 h/mo for
     Paylocity comparisons. User-tunable on the page. */
  const DEFAULT_MONTH_HOURS = 172;

  const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

  // ---------- id / name helpers ----------
  function slug(s) {
    return String(s || '').toLowerCase().replace(/\[new hire\]/g, 'newhire')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'x';
  }
  function isNewHireName(n) { return /\[new hire\]/i.test(n || ''); }
  function cleanName(n) { return String(n || '').replace(/\[new hire\]/ig, '').trim().replace(/\s+/g, ' '); }
  /* Known name changes — old name (normalized) → current name. Applied at seed,
     re-import, and match time so both names resolve to ONE person. */
  const NAME_ALIASES = { 'sarah alim': 'Sarah Abdin' };
  function canonicalName(n) { const c = cleanName(n); return NAME_ALIASES[c.toLowerCase()] || c; }
  function nkey(s) { return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim(); }
  /** Tolerant name match (surname fallback), mirrors the fee store. */
  /** Tolerant name match. Surname fallback is guarded: full names must also
      agree on the first initial ("Eno Chen" ≠ "Mandy Chen"), and a bare
      surname token only matches if it's reasonably distinctive (>4 chars),
      so "Chen" alone doesn't glue every Chen together. */
  function namesMatch(a, b) {
    const x = nkey(canonicalName(a)), y = nkey(canonicalName(b));
    if (!x || !y) return false;
    if (x === y) return true;
    const xp = x.split(' '), yp = y.split(' ');
    const xl = xp[xp.length - 1], yl = yp[yp.length - 1];
    if (xp.length > 1 && yp.length > 1) return xl === yl && xp[0][0] === yp[0][0];  // same surname + same first initial
    // one side is a single token: match against the other's surname only if distinctive
    return (xl === y || yl === x) && (xp.length === 1 ? x : y).length > 4;
  }
  /** Normalize a project name for cross-matching (drop spacing / punctuation). */
  function projKey(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ''); }

  // ---------- month helpers ----------
  function ymOf(d) { return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0'); }
  function ymLabel(ym) { const [y, m] = ym.split('-').map(Number); return MON[m - 1] + " '" + String(y).slice(2); }
  function ymAdd(ym, n) { let [y, m] = ym.split('-').map(Number); m += n; while (m > 12) { m -= 12; y++; } while (m < 1) { m += 12; y--; } return y + '-' + String(m).padStart(2, '0'); }
  function ymCmp(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
  function monthsBetween(a, b) { const out = []; let c = a; let g = 0; while (c <= b && g++ < 240) { out.push(c); c = ymAdd(c, 1); } return out; }
  function currentYM() { return ymOf(new Date()); }
  function isPastYM(ym) { return ym < currentYM(); }

  // ---------- store ----------
  function defaultDb() { return { schemaVersion: SCHEMA, people: {}, allocations: [], actuals: {}, mappings: { users: {}, projects: {} }, meta: { monthHours: DEFAULT_MONTH_HOURS } }; }

  /* Parsed-db cache — the engine calls readDb() thousands of times per render
     (per person × project × month); without this every call re-JSON.parses the
     whole store and the Compare tab freezes. All writes flow through writeDb /
     hydrateFromRemote in this module, which refresh the cache. */
  let _dbCache = null;

  function seedFromMatrix(db) {
    const seed = (typeof window !== 'undefined' && window.STAFF_SEED) || [];
    db.people = {}; db.allocations = [];
    const peopleSeen = {};
    seed.forEach(r => {
      const pid = slug(canonicalName(r.person) + (isNewHireName(r.person) ? ' newhire' : ''));
      if (!peopleSeen[pid]) {
        peopleSeen[pid] = true;
        db.people[pid] = {
          id: pid, name: canonicalName(r.person), isNewHire: isNewHireName(r.person),
          title: '', homeTeam: '', capacityPct: 100, active: true,
        };
      }
      db.allocations.push({
        id: 'al_' + Math.random().toString(36).slice(2, 9),
        personId: pid, project: r.proj, client: r.client,
        status: r.status || 'Active', type: r.type || 'Awarded',
        start: r.start, end: r.end, pct: +r.pct || 0, note: r.note || '',
      });
    });
    db.meta = db.meta || {}; db.meta.matrixImportedAt = new Date().toISOString();
    if (db.meta.monthHours == null) db.meta.monthHours = DEFAULT_MONTH_HOURS;
    return db;
  }

  function readDb() {
    if (_dbCache) return _dbCache;
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) { const db = seedFromMatrix(defaultDb()); writeDb(db); return db; }
      const p = JSON.parse(raw);
      if (!p.people || !p.allocations) return (_dbCache = seedFromMatrix(defaultDb()));
      if (!p.actuals) p.actuals = {};
      if (!p.mappings) p.mappings = { users: {}, projects: {} };
      if (!p.meta) p.meta = { monthHours: DEFAULT_MONTH_HOURS };
      if (p.meta.monthHours == null) p.meta.monthHours = DEFAULT_MONTH_HOURS;
      if (p.meta.monthHours === 160) p.meta.monthHours = DEFAULT_MONTH_HOURS;   // migrate old default → 172
      // apply known name changes to an existing store: display name + unify ids
      Object.values(p.people).forEach(per => { const c = NAME_ALIASES[nkey(per.name)]; if (c) per.name = c; });
      let remapped = false;
      Object.keys(NAME_ALIASES).forEach(oldName => {
        const oldId = slug(oldName), newId = slug(NAME_ALIASES[oldName]);
        if (oldId === newId || !p.people[oldId]) return;
        if (p.people[newId]) delete p.people[oldId];                       // merged already — drop dupe
        else { p.people[newId] = p.people[oldId]; p.people[newId].id = newId; delete p.people[oldId]; }
        p.allocations.forEach(a => { if (a.personId === oldId) a.personId = newId; });
        Object.keys(p.actuals).forEach(k => { if (k.startsWith(oldId + '|')) { p.actuals[newId + k.slice(oldId.length)] = (p.actuals[newId + k.slice(oldId.length)] || 0) + p.actuals[k]; delete p.actuals[k]; } });
        if (p.mappings && p.mappings.users) Object.keys(p.mappings.users).forEach(k => { if (p.mappings.users[k] === oldId) p.mappings.users[k] = newId; });
        remapped = true;
      });
      if (remapped) { try { localStorage.setItem(KEY, JSON.stringify(p)); } catch (e) {} }
      _dbCache = p;
      return p;
    } catch (e) { console.error('staff db read failed', e); return (_dbCache = seedFromMatrix(defaultDb())); }
  }
  /* Remote sync — staff.json in Box (same pattern as studio.json). attachRemote
     is wired by the page after boot; hydrate never re-triggers a push. */
  let _push = null;
  function attachRemote(fn) { _push = typeof fn === 'function' ? fn : null; }
  /* A bare setItem on a full browser throws, and inside boot that took the
     page down. Loud, and never fatal. */
  function safeSet(value) {
    try { localStorage.setItem(KEY, value); return true; }
    catch (e) {
      console.error('Local cache write failed for the staffing matrix (storage full?)', e);
      try { document.dispatchEvent(new CustomEvent('ufc:sync', { detail: { state: 'error', message: 'Browser storage is full — the staffing matrix could not be cached locally.', at: Date.now() } })); } catch (e2) {}
      return false;
    }
  }
  function hydrateFromRemote(db) {
    if (!db || !db.people || !db.allocations) return false;
    if (!db.actuals) db.actuals = {};
    if (!db.mappings) db.mappings = { users: {}, projects: {} };
    if (!db.deleted) db.deleted = {};
    if (!db.meta) db.meta = { monthHours: DEFAULT_MONTH_HOURS };
    db.schemaVersion = SCHEMA;
    safeSet(JSON.stringify(db));
    _dbCache = db;
    return true;
  }
  /* What changed since the stored copy, recorded on the records themselves
     so two browsers' copies can be merged row by row instead of whole-file:
       · an allocation or person that differs from the stored copy gets a
         fresh updatedAt (renames and bulk edits included, not only the
         single-row editor);
       · one that is gone gets a tombstone, so a merge with a copy that
         still has it does not bring it back;
       · actuals and lateness carry their own change stamps. */
  function stampChanges(db) {
    let prev = null;
    try { prev = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { prev = null; }
    const now = new Date().toISOString();
    db.deleted = db.deleted || {};
    if (!prev || !prev.allocations) return;
    const strip = (x) => { if (!x) return ''; const c = Object.assign({}, x); delete c.updatedAt; delete c.updatedBy; return JSON.stringify(c); };
    const before = {}; prev.allocations.forEach(a => { if (a && a.id) before[a.id] = a; });
    const kept = new Set();
    db.allocations.forEach(a => {
      if (!a || !a.id) return; kept.add(a.id);
      if (!before[a.id] || strip(before[a.id]) !== strip(a)) a.updatedAt = a.updatedAt && (!before[a.id] || a.updatedAt > (before[a.id].updatedAt || '')) ? a.updatedAt : now;
      if (db.deleted[a.id]) delete db.deleted[a.id];          // re-added on purpose
    });
    Object.keys(before).forEach(id => { if (!kept.has(id)) db.deleted[id] = now; });
    const pb = prev.people || {};
    Object.entries(db.people || {}).forEach(([id, per]) => {
      if (!per) return;
      if (!pb[id] || strip(pb[id]) !== strip(per)) per.updatedAt = now;
      if (db.deleted['person:' + id]) delete db.deleted['person:' + id];
    });
    Object.keys(pb).forEach(id => { if (!(db.people || {})[id]) db.deleted['person:' + id] = now; });
    db.meta = db.meta || {};
    if (JSON.stringify(prev.actuals || {}) !== JSON.stringify(db.actuals || {})) db.meta.actualsAt = now;
    if (JSON.stringify(prev.mappings || {}) !== JSON.stringify(db.mappings || {})) db.meta.mappingsAt = now;
    // Tombstones only need to outlive every browser's stale copy; keep 180 days.
    const cutoff = new Date(Date.now() - 180 * 86400000).toISOString();
    Object.keys(db.deleted).forEach(k => { if (db.deleted[k] < cutoff) delete db.deleted[k]; });
  }
  function writeDb(db) {
    db.schemaVersion = SCHEMA;
    db.meta = db.meta || {};
    try { stampChanges(db); } catch (e) { console.warn('staff change stamps failed', e); }
    db.meta.updatedAt = new Date().toISOString();
    bumpRev();
    try { const u = window.UFC_Store && window.UFC_Store.getCurrentUser && window.UFC_Store.getCurrentUser(); if (u && u.username) db.meta.updatedBy = u.username; } catch (e) {}
    safeSet(JSON.stringify(db));
    _dbCache = db;
    if (_push) { try { _push(db); } catch (e) { console.warn('staff push failed', e); } }
  }

  /* ---------- Box: take, merge, and what is still owed ----------
     staff.json used to be taken from Box WHOLESALE on every open and every
     refresh, so an edit that never reached Box (the tab closed inside the
     push's 1.2 s debounce, a failed push, a page with no push attached) was
     thrown away the next time anyone opened the matrix here. And a conflict
     on upload re-sent this browser's whole file over a teammate's.

     Now: a local write counter (never part of staff.json) records each
     edit, and a marker records the last one that landed in Box. A browser
     at the marker holds nothing Box lacks and takes Box's file wholesale;
     one with an unpushed edit MERGES record by record and pushes the result. */
  const PUSHED_KEY = 'srm_staff_pushed_v1', REV_KEY = 'srm_staff_rev_v1';
  function currentRev() { let r = 0; try { r = parseInt(localStorage.getItem(REV_KEY) || '0', 10) || 0; } catch (e) {} return r; }
  function bumpRev() { const r = currentRev() + 1; try { localStorage.setItem(REV_KEY, String(r)); } catch (e) {} return r; }
  function markPushed(rev) { try { if (rev == null) localStorage.removeItem(PUSHED_KEY); else localStorage.setItem(PUSHED_KEY, String(rev)); } catch (e) {} }
  /** A copy nobody has edited: the shipped seed, written on first open. */
  function isPristineSeed(db) {
    return !!(db && db.meta && db.meta.matrixImportedAt && !db.meta.matrixSource
      && !Object.keys(db.actuals || {}).length && !Object.keys(db.deleted || {}).length
      && !(db.allocations || []).some(a => a && a.updatedAt));
  }
  /** True when this browser's copy carries an edit that has not landed in Box. */
  function hasUnpushedEdits(db) {
    db = db || readDb();
    if (!db || !db.meta || !db.meta.updatedAt) return false;
    if (isPristineSeed(db)) return false;
    let pushed = null; try { pushed = localStorage.getItem(PUSHED_KEY); } catch (e) {}
    return pushed !== String(currentRev());
  }
  /** Take Box's staff.json: wholesale when nothing here is unpushed, merged
      otherwise. Returns 'replaced' | 'merged' | null (nothing usable came). */
  function adoptRemote(remote) {
    if (!remote || !remote.people || !remote.allocations) return null;
    if (hasUnpushedEdits()) { mergeFromRemote(remote); return 'merged'; }
    hydrateFromRemote(remote);
    markPushed(currentRev());
    return 'replaced';
  }
  /** Fold Box's copy into this browser's, record by record, and keep it. */
  function mergeFromRemote(remote) {
    const local = readDb();
    const merged = isPristineSeed(local) ? remote : mergeStaffDb(remote, local);
    hydrateFromRemote(merged);
    return merged;
  }
  /** Send the current copy through the push hook now. */
  function pushNow() { if (_push) { try { _push(readDb()); return true; } catch (e) { console.warn('staff push failed', e); } } return false; }

  /** Two copies of staff.json → one. Nothing either side added is dropped;
      for the same record the newer stamp wins; a deletion wins over any
      copy older than it. */
  function mergeStaffDb(remote, local) {
    if (!remote || !remote.allocations) return local;
    if (!local || !local.allocations) return remote;
    const out = defaultDb();
    const tombs = Object.assign({}, remote.deleted || {});
    Object.entries(local.deleted || {}).forEach(([id, ts]) => { if (!tombs[id] || ts > tombs[id]) tombs[id] = ts; });
    const pick = (r, l) => (!r ? l : !l ? r : ((l.updatedAt || '') >= (r.updatedAt || '') ? l : r));
    const alive = (x, key) => !tombs[key] || (x.updatedAt || '') > tombs[key];
    const byId = {};
    (remote.allocations || []).forEach(a => { if (a && a.id) byId[a.id] = a; });
    (local.allocations || []).forEach(a => { if (a && a.id) byId[a.id] = pick(byId[a.id], a); });
    out.allocations = Object.values(byId).filter(a => alive(a, a.id));
    out.people = {};
    new Set([...Object.keys(remote.people || {}), ...Object.keys(local.people || {})]).forEach(id => {
      const p = pick((remote.people || {})[id], (local.people || {})[id]);
      if (p && alive(p, 'person:' + id)) out.people[id] = p;
    });
    // A person still carrying an allocation is never dropped from the roster.
    out.allocations.forEach(a => { if (a.personId && !out.people[a.personId]) { const p = (local.people || {})[a.personId] || (remote.people || {})[a.personId]; if (p) out.people[a.personId] = p; } });
    out.deleted = tombs;
    const rm = remote.meta || {}, lm = local.meta || {};
    // Actuals come from one import, so they travel whole: the side that changed them last.
    out.actuals = Object.assign({}, ((lm.actualsAt || '') >= (rm.actualsAt || '') ? local.actuals : remote.actuals) || {});
    // Mappings: union per kind; where both sides set the same key, the side that changed mappings last.
    const rM = remote.mappings || {}, lM = local.mappings || {};
    const lFirst = (lm.mappingsAt || '') >= (rm.mappingsAt || '');
    out.mappings = {};
    new Set([...Object.keys(rM), ...Object.keys(lM)]).forEach(k => {
      const a = rM[k], b = lM[k];
      if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) out.mappings[k] = lFirst ? Object.assign({}, a, b) : Object.assign({}, b, a);
      else out.mappings[k] = (k in lM) ? (lFirst || !(k in rM) ? b : a) : a;
    });
    out.lateness = ((lm.latenessAt || '') >= (rm.latenessAt || '')) ? local.lateness : remote.lateness;
    if (out.lateness === undefined) delete out.lateness;
    const localNewer = (lm.updatedAt || '') >= (rm.updatedAt || '');
    out.meta = localNewer ? Object.assign({}, rm, lm) : Object.assign({}, lm, rm);
    ['actualsAt', 'mappingsAt', 'latenessAt'].forEach(k => { const v = [rm[k], lm[k]].filter(Boolean).sort().pop(); if (v) out.meta[k] = v; });
    const pl = (lm.actualsAt || '') >= (rm.actualsAt || '') ? lm : rm;
    ['paylocityImportedAt', 'paylocityMonths'].forEach(k => { if (k in pl) out.meta[k] = pl[k]; else delete out.meta[k]; });
    // Anything else: keep it, from the newer side.
    const newest = localNewer ? local : remote, other = localNewer ? remote : local;
    Object.keys(Object.assign({}, other, newest)).forEach(k => { if (!(k in out) && k !== 'schemaVersion') out[k] = (k in newest) ? newest[k] : other[k]; });
    out.schemaVersion = SCHEMA;
    return out;
  }

  /* Another tab saved the matrix: drop this tab's parsed copy so the next
     read takes theirs, instead of this tab writing its older copy back. */
  try { window.addEventListener('storage', (e) => { if (e && e.key === KEY) _dbCache = null; }); } catch (e) {}

  /** Wipe + re-seed from the (possibly refreshed) window.STAFF_SEED. Keeps
      actuals and roster capacity edits? — no: full matrix reset. Actuals kept. */
  function reseedMatrix() {
    const db = readDb();
    const keepActuals = db.actuals || {};
    const keepCaps = {}; Object.values(db.people).forEach(p => { keepCaps[p.id] = { capacityPct: p.capacityPct, title: p.title, homeTeam: p.homeTeam }; });
    const fresh = seedFromMatrix(defaultDb());
    fresh.actuals = keepActuals;
    Object.values(fresh.people).forEach(p => { if (keepCaps[p.id]) Object.assign(p, keepCaps[p.id]); });
    writeDb(fresh);
    return fresh;
  }

  function resetAll() { const db = seedFromMatrix(defaultDb()); writeDb(db); return db; }

  // ---------- roster ----------
  function listPeople() { return Object.values(readDb().people).sort((a, b) => a.name.localeCompare(b.name)); }
  function getPerson(id) { return readDb().people[id] || null; }
  function savePerson(person) {
    const db = readDb();
    if (!person.id) person.id = 'p_' + Math.random().toString(36).slice(2, 9);
    db.people[person.id] = Object.assign(db.people[person.id] || {}, person);
    writeDb(db); return db.people[person.id];
  }
  function setMonthHours(h) { const db = readDb(); db.meta.monthHours = +h || DEFAULT_MONTH_HOURS; writeDb(db); }
  function monthHours() { return readDb().meta.monthHours || DEFAULT_MONTH_HOURS; }

  // ---------- allocations ----------
  function listAllocations() { return readDb().allocations.slice(); }
  function saveAllocation(a) {
    const db = readDb();
    // ensure the person exists in the roster
    if (a.personId && !db.people[a.personId]) {
      db.people[a.personId] = { id: a.personId, name: a.personName || a.personId, isNewHire: false, title: '', homeTeam: '', capacityPct: 100, active: true };
    }
    a.updatedAt = new Date().toISOString();
    try { const u = window.UFC_Store && window.UFC_Store.getCurrentUser(); if (u && u.username) a.updatedBy = u.username; } catch (e) {}
    // Best-effort link to a real fee-tool Work Order (and its Client) so
    // downstream views (Profitability) can use a real FK instead of re-running
    // fuzzy name matching every render. Free-text project/client stay the
    // source of truth for the UI's autocomplete — this is a derived link,
    // re-resolved on every save so it tracks renames.
    const link = matchFeeProject(a.project, a.client);
    a.workOrderId = link ? link.id : null;
    a.clientId = (link && link.clientId) || null;
    if (!a.id) { a.id = 'al_' + Math.random().toString(36).slice(2, 9); db.allocations.push(a); }
    else { const i = db.allocations.findIndex(x => x.id === a.id); if (i >= 0) db.allocations[i] = a; else db.allocations.push(a); }
    writeDb(db); return a;
  }
  function deleteAllocation(id) { const db = readDb(); db.allocations = db.allocations.filter(x => x.id !== id); writeDb(db); }

  /** Create a person id for a typed name (reuse if a matching person exists). */
  function personIdForName(name) {
    const db = readDb();
    const hit = Object.values(db.people).find(p => namesMatch(p.name, name));
    return hit ? hit.id : slug(name);
  }

  // ---------- window / distinct ----------
  function distinctProjects() {
    const s = new Set(); readDb().allocations.forEach(a => a.project && s.add(a.project));
    return [...s].sort();
  }
  function distinctClients() {
    const s = new Set(); readDb().allocations.forEach(a => a.client && s.add(a.client));
    return [...s].sort();
  }
  /** The month span covered by all allocations, clamped to something sane. */
  function allocationWindow() {
    const al = readDb().allocations; let lo = null, hi = null;
    al.forEach(a => { if (a.start && (!lo || a.start < lo)) lo = a.start; if (a.end && (!hi || a.end > hi)) hi = a.end; });
    return { lo: lo || currentYM(), hi: hi || ymAdd(currentYM(), 11) };
  }
  /** A default 12-month display window starting this calendar year's Jan (or
      the allocation start, whichever is later) — the planning horizon. */
  function defaultWindow() {
    const now = new Date();
    const lo = now.getUTCFullYear() + '-01';
    return { lo, hi: ymAdd(lo, 11) };
  }

  // ---------- ENGINE: bandwidth / utilization ----------
  function allocActiveIn(a, ym) { return a.start && a.end ? (a.start <= ym && ym <= a.end) : (a.start ? a.start <= ym : false); }

  /** Total allocation % for a person in a given month (point-in-time). */
  function personLoad(personId, ym, opts) {
    const includePursuit = !opts || opts.includePursuit !== false;
    return readDb().allocations.reduce((s, a) => {
      if (a.personId !== personId) return s;
      if (!includePursuit && (a.status === 'Pursuit' || a.type === 'Opportunity')) return s;
      return s + (allocActiveIn(a, ym) ? (a.pct || 0) : 0);
    }, 0);
  }

  /** A person's allocations active in a month, with project/pct. */
  function personAllocationsIn(personId, ym) {
    return readDb().allocations.filter(a => a.personId === personId && allocActiveIn(a, ym));
  }

  /** Bandwidth grid: rows = people, each with per-month load %. `opts.months`
      = array of YYYY-MM. Returns [{person, byMonth:{ym:pct}, peak, avg}]. */
  function bandwidthGrid(months, opts) {
    const db = readDb();
    const rows = Object.values(db.people).map(person => {
      const byMonth = {}; let peak = 0, sum = 0, n = 0;
      months.forEach(ym => {
        const v = personLoad(person.id, ym, opts);
        byMonth[ym] = v; if (v > peak) peak = v; if (v > 0) { sum += v; n++; }
      });
      return { person, byMonth, peak, avg: n ? sum / n : 0, activeMonths: n };
    });
    return rows;
  }

  // ---------- ENGINE: project roll-up ----------
  /** Per-project: distinct people, FTE this month (Σpct/100), and the fee-tool
      project it links to (name match), if any. */
  function projectRollup(months, opts) {
    const db = readDb();
    const byProj = {};
    db.allocations.forEach(a => {
      const key = a.project || '—';
      const b = byProj[key] || (byProj[key] = { project: key, client: a.client || '', people: new Set(), status: a.status, type: a.type, byMonth: {}, allocs: [] });
      b.people.add(a.personId); b.allocs.push(a);
      if (a.client) b.client = a.client;
      months.forEach(ym => { if (allocActiveIn(a, ym)) b.byMonth[ym] = (b.byMonth[ym] || 0) + (a.pct || 0) / 100; });
    });
    return Object.values(byProj).map(b => {
      const feeProject = matchFeeProject(b.project, b.client);
      return {
        project: b.project, client: b.client, headcount: b.people.size,
        peakFte: Math.max(0, ...months.map(m => b.byMonth[m] || 0)),
        byMonth: b.byMonth, allocs: b.allocs,
        feeProject, workOrderId: feeProject ? feeProject.id : null, clientId: (feeProject && feeProject.clientId) || null,
      };
    }).sort((a, b) => a.project.localeCompare(b.project));
  }

  /** Best-effort match of a matrix project name to a fee-tool project. */
  let _feeIndex = null, _feeRecords = null;
  /** Fee-tool project records, parsed ONCE per page load — UFC_Store.getProject
      re-parses the whole projects.json every call, which froze the Compare tab. */
  function feeRecords() {
    if (_feeRecords) return _feeRecords;
    try { const S2 = window.UFC_Store; _feeRecords = (S2 && S2.listProjects) ? S2.listProjects() : []; } catch (e) { _feeRecords = []; }
    return _feeRecords;
  }
  function feeIndex() {
    if (_feeIndex) return _feeIndex;
    _feeIndex = feeRecords().map(p => {
      const name = (p.project && p.project.name) || '';
      const S2 = window.UFC_Store;
      const clientId = (p.project && p.project.clientId) || '';
      const clientEnt = (clientId && S2 && S2.clientById) ? S2.clientById(clientId) : null;
      const client = (clientEnt && clientEnt.name) || (p.project && p.project.client) || '';
      return { id: p.id, name, client, clientId, label: client ? client + ' — ' + name : name, key: projKey(name) };
    });
    return _feeIndex;
  }
  /** Token-based name similarity — the smart part of project mapping. Splits
      names into significant words (drops filler + punctuation + SF-id-ish
      tokens), scores overlap. "JPMC — 270 Park Relocation" ↔ "270P" style
      abbreviations get partial-prefix credit. */
  const STOP_WORDS = new Set(['the', 'of', 'and', 'a', 'an', 'for', 'to', 'at', 'in', 'on', 'llc', 'inc', 'corp', 'project', 'phase']);
  function nameTokens(s) {
    return String(s || '').toLowerCase().replace(/&/g, ' and ').split(/[^a-z0-9]+/)
      .filter(t => t && t.length > 1 && !STOP_WORDS.has(t) && !/^opp\d/.test(t));
  }
  function tokenScore(a, b) {
    const ta = nameTokens(a), tb = nameTokens(b);
    if (!ta.length || !tb.length) return 0;
    const [small, big] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
    let hit = 0;
    small.forEach(t => {
      if (big.includes(t)) { hit += 1; return; }
      // prefix credit: "270p" ~ "270", "reloc" ~ "relocation"
      if (big.some(bt => (bt.length >= 3 && t.startsWith(bt)) || (t.length >= 3 && bt.startsWith(t)))) hit += 0.75;
    });
    return hit / small.length;          // 1 = every significant word of the shorter name found
  }

  function matchFeeProject(name, client) {
    const k = projKey(name); if (!k) return null;
    // 0) saved manual link wins
    const feeMap = (readDb().mappings || {}).fee || {};
    const mapped = feeMap[nkey(name)];
    if (mapped) { const hit = feeIndex().find(p => p.id === mapped); if (hit) return { id: hit.id, name: hit.name, client: hit.client, clientId: hit.clientId, via: 'mapped' }; }
    const idx = feeIndex();
    // prefer same-client candidates when a client is given and names collide
    const byClient = (list) => {
      if (list.length < 2 || !client) return list[0];
      const cHit = list.find(p => p.client && tokenScore(client, p.client) >= 0.7);
      return cHit || list[0];
    };
    // 1) exact normalized name
    let hits = idx.filter(p => p.key === k);
    if (hits.length) { const h = byClient(hits); return { id: h.id, name: h.name, client: h.client, clientId: h.clientId, via: 'name' }; }
    // 2) containment (old behavior, kept for tight names)
    hits = idx.filter(p => p.key && (p.key.includes(k) || k.includes(p.key)) && Math.abs(p.key.length - k.length) < 8);
    if (hits.length) { const h = byClient(hits); return { id: h.id, name: h.name, client: h.client, clientId: h.clientId, via: 'name' }; }
    // 3) token scoring — best fee project sharing ≥70% of significant words
    let best = null, bestScore = 0;
    idx.forEach(p => { let s = tokenScore(name, p.name); if (client && p.client) s = s * 0.8 + tokenScore(client, p.client) * 0.2; if (s > bestScore) { bestScore = s; best = p; } });
    if (best && bestScore >= 0.7) return { id: best.id, name: best.name, client: best.client, clientId: best.clientId, via: 'tokens', score: Math.round(bestScore * 100) };
    return null;
  }

  /** Salesforce-ID index over fee-tool projects — Paylocity project names carry
      the SF ID, so it's the authoritative cross-system join. */
  let _sfIndex = null;
  function sfIndex() {
    if (_sfIndex) return _sfIndex;
    _sfIndex = [];
    try {
      feeRecords().forEach(p => {
        const sf = String((p.project && p.project.salesforceId) || '').trim().toLowerCase();
        if (sf.length >= 4) _sfIndex.push({ sf, id: p.id, name: (p.project && p.project.name) || '' });
      });
      _sfIndex.sort((a, b) => b.sf.length - a.sf.length);   // longest id first — avoids prefix collisions
    } catch (e) {}
    return _sfIndex;
  }
  /** Numeric/code tokens (383, 270p, fbg) distinguish sibling projects of the
      same client — "JPMC - 383M" vs "JPMC - 270P". If BOTH names carry such
      tokens and NONE overlap (even by prefix), they are different projects. */
  function codeTokens(s) { return nameTokens(s).filter(t => /\d/.test(t)); }
  function codesConflict(a, b) {
    const ca = codeTokens(a), cb = codeTokens(b);
    if (!ca.length || !cb.length) return false;
    return !ca.some(t => cb.some(u => t === u || t.startsWith(u) || u.startsWith(t)));
  }

  /** Resolve a Paylocity project name → matrix project name. Order:
      1. saved mapping (handled by caller); 2. exact normalized name;
      3. Salesforce ID; 4. containment — only when UNAMBIGUOUS (exactly one
      candidate) and no code conflict; 5. token score ≥ 0.7 with a clear
      margin over the runner-up and no code conflict. Ambiguity → null, so
      the row surfaces as unmatched instead of landing on a sibling project. */
  function resolvePaylocityProject(raw) {
    const k = projKey(raw); if (!k) return null;
    const all = distinctProjects();
    let hit = all.find(pn => projKey(pn) === k);
    if (hit) return { name: hit, via: 'name' };
    const rawL = String(raw).toLowerCase();
    const sf = sfIndex().find(e => rawL.includes(e.sf) || k.includes(projKey(e.sf)));
    if (sf) {
      const fk = projKey(sf.name);
      const viaMatrix = all.find(pn => projKey(pn) === fk)
        || all.find(pn => (projKey(pn).includes(fk) || fk.includes(projKey(pn))) && Math.abs(projKey(pn).length - fk.length) < 8);
      return { name: viaMatrix || sf.name, via: 'salesforce' };
    }
    const contain = all.filter(pn => (projKey(pn).includes(k) || k.includes(projKey(pn))) && Math.abs(projKey(pn).length - k.length) < 8 && !codesConflict(raw, pn));
    if (contain.length === 1) return { name: contain[0], via: 'fuzzy' };
    // token scoring — best + margin, codes must not conflict
    const scored = all.filter(pn => !codesConflict(raw, pn)).map(pn => ({ pn, s: tokenScore(raw, pn) })).sort((x, y) => y.s - x.s);
    if (scored.length && scored[0].s >= 0.7 && (scored.length < 2 || scored[0].s - scored[1].s >= 0.15)) return { name: scored[0].pn, via: 'tokens' };
    return null;
  }

  /** Fee-tool projects for pickers: [{id, name, client, label}] — label is
      "Client — Project" because project names collide across clients. */
  function listFeeProjects() { return feeIndex().map(p => ({ id: p.id, name: p.name, client: p.client, label: p.label })).sort((a, b) => a.label.localeCompare(b.label)); }

  // ---------- ENGINE: expected vs actual ----------
  function capacityHours(person) { return monthHours() * ((person && person.capacityPct != null ? person.capacityPct : 100) / 100); }

  /** Expected hours for a person on a project in a month = capacity × alloc%. */
  function expectedHours(personId, project, ym) {
    const db = readDb(); const person = db.people[personId];
    const cap = capacityHours(person);
    return db.allocations.reduce((s, a) => {
      if (a.personId !== personId || a.project !== project) return s;
      return s + (allocActiveIn(a, ym) ? cap * (a.pct || 0) / 100 : 0);
    }, 0);
  }

  function actualKey(personId, project, ym) { return personId + '|' + project + '|' + ym; }
  function actualHours(personId, project, ym) { return readDb().actuals[actualKey(personId, project, ym)] || 0; }

  /** Full expected-vs-actual matrix over `months`, grouped by project then
      person. Rows carry expected + actual + variance per month and totals. */
  function varianceMatrix(months, opts) {
    const db = readDb();
    const wantProject = opts && opts.project;
    const wantPerson = opts && opts.person;
    // gather (person, project) pairs that have either an allocation or an actual in-window
    const pairs = {};
    db.allocations.forEach(a => {
      if (wantProject && a.project !== wantProject) return;
      if (wantPerson && a.personId !== wantPerson) return;
      if (!months.some(m => allocActiveIn(a, m))) return;
      pairs[a.personId + '|' + a.project] = { personId: a.personId, project: a.project, client: a.client };
    });
    Object.keys(db.actuals).forEach(k => {
      const [personId, project, ym] = k.split('|');
      if (!months.includes(ym)) return;
      if (wantProject && project !== wantProject) return;
      if (wantPerson && personId !== wantPerson) return;
      const pk = personId + '|' + project;
      if (!pairs[pk]) pairs[pk] = { personId, project, client: '' };
    });
    const rows = Object.values(pairs).map(pr => {
      const person = db.people[pr.personId] || { id: pr.personId, name: pr.personId };
      const byMonth = {}; let eTot = 0, aTot = 0;
      months.forEach(ym => {
        const e = expectedHours(pr.personId, pr.project, ym);
        const a = actualHours(pr.personId, pr.project, ym);
        byMonth[ym] = { e, a, v: a - e };
        eTot += e; aTot += a;
      });
      return { person, project: pr.project, client: pr.client, byMonth, expected: eTot, actual: aTot, variance: aTot - eTot };
    });
    return rows.sort((a, b) => a.project.localeCompare(b.project) || a.person.name.localeCompare(b.person.name));
  }

  function hasActuals() { return Object.keys(readDb().actuals).length > 0; }

  /** Planned hours per month from the MATCHED fee-tool project's staffing
      (roles × FTE × hrsPerMo) — the "once proposals are built out" baseline the
      matrix converges to. Returns null when the project isn't in the fee tool
      or carries no staffing. { byMonth:{ym:hrs}, total, feeProject } */
  function feePlanHours(projectName, months) {
    const cp = contractPlan(projectName, months);
    return cp ? { byMonth: cp.byMonth, total: cp.total, feeProject: cp.feeProject } : null;
  }

  /** CONTRACT plan — the fee-tool staffing for a window, with a per-TITLE
      breakdown (contract knows titles + allocations, not names). Rate-free.
      { byMonth:{ym:hrs}, total, roles:[{title, fteMonths, hours}], feeProject } */
  function contractPlan(projectName, months, client) {
    const link = matchFeeProject(projectName, client);
    if (!link) return null;
    const S2 = window.UFC_Store;
    const p = feeRecords().find(x => x.id === link.id);
    if (!p || !p.roles || !p.roles.length || !p.timeline) return null;
    const hrs = (p.assumptions && p.assumptions.hrsPerMo) || 173.33;
    const byPhase = S2.computeMonthsByPhase(p);
    const phaseOf = {};
    (p.phases || []).forEach(ph => (byPhase[ph.id] || []).forEach(m => { phaseOf[m.year + '-' + m.month] = ph.id; }));
    const inWin = new Set(months);
    const cat = (typeof window !== 'undefined') && window.RATES_CATALOG;
    const titleOf = (r) => {
      const t = cat && cat.titles && cat.titles.find(x => x.id === r.titleId);
      return (r.projectRole || '').trim() || (t && (t.name || t.label)) || r.titleId || 'Role';
    };
    const byMonth = {}; const roleAgg = {}; let total = 0, any = false;
    S2.enumerateMonths(p.timeline).forEach(m => {
      const ym = m.year + '-' + String(m.month).padStart(2, '0');
      if (!inWin.has(ym)) return;
      const mk = m.year + '-' + m.month;              // fee tool keys are non-padded
      p.roles.forEach(r => {
        const fte = ((r.fteMonthly && r.fteMonthly[mk] != null) ? r.fteMonthly[mk] : ((r.fte && r.fte[phaseOf[mk]]) || 0)) / 100;
        if (!fte) return;
        const h = fte * hrs;
        byMonth[ym] = (byMonth[ym] || 0) + h;
        const tl = titleOf(r);
        const ra = roleAgg[tl] || (roleAgg[tl] = { title: tl, fteMonths: 0, hours: 0 });
        ra.fteMonths += fte; ra.hours += h;
        total += h; any = true;
      });
    });
    if (!any) return null;
    const roles = Object.values(roleAgg).map(r => ({ title: r.title, fteMonths: Math.round(r.fteMonths * 100) / 100, hours: Math.round(r.hours * 10) / 10 })).sort((a, b) => b.hours - a.hours);
    // billed fee $ by month (net of discounts/locks) — powers the dollars view
    let feeByMonth = null, feeTotal = 0;
    if (cat && cat.hydrated) {
      try {
        const series = S2.monthlySeries(p, cat) || [];
        if (series.length) { feeByMonth = {}; series.forEach(m => { const ym = m.year + '-' + String(m.month).padStart(2, '0'); if (inWin.has(ym)) { feeByMonth[ym] = (feeByMonth[ym] || 0) + m.amount; feeTotal += m.amount; } }); }
      } catch (e) {}
    }
    return { byMonth, total: Math.round(total * 10) / 10, roles, feeProject: link, feeByMonth, feeTotal: Math.round(feeTotal) };
  }

  function actualsMeta() { const m = readDb().meta || {}; return { importedAt: m.paylocityImportedAt, rows: Object.keys(readDb().actuals).length, months: m.paylocityMonths || [] }; }

  // ---------- Paylocity import ----------
  /** Parse a CSV string into rows of objects keyed by header. Handles quoted
      fields with commas + escaped quotes. */
  function parseCsv(text) {
    const rows = []; let row = [], field = '', inQ = false;
    text = text.replace(/^\uFEFF/, '');
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inQ) {
        if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
        else field += c;
      } else {
        if (c === '"') inQ = true;
        else if (c === ',') { row.push(field); field = ''; }
        else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(field); if (row.some(x => x !== '')) rows.push(row); row = []; field = ''; }
        else field += c;
      }
    }
    if (field !== '' || row.length) { row.push(field); if (row.some(x => x !== '')) rows.push(row); }
    if (!rows.length) return [];
    const header = rows[0].map(h => h.trim());
    return rows.slice(1).map(r => { const o = {}; header.forEach((h, i) => o[h] = (r[i] || '').trim()); return o; });
  }

  function findCol(obj, candidates) {
    const keys = Object.keys(obj);
    for (const cand of candidates) {
      const k = keys.find(k => k.toLowerCase().replace(/[^a-z0-9]/g, '') === cand);
      if (k) return k;
    }
    for (const cand of candidates) {
      const k = keys.find(k => k.toLowerCase().replace(/[^a-z0-9]/g, '').includes(cand));
      if (k) return k;
    }
    return null;
  }

  /** Convert a Paylocity duration to decimal hours. Accepts "8.50", "8:30:00",
      "08:30" or a decimal string. */
  function toHours(v) {
    if (v == null || v === '') return 0;
    const s = String(v).trim();
    if (/^\d+:\d{2}(:\d{2})?$/.test(s)) { const p = s.split(':').map(Number); return p[0] + p[1] / 60 + (p[2] || 0) / 3600; }
    const n = parseFloat(s.replace(/[^0-9.\-]/g, ''));
    return isNaN(n) ? 0 : n;
  }

  /** Parse a date-ish string → YYYY-MM (Paylocity uses MM/DD/YYYY or YYYY-MM-DD). */
  function toYm(v, fallback) {
    if (!v) return fallback || null;
    const s = String(v).trim();
    let m;
    if ((m = s.match(/^(\d{4})-(\d{2})/))) return m[1] + '-' + m[2];
    if ((m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/))) return m[3] + '-' + String(+m[1]).padStart(2, '0');
    if ((m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2})\b/))) return '20' + m[3] + '-' + String(+m[1]).padStart(2, '0');
    const d = new Date(s); if (!isNaN(d)) return ymOf(d);
    return fallback || null;
  }

  /** Dry-run a Paylocity CSV → aggregated {person, project, ym, hours} plus a
      match report (which users/projects resolve to the roster/matrix). Does NOT
      write. `defaultMonth` buckets rows with no parseable date. */
  function analyzePaylocity(text, defaultMonth) {
    const rows = parseCsv(text);
    if (!rows.length) return { error: 'No rows found in the file.' };
    const sample = rows[0];
    const cUser = findCol(sample, ['user', 'username', 'member', 'name']);
    const cEmail = findCol(sample, ['email', 'useremail']);
    const cProject = findCol(sample, ['project']);
    const cDurDec = findCol(sample, ['timeh', 'timedecimal', 'durationdecimal', 'durationh', 'durationhours', 'timehours', 'timeh']);
    const cDur = cDurDec || findCol(sample, ['duration', 'time']);
    const cDate = findCol(sample, ['startdate', 'date', 'day']);
    const cTitle = findCol(sample, ['jobtitle', 'title', 'position']);
    const titles = {};
    if (!cProject) return { error: 'Could not find a "Project" column. Export a Paylocity Detailed or Summary report as CSV.' };
    if (!cDur) return { error: 'Could not find a duration/time column. Include "Duration (decimal)" or "Time (h)" in the export.' };

    const agg = {}; // key personId|project|ym -> hours
    const unmatchedUsers = {}, unmatchedProjects = {}, monthsSeen = new Set();
    const matchDetail = {};   // paylocity name -> {to, via, hours}
    const db = readDb();
    let totalHours = 0, rowCount = 0, sfHits = 0;
    rows.forEach(r => {
      const uname = cUser ? r[cUser] : (cEmail ? r[cEmail] : '');
      const proj = r[cProject]; if (!proj) return;
      const hrs = toHours(r[cDur]); if (!hrs) return;
      const ym = toYm(cDate ? r[cDate] : '', defaultMonth); if (!ym) return;
      // saved mappings first — '__ignore__' drops the row (e.g. non-delivery staff)
      const maps = db.mappings || { users: {}, projects: {} };
      const uMap = maps.users[nkey(uname)];
      const pMap = maps.projects[nkey(proj)];
      if (uMap === '__ignore__' || pMap === '__ignore__') return;
      monthsSeen.add(ym);
      // match person: saved mapping → name match (exclusions block the fuzzy path)
      let person = (uMap && db.people[uMap]) ? db.people[uMap] : Object.values(db.people).find(p => namesMatch(p.name, uname) && !((maps.userX || {})[nkey(uname)] || []).includes(p.id));
      const personId = person ? person.id : ('unmatched:' + nkey(uname));
      if (!person) unmatchedUsers[uname] = (unmatchedUsers[uname] || 0) + hrs;
      if (person && cTitle && r[cTitle] && !titles[personId]) titles[personId] = String(r[cTitle]).trim();
      // match project: saved mapping → exact name → Salesforce ID → fuzzy
      let projName, via = null;
      if (pMap) { projName = pMap; via = 'mapped'; }
      else { const res = resolvePaylocityProject(proj); projName = res ? res.name : proj; via = res && res.via; }
      if (via === 'salesforce') sfHits++;
      if (!via) unmatchedProjects[proj] = (unmatchedProjects[proj] || 0) + hrs;
      // audit trail: where every Paylocity project's hours landed
      const md = matchDetail[proj] || (matchDetail[proj] = { to: projName, via: via || 'unmatched', hours: 0 });
      md.hours += hrs;
      const key = actualKey(personId, projName, ym);
      agg[key] = (agg[key] || 0) + hrs;
      totalHours += hrs; rowCount++;
    });
    return {
      ok: true, agg, totalHours: Math.round(totalHours * 10) / 10, rowCount, sfHits, titles,
      matchDetail: Object.entries(matchDetail).map(([from, d]) => ({ from, to: d.to, via: d.via, hours: Math.round(d.hours * 10) / 10 })).sort((a, b) => b.hours - a.hours),
      months: [...monthsSeen].sort(),
      matchedUsers: Object.keys(db.people).length,
      unmatchedUsers: Object.entries(unmatchedUsers).map(([k, v]) => ({ name: k, hours: Math.round(v * 10) / 10 })).sort((a, b) => b.hours - a.hours),
      unmatchedProjects: Object.entries(unmatchedProjects).map(([k, v]) => ({ name: k, hours: Math.round(v * 10) / 10 })).sort((a, b) => b.hours - a.hours),
      cols: { user: cUser || cEmail, project: cProject, duration: cDur, date: cDate },
    };
  }

  /** Commit an analyzed Paylocity report. mode 'replace' clears actuals for the
      report's months first (re-import a period cleanly); 'merge' adds. Drops
      rows whose person didn't match the roster (they carry no capacity). */
  function commitPaylocity(report, mode) {
    if (!report || !report.ok) return null;
    const db = readDb();
    if (mode === 'replace') {
      const set = new Set(report.months);
      Object.keys(db.actuals).forEach(k => { const ym = k.split('|')[2]; if (set.has(ym)) delete db.actuals[k]; });
    }
    let written = 0, skipped = 0;
    Object.entries(report.agg).forEach(([k, hrs]) => {
      if (k.startsWith('unmatched:')) { skipped++; return; }
      db.actuals[k] = Math.round((mode === 'merge' ? (db.actuals[k] || 0) : 0) + hrs * 10) / 10;
      written++;
    });
    db.meta.paylocityImportedAt = new Date().toISOString();
    db.meta.paylocityMonths = [...new Set([...(db.meta.paylocityMonths || []), ...report.months])].sort();
    // Paylocity carries the job title — fill roster titles that are still blank.
    Object.entries(report.titles || {}).forEach(([pid, t]) => { if (db.people[pid] && !db.people[pid].title) db.people[pid].title = t; });
    writeDb(db);
    return { written, skipped };
  }

  function clearActuals() { const db = readDb(); db.actuals = {}; delete db.meta.paylocityImportedAt; delete db.meta.paylocityMonths; writeDb(db); }

  /* ---------- entry-lateness stats (from /api/paylocity?lateness=1) ---------- */
  function setLateness(rows) { const db = readDb(); db.lateness = rows; db.meta.latenessAt = new Date().toISOString(); writeDb(db); }
  /** PROFITABILITY MATRIX — the whole revenue projection (same math and
      row set as Revenue Projections) with Paylocity burn (hours × cost rate)
      laid against it by month. Fee projects with no hours still show;
      matrix/Paylocity projects with hours but no fee link show as $0-revenue
      rows. Ratings 5–7 grey out downstream, like Projections. */
  function profitability(monthsList) {
    const db = readDb(); const inWin = new Set(monthsList);
    const S2 = window.UFC_Store; const cat = (typeof window !== 'undefined') && window.RATES_CATALOG;
    if (!S2 || !cat || !cat.hydrated) return { ok: false, why: 'rates' };
    // ---- burned $ per MATRIX project → resolved onto fee-project ids where linked ----
    const burnByFee = {}; const burnLoose = {}; const noRate = new Set();
    const overhead = { byMonth: {}, hours: 0, cost: 0, ppl: {}, byProj: {} };   // macro / non-billable — real staff cost outside any fee
    Object.entries(db.actuals || {}).forEach(([k, h]) => {
      const i1 = k.indexOf('|'), i2 = k.lastIndexOf('|');
      const pid = k.slice(0, i1), proj = k.slice(i1 + 1, i2), ym = k.slice(i2 + 1);
      if (!inWin.has(ym)) return;
      const person = db.people[pid];
      const rate = person ? costRateForPerson(person, ym) : null;
      if (!rate) { noRate.add(person ? (person.name + (person.title ? ' — ' + person.title : ' — no title')) : pid.replace(/^unmatched:/, '')); return; }
      if (isMacroProject(proj)) {
        overhead.byMonth[ym] = (overhead.byMonth[ym] || 0) + h * rate;
        overhead.hours += h; overhead.cost += h * rate;
        overhead.byProj[proj] = (overhead.byProj[proj] || 0) + h * rate;
        const op = overhead.ppl[pid] || (overhead.ppl[pid] = { name: person.name, title: person.title || '', rate, hours: 0, cost: 0, byMonth: {} });
        op.hours += h; op.cost += h * rate;
        const om = op.byMonth[ym] || (op.byMonth[ym] = { hours: 0, cost: 0 });
        om.hours += h; om.cost += h * rate;
        return;
      }
      const link = matchFeeProject(proj, '');
      const bucket = link ? (burnByFee[link.id] = burnByFee[link.id] || { byMonth: {}, hours: 0, cost: 0, ppl: {}, srcNames: new Set() })
                          : (burnLoose[proj] = burnLoose[proj] || { byMonth: {}, hours: 0, cost: 0, ppl: {}, srcNames: new Set([proj]) });
      if (link) bucket.srcNames.add(proj);
      bucket.byMonth[ym] = (bucket.byMonth[ym] || 0) + h * rate;
      bucket.hours += h; bucket.cost += h * rate;
      const pp = bucket.ppl[pid] || (bucket.ppl[pid] = { name: person.name, title: person.title || '', rate, hours: 0, cost: 0, byMonth: {} });
      pp.hours += h; pp.cost += h * rate;
      const pm = pp.byMonth[ym] || (pp.byMonth[ym] = { hours: 0, cost: 0 });
      pm.hours += h; pm.cost += h * rate;
    });
    // ---- revenue rows: SAME set + math as Revenue Projections ----
    const parents = (S2.listProjects() || []).filter(p => !(S2.isChangeOrder && S2.isChangeOrder(p)));
    const projects = S2.visibleProjects ? S2.visibleProjects(parents) : parents;
    const rows = [];
    projects.forEach(p => {
      const rating = S2.ratingFor ? S2.ratingFor(p) : 5;
      const revByMonth = {}; let revTotal = 0;
      const add = (ym, amt) => { if (inWin.has(ym)) { revByMonth[ym] = (revByMonth[ym] || 0) + amt; revTotal += amt; } };
      try {
        const fin = p.financials;
        if (fin && !fin.stale && Array.isArray(fin.byMonth) && fin.byMonth.length) {
          fin.byMonth.forEach(s => add(s.ym, (s.invoice != null) ? s.invoice : s.net));
        } else {
          const fs0 = (p.assumptions && p.assumptions.feeShare) || {};
          const pct0 = fs0.enabled ? (parseFloat(fs0.pct) || 0) / 100 : 0;
          (S2.monthlySeries(p, cat) || []).forEach(m => add(m.year + '-' + String(m.month).padStart(2, '0'), fs0.mode === 'ontop' ? m.amount * (1 + pct0) : m.amount));
        }
        (S2.approvedChangeOrders ? S2.approvedChangeOrders(p.id) : []).forEach(co => {
          try { S2.changeOrderDelta(co).byMonth.forEach(x => add(x.ym, x.net)); } catch (e) {}
        });
      } catch (e) {}
      const b = burnByFee[p.id];
      if (!revTotal && !b) return;                       // nothing in-window on either axis
      const clientEnt = (p.project && p.project.clientId) ? S2.clientById(p.project.clientId) : null;
      rows.push({
        key: 'fee:' + p.id, feeId: p.id, project: (p.project && p.project.name) || p.name || '(unnamed)',
        client: (clientEnt && clientEnt.name) || (p.project && p.project.client) || p.client || '',
        clientId: (p.project && p.project.clientId) || null, rating,
        included: rating >= 1 && rating <= 4, booked: rating === 1,
        revByMonth, revTotal: Math.round(revTotal),
        costByMonth: b ? b.byMonth : {}, cost: Math.round(b ? b.cost : 0), hours: b ? Math.round(b.hours * 10) / 10 : 0,
        ppl: b ? Object.values(b.ppl).sort((x, y) => y.cost - x.cost) : [],
        srcNames: b ? [...b.srcNames] : [],
      });
    });
    // ---- hours burning with NO fee link → $0-revenue rows ----
    Object.entries(burnLoose).forEach(([proj, b]) => {
      rows.push({ key: 'loose:' + proj, feeId: null, project: proj, client: '', rating: null, included: false, booked: false, revByMonth: {}, revTotal: 0, costByMonth: b.byMonth, cost: Math.round(b.cost), hours: Math.round(b.hours * 10) / 10, ppl: Object.values(b.ppl).sort((x, y) => y.cost - x.cost), srcNames: [proj], noLink: true });
    });
    rows.sort((a, b) => (a.rating || 9) - (b.rating || 9) || b.revTotal - a.revTotal || b.cost - a.cost);
    overhead.ppl = Object.values(overhead.ppl).sort((x, y) => y.cost - x.cost);
    return { ok: true, rows, overhead, noRate: [...noRate], hasActuals: hasActuals() };
  }

  function getLateness() { const db = readDb(); return { rows: db.lateness || [], at: db.meta.latenessAt }; }

  /** Apply Paylocity job titles to the roster (Paylocity is the source of truth
      for titles). users: [{name, title}] from /api/paylocity?list=users&titles=1.
      Uses saved people-mappings first, then tolerant name match. */
  function applyPaylocityTitles(users) {
    const db = readDb(); const maps = (db.mappings && db.mappings.users) || {};
    let set = 0;
    (users || []).forEach(u => {
      const t = (u.title || '').trim(); if (!t) return;
      let person = null;
      const mapped = maps[nkey(u.name)];
      if (mapped && db.people[mapped]) person = db.people[mapped];
      if (!person) person = Object.values(db.people).find(p => namesMatch(p.name, u.name));
      if (person && person.title !== t) { person.title = t; set++; }
    });
    if (set) writeDb(db);
    return set;
  }

  /* ---------- dollars: internal cost rates by title ----------
     A person's job title (captured from Paylocity) maps to a rate family + tier
     via the catalog's staff-title map; the tier's costFloor is the internal
     cost rate. Rates exist only post-login (rates.json), never stored here. */
  function titleFamily(title) {
    const cat = (typeof window !== 'undefined') && window.RATES_CATALOG;
    if (!cat || !title) return null;
    const t = String(title).trim().toLowerCase(); if (!t) return null;
    // saved manual mapping (Mapping tab) wins — shared via staff.json
    const db = readDb();
    const saved = db.mappings && db.mappings.titles && db.mappings.titles[t];
    if (saved) return { titleId: saved.titleId, tierId: saved.tierId };
    const map = cat.staffTitleMap || [];
    let hit = map.find(m => m.staffTitle.toLowerCase() === t);
    if (!hit) hit = map.find(m => t.includes(m.staffTitle.toLowerCase()));
    if (!hit) hit = map.find(m => m.staffTitle.toLowerCase().includes(t));
    if (hit) return { titleId: hit.titleId, tierId: hit.tierId };
    const byName = (cat.titles || []).find(x => (x.name || '').toLowerCase() === t);
    return byName ? { titleId: byName.id, tierId: 'mid' } : null;
  }
  function costRateForTitle(title) {
    const cat = (typeof window !== 'undefined') && window.RATES_CATALOG;
    if (!cat || !cat.hydrated) return null;
    const fam = titleFamily(title); if (!fam) return null;
    const fx = (cat.titles || []).find(x => x.id === fam.titleId); if (!fx) return null;
    const tier = (fx.tiers || []).find(t => t.id === fam.tierId) || (fx.tiers || [])[1];
    return (tier && tier.costFloor) || null;
  }
  function personCostRate(person) { return person ? costRateForTitle(person.title) : null; }

  /* ---------- dollars: real payroll cost (future-ready, not populated yet) ----------
     No Paylocity API is wired up yet — actuals import (analyzePaylocity, below)
     only carries hours + job title, never compensation. This is the plug-in
     point for when real pay-rate data becomes available (API or a richer CSV
     export): a per-person rate HISTORY (comp changes over time, so historical
     actuals cost at the rate in effect then), each entry optionally carrying a
     burden/loading multiplier for a fully-loaded cost instead of gross wages.
       person.payRates = [{ effectiveDate: 'YYYY-MM-DD', rate, burdenMultiplier }]
     Shape is provisional — revisit once a real export/API contract exists. */
  function costRateForPerson(person, ym) {
    if (!person) return null;
    const history = Array.isArray(person.payRates) ? person.payRates : [];
    if (history.length) {
      const cutoff = ym ? ym + '-28' : null;   // ym is 'YYYY-MM'; compare against month-end
      const eligible = history.filter(r => !cutoff || !r.effectiveDate || r.effectiveDate <= cutoff)
        .sort((a, b) => (b.effectiveDate || '').localeCompare(a.effectiveDate || ''));
      const current = eligible[0] || history[0];
      if (current && isFinite(parseFloat(current.rate))) {
        return parseFloat(current.rate) * (parseFloat(current.burdenMultiplier) || 1);
      }
    }
    // No real pay-rate on file yet — fall back to the rate-card floor proxy.
    return costRateForTitle(person.title);
  }

  /* ---------- macro / non-client time ----------
     "SRM", "Macro" — General Non-Billable Work, Business Development: hours
     worked that are not attributed to a client. */
  const MACRO_RX = /\bmacro\b|non-?billable|business\s*development|^\s*ppm\b/i;
  function isMacroProject(name) { return MACRO_RX.test(String(name || '')); }
  function macroHours(monthsList) {
    const db = readDb(); const inWin = new Set(monthsList); const per = {};
    Object.entries(db.actuals || {}).forEach(([k, h]) => {
      const i1 = k.indexOf('|'), i2 = k.lastIndexOf('|');
      const pid = k.slice(0, i1), proj = k.slice(i1 + 1, i2), ym = k.slice(i2 + 1);
      if (!inWin.has(ym)) return;
      const rec = per[pid] || (per[pid] = { person: db.people[pid] || { id: pid, name: pid.replace(/^unmatched:/, '') }, hours: 0, total: 0, byProj: {} });
      rec.total += h;
      if (!isMacroProject(proj)) return;
      rec.hours += h; rec.byProj[proj] = (rec.byProj[proj] || 0) + h;
    });
    return Object.values(per).filter(r => r.hours > 0).map(r => ({ ...r, pct: r.total ? r.hours / r.total : 0 })).sort((a, b) => b.hours - a.hours);
  }

  /* ---------- saved Paylocity → roster mappings (map once, keeps forever;
     lives in staff.json so the whole team shares it) ---------- */
  function getMappings() { const db = readDb(); return db.mappings || { users: {}, projects: {} }; }
  /** Pin a roster/Paylocity job title to a rate-grid family + tier. Shared via
      staff.json. Pass null titleId to unpin. */
  function setTitleMapping(title, titleId, tierId) {
    const db = readDb(); db.mappings = db.mappings || { users: {}, projects: {} };
    db.mappings.titles = db.mappings.titles || {};
    const k = String(title || '').trim().toLowerCase(); if (!k) return;
    if (titleId) db.mappings.titles[k] = { titleId, tierId: tierId || 'mid' };
    else delete db.mappings.titles[k];
    writeDb(db);
  }

  function setUserMapping(paylocityName, personId) {
    const db = readDb(); db.mappings = db.mappings || { users: {}, projects: {} };
    if (personId) db.mappings.users[nkey(paylocityName)] = personId; else delete db.mappings.users[nkey(paylocityName)];
    writeDb(db);
  }
  /** Explicit "this Paylocity user is NOT this person" — blocks the fuzzy match. */
  function setUserExclusion(paylocityName, personId, on) {
    const db = readDb(); db.mappings = db.mappings || { users: {}, projects: {} };
    db.mappings.userX = db.mappings.userX || {};
    const k = nkey(paylocityName);
    const list = db.mappings.userX[k] || [];
    db.mappings.userX[k] = on ? [...new Set([...list, personId])] : list.filter(x => x !== personId);
    if (!db.mappings.userX[k].length) delete db.mappings.userX[k];
    writeDb(db);
  }
  function userExcluded(paylocityName, personId) {
    const x = (readDb().mappings || {}).userX || {};
    return (x[nkey(paylocityName)] || []).includes(personId);
  }
  function setProjectMapping(paylocityName, matrixProject) {
    const db = readDb(); db.mappings = db.mappings || { users: {}, projects: {} };
    if (matrixProject) db.mappings.projects[nkey(paylocityName)] = matrixProject; else delete db.mappings.projects[nkey(paylocityName)];
    // migrate actuals already committed under the Paylocity-side name so plan and
    // actual land on ONE row immediately (no re-import needed). '__ignore__'
    // drops those hours.
    if (matrixProject) {
      Object.keys(db.actuals).forEach(k => {
        const parts = k.split('|');
        if (nkey(parts[1]) !== nkey(paylocityName) || parts[1] === matrixProject) return;
        if (matrixProject === '__ignore__') { delete db.actuals[k]; return; }
        const nk2 = parts[0] + '|' + matrixProject + '|' + parts[2];
        db.actuals[nk2] = Math.round(((db.actuals[nk2] || 0) + db.actuals[k]) * 10) / 10;
        delete db.actuals[k];
      });
    }
    writeDb(db);
  }
  /** Manual matrix-project → fee-tool-project link (map once, shared via staff.json). */
  function setFeeMapping(matrixProject, feeProjectId) {
    const db = readDb(); db.mappings = db.mappings || { users: {}, projects: {} };
    db.mappings.fee = db.mappings.fee || {};
    if (feeProjectId) db.mappings.fee[nkey(matrixProject)] = feeProjectId; else delete db.mappings.fee[nkey(matrixProject)];
    writeDb(db);
  }

  /* ---------- canonical name sync (Paylocity project list → matrix renames) ----------
     One-time comparative match; the rename table (old JS-sheet name → canonical
     Paylocity name) persists in mappings.renames so future sheet re-imports
     auto-rename on the way in. */
  /** Propose matches: for each matrix project, the best Paylocity candidate.
      canon = [{name, client}] parsed from the project-list CSV. */
  function proposeCanonical(canonRows) {
    const canon = canonRows.filter(c => c.name);
    const renames = ((readDb().mappings || {}).renames) || {};
    return distinctProjects().map(mp => {
      const already = canon.find(c => nkey(c.name) === nkey(mp));
      if (already) return { matrix: mp, match: already.name, client: already.client, score: 100, kind: 'exact' };
      const saved = renames[nkey(mp)];
      if (saved) return { matrix: mp, match: saved, client: '', score: 100, kind: 'saved' };
      let best = null, bestScore = 0;
      canon.forEach(c => { const s = tokenScore(mp, c.name); if (s > bestScore) { bestScore = s; best = c; } });
      if (best && bestScore >= 0.55) return { matrix: mp, match: best.name, client: best.client, score: Math.round(bestScore * 100), kind: bestScore >= 0.8 ? 'strong' : 'weak' };
      return { matrix: mp, match: null, client: '', score: 0, kind: 'none' };
    });
  }
  /** Commit renames: [{from, to}] — rewrites allocation project names AND actuals
      keys, saves the rename table for future imports. */
  function commitRenames(pairs) {
    const db = readDb();
    db.mappings = db.mappings || { users: {}, projects: {} };
    db.mappings.renames = db.mappings.renames || {};
    let n = 0;
    pairs.forEach(({ from, to }) => {
      if (!from || !to || from === to) return;
      db.allocations.forEach(a => { if (a.project === from) { a.project = to; n++; } });
      Object.keys(db.actuals).forEach(k => { const parts = k.split('|'); if (parts[1] === from) { const nk2 = parts[0] + '|' + to + '|' + parts[2]; db.actuals[nk2] = (db.actuals[nk2] || 0) + db.actuals[k]; delete db.actuals[k]; } });
      db.mappings.renames[nkey(from)] = to;
      // keep any fee link pointing at the old name
      if (db.mappings.fee && db.mappings.fee[nkey(from)]) { db.mappings.fee[nkey(to)] = db.mappings.fee[nkey(from)]; delete db.mappings.fee[nkey(from)]; }
    });
    db.meta.canonSyncedAt = new Date().toISOString();
    writeDb(db);
    return n;
  }

  // ---------- Matrix ingest — JS's staffing sheet (xlsx or csv), repeatable ----------
  function excelSerialToYm(n) { const d = new Date(Date.UTC(1899, 11, 30) + n * 86400000); return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0'); }
  function anyToYm(v) {
    if (v == null || v === '') return null;
    const s = String(v).trim();
    if (/^\d{4,6}(\.\d+)?$/.test(s)) { const n = +s; if (n > 20000 && n < 80000) return excelSerialToYm(n); }  // Excel serial
    return toYm(s, null);
  }
  const MATRIX_HEADS = {
    proj: ['projectname', 'project'], status: ['status'], type: ['type'],
    client: ['clientname', 'client'], person: ['personallocated', 'person', 'name', 'resource'],
    start: ['allocationstartdate', 'startdate', 'start'], end: ['allocationenddate', 'enddate', 'end'],
    pct: ['allocation', 'allocationpct', 'pct', 'percent'], note: ['comments', 'comment', 'notes', 'note'],
  };
  function mapMatrixHeader(cells) {
    const norm = cells.map(h => String(h || '').toLowerCase().replace(/[^a-z0-9]/g, ''));
    const col = {};
    Object.keys(MATRIX_HEADS).forEach(k => {
      for (const cand of MATRIX_HEADS[k]) { const i = norm.findIndex(h => h === cand || (cand.length > 4 && h.startsWith(cand))); if (i >= 0) { col[k] = i; return; } }
      const i2 = norm.findIndex(h => MATRIX_HEADS[k].some(c => h.includes(c)));
      if (i2 >= 0) col[k] = i2;
    });
    return (col.proj != null && col.person != null && col.pct != null) ? col : null;
  }
  function matrixRowsFromGrid(grid) {
    // find the header row (first row that maps), then read the rest
    for (let h = 0; h < Math.min(grid.length, 8); h++) {
      const col = mapMatrixHeader(grid[h]);
      if (!col) continue;
      const rows = [];
      for (let i = h + 1; i < grid.length; i++) {
        const r = grid[i];
        const proj = (r[col.proj] || '').toString().trim();
        const person = (r[col.person] || '').toString().trim();
        if (!proj || !person) continue;
        rows.push({
          proj, person,
          status: col.status != null ? String(r[col.status] || '').trim() : '',
          type: col.type != null ? String(r[col.type] || '').trim() : '',
          client: col.client != null ? String(r[col.client] || '').trim() : '',
          start: col.start != null ? anyToYm(r[col.start]) : null,
          end: col.end != null ? anyToYm(r[col.end]) : null,
          pct: col.pct != null ? (parseFloat(String(r[col.pct]).replace('%', '')) || 0) : 0,
          note: col.note != null ? String(r[col.note] || '').trim() : '',
        });
      }
      return rows;
    }
    return null;
  }
  /** Parse an uploaded staffing-matrix file (.xlsx Data tab, or CSV export).
      Returns { rows } or { error }. */
  async function parseMatrixFile(file) {
    try {
      if (/\.xlsx?$/i.test(file.name)) {
        const grid = await xlsxSheetGrid(await file.arrayBuffer(), 'data');
        if (!grid) return { error: 'Could not find a "Data" tab (or any sheet with Project / Person / Allocation % columns).' };
        const rows = matrixRowsFromGrid(grid);
        return rows && rows.length ? { rows } : { error: 'No allocation rows found — expected columns like Project Name, Person Allocated, Allocation %.' };
      }
      const parsed = parseCsv(String(await file.text()));
      if (!parsed.length) return { error: 'Empty file.' };
      const grid = [Object.keys(parsed[0])].concat(parsed.map(o => Object.values(o)));
      const rows = matrixRowsFromGrid(grid);
      return rows && rows.length ? { rows } : { error: 'Could not map the CSV columns — expected Project Name, Person Allocated, Allocation %…' };
    } catch (e) { return { error: 'Parse failed: ' + (e && e.message || e) }; }
  }
  /** Minimal XLSX reader: unzips in-browser (DecompressionStream) and returns the
      named sheet (fallback: first sheet that maps) as a 2-D grid of strings. */
  async function xlsxSheetGrid(buf, wantName) {
    const bytes = new Uint8Array(buf);
    const u16 = (o) => bytes[o] | (bytes[o + 1] << 8);
    const u32 = (o) => (bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16) | (bytes[o + 3] << 24)) >>> 0;
    let e = -1; for (let i = bytes.length - 22; i >= 0; i--) { if (u32(i) === 0x06054b50) { e = i; break; } }
    if (e < 0) return null;
    let p = u32(e + 16); const cc = u16(e + 10); const files = {};
    for (let i = 0; i < cc; i++) {
      if (u32(p) !== 0x02014b50) break;
      const comp = u16(p + 10), cs = u32(p + 20), nl = u16(p + 28), el = u16(p + 30), cl = u16(p + 32), lho = u32(p + 42);
      files[new TextDecoder().decode(bytes.slice(p + 46, p + 46 + nl))] = { comp, cs, lho };
      p += 46 + nl + el + cl;
    }
    async function ex(n) {
      const f = files[n]; if (!f) return null;
      const lh = f.lho, nl = u16(lh + 26), el = u16(lh + 28), st = lh + 30 + nl + el, d = bytes.slice(st, st + f.cs);
      if (f.comp === 0) return new TextDecoder().decode(d);
      const stream = new Response(d).body.pipeThrough(new DecompressionStream('deflate-raw'));
      return new TextDecoder().decode(new Uint8Array(await new Response(stream).arrayBuffer()));
    }
    const unesc = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&quot;/g, '"');
    const wb = await ex('xl/workbook.xml'); if (!wb) return null;
    const rels = await ex('xl/_rels/workbook.xml.rels') || '';
    const relMap = {}; [...rels.matchAll(/Id="([^"]*)"[^>]*Target="([^"]*)"/g)].forEach(m => relMap[m[1]] = m[2].replace(/^\//, ''));
    const sheets = [...wb.matchAll(/<sheet [^>]*name="([^"]*)"[^>]*r:id="([^"]*)"/g)].map(m => ({ name: unesc(m[1]), path: 'xl/' + (relMap[m[2]] || '').replace(/^xl\//, '') }));
    const ssXml = await ex('xl/sharedStrings.xml') || '';
    const ss = []; for (const m of ssXml.matchAll(/<si>([\s\S]*?)<\/si>/g)) ss.push(unesc([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(x => x[1]).join('')));
    async function grid(sheetPath) {
      const xml = await ex(sheetPath); if (!xml) return null;
      const colN = (c) => { let n = 0; for (const ch of c) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; };
      const out = [];
      for (const rm of xml.matchAll(/<row r="(\d+)"[^>]*>([\s\S]*?)<\/row>/g)) {
        const row = [];
        for (const cm of rm[2].matchAll(/<c r="([A-Z]+)\d+"(?:[^>]*t="([^"]*)")?[^>]*>(?:<is><t[^>]*>([\s\S]*?)<\/t><\/is>|<v>([\s\S]*?)<\/v>)?/g)) {
          let v = cm[3] != null ? unesc(cm[3]) : cm[4];
          if (cm[2] === 's' && v != null) v = ss[+v];
          row[colN(cm[1])] = v == null ? '' : v;
        }
        out.push(row);
      }
      return out;
    }
    const want = sheets.find(s => s.name.toLowerCase().trim() === String(wantName).toLowerCase());
    if (want) { const g = await grid(want.path); if (g && matrixRowsFromGrid(g)) return g; }
    for (const s of sheets) { const g = await grid(s.path); if (g && matrixRowsFromGrid(g)) return g; }
    return null;
  }
  /** Replace the allocation matrix with freshly-parsed rows. Keeps actuals and
      per-person capacity/title edits; stamps the source for the meta line. */
  function importMatrix(rows, sourceName) {
    const db = readDb();
    const renames = ((db.mappings || {}).renames) || {};
    rows.forEach(r => { const c = renames[nkey(r.proj)]; if (c) r.proj = c; });   // auto-canonicalize on the way in
    const keepActuals = db.actuals || {};
    const keep = {}; Object.values(db.people).forEach(p => { keep[p.id] = { capacityPct: p.capacityPct, title: p.title, homeTeam: p.homeTeam }; });
    const fresh = defaultDb();
    fresh.actuals = keepActuals; fresh.meta = db.meta || fresh.meta;
    rows.forEach(r => {
      const pid = slug(canonicalName(r.person) + (isNewHireName(r.person) ? ' newhire' : ''));
      if (!fresh.people[pid]) fresh.people[pid] = { id: pid, name: canonicalName(r.person), isNewHire: isNewHireName(r.person), title: '', homeTeam: '', capacityPct: 100, active: true };
      if (keep[pid]) Object.assign(fresh.people[pid], keep[pid]);
      fresh.allocations.push({ id: 'al_' + Math.random().toString(36).slice(2, 9), personId: pid, project: r.proj, client: r.client, status: r.status || 'Active', type: r.type || 'Awarded', start: r.start, end: r.end, pct: +r.pct || 0, note: r.note || '' });
    });
    fresh.meta.matrixImportedAt = new Date().toISOString();
    fresh.meta.matrixSource = sourceName || 'upload';
    writeDb(fresh);
    return { people: Object.keys(fresh.people).length, allocations: fresh.allocations.length };
  }

  // ---------- export ----------
  function exportJson() { return JSON.stringify(readDb(), null, 2); }

  window.UFC_Staff = {
    MON, DEFAULT_MONTH_HOURS,
    // month utils
    ymLabel, ymAdd, monthsBetween, currentYM, isPastYM, ymCmp,
    // store
    readDb, reseedMatrix, resetAll, exportJson, attachRemote, hydrateFromRemote,
    adoptRemote, mergeFromRemote, mergeStaffDb, hasUnpushedEdits, markPushed, currentRev, pushNow,
    parseMatrixFile, importMatrix,
    // roster
    listPeople, getPerson, savePerson, monthHours, setMonthHours, capacityHours,
    // allocations
    listAllocations, saveAllocation, deleteAllocation, personIdForName,
    distinctProjects, distinctClients, allocationWindow, defaultWindow,
    // engine
    personLoad, personAllocationsIn, bandwidthGrid, projectRollup, matchFeeProject, listFeeProjects,
    expectedHours, actualHours, varianceMatrix, hasActuals, actualsMeta, feePlanHours, contractPlan,
    // paylocity
    analyzePaylocity, commitPaylocity, clearActuals, resolvePaylocityProject,
    getMappings, setUserMapping, setProjectMapping, setFeeMapping, setTitleMapping, tokenScore,
    titleFamily, costRateForTitle, personCostRate, costRateForPerson, macroHours, isMacroProject, profitability,
    setLateness, getLateness, setUserExclusion, userExcluded, applyPaylocityTitles,
    proposeCanonical, commitRenames, parseCsvRows: parseCsv,
    // helpers
    namesMatch, cleanName, isNewHireName,
  };
})();
