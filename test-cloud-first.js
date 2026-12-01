/* Functional tests for the MaintainLog Cloud-first logs change (PR: cloud-first).
 * Firestore is now the source of truth for logs; the phone keeps an IndexedDB
 * copy ONLY as a cache (service-worker due notifications + offline display).
 * The change must:
 *  1. Write a local edit to the Cloud AND to the cache (dbPut).
 *  2. Add a Cloud log the phone does not have (applyLog, listener 'added').
 *  3. Update a local log when the Cloud is newer (applyLog, 'modified').
 *  4. Ignore a Cloud change when the local copy is newer.
 *  5. Migrate phone-only logs (e.g. apt 209) to the Cloud once, setting a flag.
 *  6. Skip the migration once the flag is set.
 *  7. Delete from the array, the cache, and the Cloud (dbDelete).
 *  8. Drop a Cloud-removed log locally WITHOUT issuing a Cloud delete.
 *  9. Surface a Cloud write failure (toast) and retry it via flushUnsyncedLogs.
 */
const fs = require('fs');
const vm = require('vm');

const html = fs.readFileSync('/home/hatch/workspace/maintainlog-cloud-only/index.html', 'utf8');
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
const main = scripts[scripts.length - 1];

// ---------- Phone-only log 209 (overdue, never synced) ----------
const now = Date.now();
const log209 = {
    id: 'test-209', apartment: '209', task: 'Fix leaky faucet', type: 'log',
    requestedBy: '', status: 'active', dueAt: new Date(now - 86400000).toISOString(),
    pinned: false, moveIn: null, urgent: false, needsPaint: false, needsClean: false,
    vendor: null, checks: null, notified: [], images: [],
    createdAt: new Date(now - 86400000 * 2).toISOString(), updatedAt: new Date(now - 86400000).toISOString()
};

// ---------- Stateful IndexedDB mock (the phone cache) ----------
const idbData = { logs: new Map(), items: new Map(), bookings: new Map() };
idbData.logs.set(log209.id, JSON.parse(JSON.stringify(log209)));
function makeReq(result) {
    const r = { result, onsuccess: null, onerror: null };
    setTimeout(() => { if (r.onsuccess) r.onsuccess({ target: r }); }, 0);
    return r;
}
const fakeDb = {
    objectStoreNames: { contains: () => true },
    transaction: (store, mode) => ({
        objectStore: () => ({
            getAll: () => makeReq([...idbData[store].values()].map(o => JSON.parse(JSON.stringify(o)))),
            put: (obj) => { idbData[store].set(obj.id, JSON.parse(JSON.stringify(obj))); return makeReq(obj.id); },
            get: (id) => makeReq(idbData[store].get(id) ? JSON.parse(JSON.stringify(idbData[store].get(id))) : null),
            delete: (id) => { idbData[store].delete(id); return makeReq(undefined); }
        })
    }),
    close: () => {}
};
const indexedDBMock = {
    open: () => {
        const req = { result: null, onsuccess: null, onerror: null, onupgradeneeded: null };
        setTimeout(() => {
            req.result = fakeDb;
            if (req.onupgradeneeded) req.onupgradeneeded({ target: { result: fakeDb } });
            if (req.onsuccess) req.onsuccess({ target: { result: fakeDb } });
        }, 0);
        return req;
    }
};

