// The companion's IndexedDB: things that can't live in localStorage settings.
(function (global) {
  const DB_NAME = 'botc-companion-db';
  // v3 also held the (since removed) player database; v4 drops its stores;
  // v5 adds screenshots; v6 adds matches.
  const DB_VERSION = 6;

  const HANDLES = 'handles';  // FileSystemDirectoryHandle for the script library
  const CACHE = 'cache';      // key: arbitrary string — derived data worth not recomputing
  // keyPath id. { id, ts, image: Blob (png), thumb: Blob (jpeg), session,
  // gameId (botc.app's 'start' history entry id, null outside a game),
  // gameStartTs, phase, edition, storytellers, ended, isEvilWin } — gameId is
  // what the match history (matches store) links screenshots by.
  const SCREENSHOTS = 'screenshots';
  // keyPath id (botc.app's 'start' history entry id, same as a screenshot's
  // gameId). A finished game's summary, frozen per 'end' entry: { id, endId, startTs, endTs, isEvilWin,
  // edition, session, storytellers, viewer ('storyteller' | 'player' |
  // 'spectator'), me, lastPhase,
  // players: [{ seat, name, roleId, roleName, team, alignment, iconUrl, dead }],
  // events: [{ ts, phase, name, kind }], favourite, note } — kind is
  // Died/Executed/Exiled/Revived; favourite and note are the user's own.
  // Games imported from a plain ClockTracker CSV (id 'ct-<hash>') are
  // summaryOnly: players holds at most your own seat, isEvilWin may be null
  // (no result), and they add playerCount, travelerCount, locationType
  // ('online' | 'in person'), location, community.
  const MATCHES = 'matches';
  const REMOVED = ['players', 'participations', 'games'];

  let _dbPromise = null;

  function openDb() {
    if (_dbPromise) return _dbPromise;
    _dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        // Older installs already hold `handles` with the script-library
        // directory handle in it — dropping it would silently lose the
        // user's picked folder.
        if (!db.objectStoreNames.contains(HANDLES)) db.createObjectStore(HANDLES);
        if (!db.objectStoreNames.contains(CACHE)) db.createObjectStore(CACHE);
        if (!db.objectStoreNames.contains(SCREENSHOTS)) {
          const shots = db.createObjectStore(SCREENSHOTS, { keyPath: 'id' });
          shots.createIndex('ts', 'ts');
          shots.createIndex('gameId', 'gameId');
        }
        if (!db.objectStoreNames.contains(MATCHES)) {
          db.createObjectStore(MATCHES, { keyPath: 'id' }).createIndex('endTs', 'endTs');
        }
        for (const name of REMOVED) {
          if (db.objectStoreNames.contains(name)) db.deleteObjectStore(name);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('companion db upgrade blocked by another tab'));
    });
    // A failed open must not be cached, or every later call gets the same
    // rejection with no way to retry.
    _dbPromise.catch(() => { _dbPromise = null; });
    return _dbPromise;
  }

  const reqDone = (req) => new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

  const txDone = (tx) => new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
  });

  // ── Script library directory handle ───────────────────────────────────────

  async function saveDirHandle(handle) {
    const db = await openDb();
    const tx = db.transaction(HANDLES, 'readwrite');
    tx.objectStore(HANDLES).put(handle, 'scriptLibraryDir');
    await txDone(tx);
  }

  async function loadDirHandle() {
    const db = await openDb();
    const tx = db.transaction(HANDLES, 'readonly');
    return (await reqDone(tx.objectStore(HANDLES).get('scriptLibraryDir'))) ?? null;
  }

  // ── Derived-data cache ────────────────────────────────────────────────────

  // Firefox has no persistent directory handle (no showDirectoryPicker), so the
  // scanned script library is cached here instead — otherwise reloading the
  // companion loses the library and the folder has to be picked again.
  async function setCached(key, value) {
    const db = await openDb();
    const tx = db.transaction(CACHE, 'readwrite');
    tx.objectStore(CACHE).put(value, key);
    await txDone(tx);
  }

  async function getCached(key) {
    const db = await openDb();
    const tx = db.transaction(CACHE, 'readonly');
    return (await reqDone(tx.objectStore(CACHE).get(key))) ?? null;
  }

  // ── Screenshots ───────────────────────────────────────────────────────────

  async function addScreenshot(shot) {
    const db = await openDb();
    const tx = db.transaction(SCREENSHOTS, 'readwrite');
    tx.objectStore(SCREENSHOTS).put(shot);
    await txDone(tx);
  }

  // Newest first, without the full images (the gallery only needs thumbnails).
  async function listScreenshots() {
    const db = await openDb();
    const tx = db.transaction(SCREENSHOTS, 'readonly');
    const all = await reqDone(tx.objectStore(SCREENSHOTS).index('ts').getAll());
    return all.reverse().map(({ image, ...rest }) => rest);
  }

  async function getScreenshot(id) {
    const db = await openDb();
    const tx = db.transaction(SCREENSHOTS, 'readonly');
    return (await reqDone(tx.objectStore(SCREENSHOTS).get(id))) ?? null;
  }

  async function deleteScreenshot(id) {
    const db = await openDb();
    const tx = db.transaction(SCREENSHOTS, 'readwrite');
    tx.objectStore(SCREENSHOTS).delete(id);
    await txDone(tx);
  }

  // ── Match history ─────────────────────────────────────────────────────────

  // Read-modify-write in one transaction, so the automatic re-save of a
  // game and the user's star/note edits can't overwrite each other.
  // fn(current record or null) returns the record to store, or null to skip.
  async function updateMatch(id, fn) {
    const db = await openDb();
    const tx = db.transaction(MATCHES, 'readwrite');
    const store = tx.objectStore(MATCHES);
    let result = null;
    const req = store.get(id);
    req.onsuccess = () => {
      result = fn(req.result ?? null);
      if (result) store.put(result);
    };
    await txDone(tx);
    return result;
  }

  // Newest first.
  async function listMatches() {
    const db = await openDb();
    const tx = db.transaction(MATCHES, 'readonly');
    return (await reqDone(tx.objectStore(MATCHES).index('endTs').getAll())).reverse();
  }

  // Resolves to the deleted record (null if there was none).
  async function deleteMatch(id) {
    const db = await openDb();
    const tx = db.transaction(MATCHES, 'readwrite');
    const store = tx.objectStore(MATCHES);
    let removed = null;
    const req = store.get(id);
    req.onsuccess = () => {
      removed = req.result ?? null;
      if (removed) store.delete(id);
    };
    await txDone(tx);
    return removed;
  }

  global.CompanionDb = {
    saveDirHandle, loadDirHandle, setCached, getCached,
    addScreenshot, listScreenshots, getScreenshot, deleteScreenshot,
    updateMatch, listMatches, deleteMatch,
  };
})(typeof self !== 'undefined' ? self : this);