// ---------- Stateful Firestore mock (the Cloud) ----------
const cloudLogs = new Map(); // id -> data
const cloudDeletes = [];     // ids deleted via dropLog
let firestoreShouldFail = false;
let snapshotCb = null;
const firestoreMock = {
    collection: (name) => {
        if (name === 'logs') {
            return {
                limit: () => ({ get: () => Promise.resolve({ docs: [] }) }),
                doc: (id) => ({
                    set: (data) => {
                        if (firestoreShouldFail) return Promise.reject({ code: 'unavailable', message: 'offline' });
                        const prev = cloudLogs.get(id) || {};
                        cloudLogs.set(id, Object.assign({}, prev, data));
                        return Promise.resolve();
                    },
                    delete: () => { cloudDeletes.push(id); cloudLogs.delete(id); return Promise.resolve(); }
                }),
                onSnapshot: (ok) => { snapshotCb = ok; return () => { snapshotCb = null; }; }
            };
        }
        return {
            limit: () => ({ get: () => Promise.resolve({ docs: [] }) }),
            doc: () => ({ set: () => Promise.resolve(), delete: () => Promise.resolve() }),
            onSnapshot: () => () => {}
        };
    }
};
function fireLogSnapshot(changes) {
    if (!snapshotCb) throw new Error('no logs snapshot listener attached');
    snapshotCb({ docChanges: () => changes.map(c => ({ type: c.type, doc: { id: c.id, data: () => c.data } })) });
}

// ---------- Firebase auth mock (starts signed out; test triggers it) ----------
let authed = false;
let authListener = null;
const authMock = {
    currentUser: null,
    signInAnonymously: () => Promise.resolve({ user: { uid: 'anon-1' } }),
    onAuthStateChanged: (cb) => { authListener = cb; if (authMock.currentUser) cb(authMock.currentUser); return () => { authListener = null; }; }
};
function triggerAuth() {
    authed = true;
    authMock.currentUser = { uid: 'anon-1' };
    if (authListener) authListener(authMock.currentUser);
}
const firebaseMock = {
    apps: [],
    initializeApp: () => { firebaseMock.apps.push({}); },
    firestore: () => firestoreMock,
    auth: () => authMock
};

// ---------- localStorage mock (persists the migration flag) ----------
const lsData = {};
const localStorageMock = {
    getItem: (k) => (k in lsData ? lsData[k] : null),
    setItem: (k, v) => { lsData[k] = String(v); },
    removeItem: (k) => { delete lsData[k]; }
};

// ---------- Minimal DOM / browser stubs ----------
function makeEl() {
    return {
        style: {}, textContent: '', innerHTML: '', value: '', dataset: {},
        classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false },
        addEventListener: () => {}, removeEventListener: () => {},
        appendChild: () => {}, querySelector: () => makeEl(), querySelectorAll: () => [],
        closest: () => null, focus: () => {}, click: () => {}, setAttribute: () => {},
        getAttribute: () => null, removeAttribute: () => {}, remove: () => {}
    };
}
const toasts = [];
const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Date, JSON, Promise, URL, URLSearchParams,
    window: {
        addEventListener: () => {}, removeEventListener: () => {},
        matchMedia: () => ({ matches: false, addEventListener: () => {} }),
        ML_FIREBASE: { apiKey: 'test-key', authDomain: 'x', projectId: 'maintain-e0368' },
        Notification: { permission: 'granted' }
    },
    document: {
        getElementById: () => makeEl(),
        querySelector: () => makeEl(),
        querySelectorAll: () => [],
        addEventListener: () => {},
        createElement: () => makeEl(),
        documentElement: { setAttribute: () => {}, removeAttribute: () => {} },
        hidden: false, visibilityState: 'visible'
    },
    navigator: {
        onLine: true,
        storage: { persisted: () => Promise.resolve(true), persist: () => Promise.resolve(true) },
        serviceWorker: { register: () => Promise.resolve({}), ready: Promise.resolve({}), controller: null, addEventListener: () => {} },
        clipboard: { writeText: () => Promise.resolve() }
    },
    location: { href: 'https://arkive2025.github.io/Maintained/', search: '', origin: 'https://arkive2025.github.io' },
    localStorage: localStorageMock,
    indexedDB: indexedDBMock,
    firebase: firebaseMock,
    Notification: { permission: 'granted' },
    toast: (msg, kind) => { toasts.push({ msg, kind }); },
    alert: () => {}
};
sandbox.window.firebase = firebaseMock;
sandbox.self = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

function getLogsArray() { return vm.runInContext('logs', sandbox); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

let passed = 0, failed = 0;
function check(name, cond, extra) {
    if (cond) { passed++; console.log('PASS: ' + name); }
    else { failed++; console.log('FAIL: ' + name + (extra ? ' -- ' + extra : '')); }
}

(async () => {
    vm.runInContext(main, sandbox, { filename: 'index.html' });
    // The script's own `function toast` overwrites the sandbox's toast on load,
    // so re-install the capturing toast AFTER load (as the PR #5 test does).
    sandbox.toast = (msg, kind) => { toasts.push({ msg, kind }); };
    await sleep(600); // let init() run: openDB, loadLogs (209 from cache), fbInit

    // 0. Baseline: 209 loaded from the phone cache; Cloud still empty; not authed.
    check('log 209 loaded from phone cache at startup', getLogsArray().some(l => l.id === 'test-209'), 'array=' + JSON.stringify(getLogsArray().map(l => l.id)));
    check('no Cloud write before auth', cloudLogs.size === 0, 'cloud=' + cloudLogs.size);

    // Trigger auth: the listener attaches, flush + migration run.
    triggerAuth();
    await sleep(1200);

    // 5. Migration: phone-only 209 reaches the Cloud and the flag is set.
    check('migration moved phone-only log 209 to the Cloud', cloudLogs.has('test-209'), 'cloud=' + JSON.stringify([...cloudLogs.keys()]));
    if (cloudLogs.has('test-209')) {
        const d = cloudLogs.get('test-209');
        check('migrated log keeps apartment/task/dueAt', d.apartment === '209' && d.task === 'Fix leaky faucet' && !!d.dueAt);
        check('migrated log strips photos (imageCount only)', d.imageCount === 0 && !('images' in d));
    }
    check('migration flag is set after success', lsData['ml-cloud-migrated-v1'] === '1', 'flag=' + lsData['ml-cloud-migrated-v1']);

    // 6. Migration skips once the flag is set (no duplicate Cloud write).
    const writesBefore = cloudLogs.size;
    cloudLogs.clear();
    await sandbox.migratePhoneLogsToCloud();
    await sleep(300);
    check('migration skipped when flag is set', cloudLogs.size === 0, 'cloud writes=' + cloudLogs.size);
    // Restore 209 in the Cloud for the remaining tests.
    cloudLogs.set('test-209', { id: 'test-209', apartment: '209', task: 'Fix leaky faucet', status: 'active', dueAt: log209.dueAt, updatedAt: log209.updatedAt });

    // 1. dbPut (local edit) writes to the Cloud AND to the cache.
    const log211 = {
        id: 'test-211', apartment: '211', task: 'Replace filter', type: 'log',
        requestedBy: '', status: 'active', dueAt: new Date(now + 3600000).toISOString(),
        pinned: false, moveIn: null, urgent: false, needsPaint: false, needsClean: false,
        vendor: null, checks: null, notified: [], images: [],
        createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString()
    };
    await sandbox.dbPut(JSON.parse(JSON.stringify(log211)));
    await sleep(400);
    check('dbPut wrote the new log to the Cloud', cloudLogs.has('test-211'), 'cloud=' + JSON.stringify([...cloudLogs.keys()]));
    check('dbPut wrote the new log to the phone cache', idbData.logs.has('test-211'));
    check('dbPut added the log to the in-memory list', getLogsArray().some(l => l.id === 'test-211'));

    // 2. applyLog adds a Cloud log the phone does not have.
    const cloud212 = {
        id: 'test-212', apartment: '212', task: 'Unclog drain', type: 'log',
        requestedBy: '', status: 'active', dueAt: new Date(now + 7200000).toISOString(),
        pinned: false, moveIn: null, urgent: false, needsPaint: false, needsClean: false,
        vendor: null, checks: null, notified: [], images: [],
        createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString()
    };
    fireLogSnapshot([{ type: 'added', id: 'test-212', data: JSON.parse(JSON.stringify(cloud212)) }]);
    await sleep(400);
    check('listener added a Cloud-only log to the list', getLogsArray().some(l => l.id === 'test-212'));
    check('listener cached the Cloud-only log on the phone', idbData.logs.has('test-212'));

    // 3. applyLog updates the local log when the Cloud is newer.
    const newer211 = Object.assign({}, cloudLogs.get('test-211'), { status: 'completed', updatedAt: new Date(now + 60000).toISOString() });
    fireLogSnapshot([{ type: 'modified', id: 'test-211', data: JSON.parse(JSON.stringify(newer211)) }]);
    await sleep(400);
    const arr211 = getLogsArray().find(l => l.id === 'test-211');
    check('Cloud-newer status change applied to the list', arr211 && arr211.status === 'completed', 'status=' + (arr211 && arr211.status));
    check('Cloud-newer status change applied to the cache', idbData.logs.get('test-211') && idbData.logs.get('test-211').status === 'completed');

    // 4. applyLog ignores a Cloud change when the local copy is newer.
    const older211 = Object.assign({}, cloudLogs.get('test-211'), { status: 'active', updatedAt: new Date(now - 60000).toISOString() });
    fireLogSnapshot([{ type: 'modified', id: 'test-211', data: JSON.parse(JSON.stringify(older211)) }]);
    await sleep(400);
    const arr211b = getLogsArray().find(l => l.id === 'test-211');
    check('stale Cloud change did not overwrite the newer local log', arr211b && arr211b.status === 'completed', 'status=' + (arr211b && arr211b.status));

    // 7. dbDelete removes from the list, the cache, and the Cloud.
    await sandbox.dbDelete('test-211');
    await sleep(400);
    check('dbDelete removed the log from the list', !getLogsArray().some(l => l.id === 'test-211'));
    check('dbDelete removed the log from the phone cache', !idbData.logs.has('test-211'));
    check('dbDelete removed the log from the Cloud', !cloudLogs.has('test-211') && cloudDeletes.includes('test-211'));

    // 8. Listener 'removed' drops the log locally WITHOUT a Cloud delete.
    const deletesBefore = cloudDeletes.length;
    fireLogSnapshot([{ type: 'removed', id: 'test-212', data: {} }]);
    await sleep(400);
    check('Cloud removal dropped the log from the list', !getLogsArray().some(l => l.id === 'test-212'));
    check('Cloud removal dropped the log from the cache', !idbData.logs.has('test-212'));
    check('Cloud removal did not issue a redundant Cloud delete', cloudDeletes.length === deletesBefore, 'deletes=' + cloudDeletes.length + ' before=' + deletesBefore);

    // 9. Cloud write failure surfaces a toast; the log stays cached and retries.
    toasts.length = 0;
    firestoreShouldFail = true;
    const log213 = {
        id: 'test-213', apartment: '213', task: 'Test offline save', type: 'log',
        requestedBy: '', status: 'active', dueAt: new Date(now + 3600000).toISOString(),
        pinned: false, moveIn: null, urgent: false, needsPaint: false, needsClean: false,
        vendor: null, checks: null, notified: [], images: [],
        createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString()
    };
    await sandbox.dbPut(JSON.parse(JSON.stringify(log213)));
    await sleep(500);
    check('failed Cloud write showed a visible error toast', toasts.some(t => /Log sync failed/i.test(t.msg)), 'toasts=' + JSON.stringify(toasts));
    check('failed Cloud write did not reach the Cloud', !cloudLogs.has('test-213'));
    check('failed Cloud write still saved to the phone cache', idbData.logs.has('test-213'));
    firestoreShouldFail = false;
    sandbox.flushUnsyncedLogs();
    await sleep(500);
    check('flushUnsyncedLogs retried the failed write to the Cloud', cloudLogs.has('test-213'), 'cloud=' + JSON.stringify([...cloudLogs.keys()]));

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    process.exit(failed ? 1 : 0);
})().catch(e => { console.error('TEST HARNESS ERROR', e); process.exit(1); });
