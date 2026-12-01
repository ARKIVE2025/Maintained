/* Functional tests for the MaintainLog database-timeout retry fix (PR: timeout retry).
 * What the user saw: after reopening the app, Settings showed a log error and
 * "Database timed out". Root cause: fbInit races the vendors read against a
 * 20s timeout. The Firebase connection is slow (anonymous sign-in took 47s),
 * so the read can exceed 20s; when it does, fbInit fails, fdb is set to null,
 * and nothing retries the setup — the whole Firebase layer stays dead and the
 * sync can never run. The PR #8 sign-in retry could not help, because it
 * bails out when fdb is null.
 * The fix:
 *  1. Raises the vendors-read timeout from 20s to 60s.
 *  2. Makes ensureSignedIn() retry fbInit itself when fdb is null, so the
 *     whole Firebase layer recovers (not just the sign-in).
 * The change must:
 *  1. Show the timeout in the HTML is now 60000ms.
 *  2. Recover from a failed first fbInit: after the vendors read times out
 *     once (fdb null, fbError "database timed out"), ensureSignedIn() retries
 *     fbInit and the setup succeeds.
 *  3. After the recovered setup and sign-in, the migration moves the phone
 *     log to the Cloud and the Settings counts update.
 *  4. Keep the sign-in retry working (interval and Sync now) and the
 *     Settings page working.
 */
const fs = require('fs');
const vm = require('vm');

const html = fs.readFileSync('/home/hatch/workspace/maintainlog-timeout-retry/index.html', 'utf8');
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
const main = scripts[scripts.length - 1];

const now = Date.now();
const log209 = {
    id: 'test-209', apartment: '209', task: 'Fix leaky faucet', type: 'log',
    requestedBy: '', status: 'active', dueAt: new Date(now - 86400000).toISOString(),
    pinned: false, moveIn: null, urgent: false, needsPaint: false, needsClean: false,
    vendor: null, checks: null, notified: [], images: [],
    createdAt: new Date(now - 86400000 * 2).toISOString(), updatedAt: new Date(now - 86400000).toISOString()
};

// ---------- Stateful IndexedDB mock ----------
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

// ---------- Stateful Firestore mock ----------
// The vendors read fails the FIRST time (simulating the slow connection
// tripping the timeout) and succeeds on every later attempt.
let vendorsGetCalls = 0;
let fbInitCalls = 0;
const cloudLogs = new Map();
let snapshotCb = null;
let snapshotAttached = false;
const firestoreMock = {
    collection: (name) => {
        if (name === 'vendors') {
            return {
                limit: () => ({
                    get: () => {
                        vendorsGetCalls++;
                        if (vendorsGetCalls === 1) return Promise.reject({ code: 'database timed out' });
                        return Promise.resolve({ docs: [] });
                    }
                }),
                onSnapshot: () => () => {}
            };
        }
        if (name === 'logs') {
            return {
                limit: () => ({ get: () => Promise.resolve({ docs: [] }) }),
                doc: (id) => ({
                    set: (data) => { const prev = cloudLogs.get(id) || {}; cloudLogs.set(id, Object.assign({}, prev, data)); return Promise.resolve(); },
                    delete: () => { cloudLogs.delete(id); return Promise.resolve(); }
                }),
                onSnapshot: (ok) => { snapshotCb = ok; snapshotAttached = true; return () => { snapshotCb = null; snapshotAttached = false; }; }
            };
        }
        return {
            limit: () => ({ get: () => Promise.resolve({ docs: [] }) }),
            doc: () => ({ set: () => Promise.resolve(), delete: () => Promise.resolve() }),
            onSnapshot: () => () => {}
        };
    }
};

// ---------- Firebase auth mock (sign-in does NOT auto-complete; the test triggers it) ----------
let signInCalls = 0;
let authListener = null;
const authMock = {
    currentUser: null,
    signInAnonymously: () => { signInCalls++; return Promise.resolve({ user: { uid: 'anon-1' } }); },
    onAuthStateChanged: (cb) => { authListener = cb; if (authMock.currentUser) cb(authMock.currentUser); return () => { authListener = null; }; }
};
function triggerAuth() {
    authMock.currentUser = { uid: 'anon-1' };
    if (authListener) authListener(authMock.currentUser);
}
const firebaseMock = {
    apps: [],
    initializeApp: () => { firebaseMock.apps.push({}); },
    firestore: () => firestoreMock,
    auth: () => authMock
};

// ---------- localStorage mock ----------
const lsData = {};
const localStorageMock = {
    getItem: (k) => (k in lsData ? lsData[k] : null),
    setItem: (k, v) => { lsData[k] = String(v); },
    removeItem: (k) => { delete lsData[k]; }
};

// ---------- Capable DOM mock ----------
const clickedIds = [];
const createdUrls = [];
class El {
    constructor(id) {
        this.id = id || '';
        this.style = {}; this.textContent = ''; this.innerHTML = ''; this.value = ''; this.dataset = {};
        this._classes = new Set();
        this.classList = {
            add: (c) => this._classes.add(c),
            remove: (c) => this._classes.delete(c),
            toggle: (c, force) => { if (force === undefined) { if (this._classes.has(c)) this._classes.delete(c); else this._classes.add(c); } else if (force) this._classes.add(c); else this._classes.delete(c); },
            contains: (c) => this._classes.has(c)
        };
        this._handlers = {};
        this._attrs = {};
    }
    addEventListener(ev, fn) { (this._handlers[ev] = this._handlers[ev] || []).push(fn); }
    removeEventListener() {}
    click() { clickedIds.push(this.id); (this._handlers.click || []).forEach(fn => fn({ target: this })); }
    appendChild() {} remove() {}
    querySelector() { return new El(); }
    querySelectorAll() { return []; }
    closest() { return null; }
    focus() {} setAttribute(k, v) { this._attrs[k] = String(v); }
    getAttribute(k) { return (k in this._attrs) ? this._attrs[k] : null; }
    removeAttribute(k) { delete this._attrs[k]; }
}
const elById = {};
function getEl(id) {
    if (!elById[id]) elById[id] = new El(id);
    return elById[id];
}
const tabBtns = ['logs', 'makeready', 'bookings', 'items', 'calendar', 'settings'].map(t => {
    const b = new El('tab-' + t);
    b.dataset.tab = t;
    return b;
});
const docEl = new El('documentElement');
const toasts = [];
let intervalCb = null;
const sandbox = {
    console, setTimeout, clearTimeout,
    setInterval: (cb, ms) => { intervalCb = cb; return 1; },
    clearInterval: () => {},
    Date, JSON, Promise, URL: { createObjectURL: (blob) => { createdUrls.push(blob); return 'blob:test'; }, revokeObjectURL: () => {} },
    URLSearchParams, Blob: class Blob { constructor(parts) { this.parts = parts; } },
    window: {
        addEventListener: () => {}, removeEventListener: () => {},
        matchMedia: () => ({ matches: false, addEventListener: () => {} }),
        ML_FIREBASE: { apiKey: 'test-key', authDomain: 'x', projectId: 'maintain-e0368' },
        Notification: { permission: 'granted' }
    },
    document: {
        getElementById: (id) => getEl(id),
        querySelector: (sel) => {
            if (sel === 'meta[name="theme-color"]') return getEl('meta-theme-color');
            return new El();
        },
        querySelectorAll: (sel) => (sel === '.tab-btn' ? tabBtns : []),
        addEventListener: () => {},
        createElement: () => new El(),
        documentElement: docEl,
        body: new El('body'),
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
function hasClass(id, cls) { return getEl(id).classList.contains(cls); }

let passed = 0, failed = 0;
function check(name, cond, extra) {
    if (cond) { passed++; console.log('PASS: ' + name); }
    else { failed++; console.log('FAIL: ' + name + (extra ? ' -- ' + extra : '')); }
}

(async () => {
    // 1. The vendors-read timeout is now 60s.
    check('vendors-read timeout is 60000ms', /database timed out' \), 60000/.test(html) || /60000\)\)/.test(html), 'searching for 60000 in fbInit');
    check('old 20s timeout is gone', !/database timed out' \), 20000/.test(html));

    vm.runInContext(main, sandbox, { filename: 'index.html' });
    sandbox.toast = (msg, kind) => { toasts.push({ msg, kind }); };
    await sleep(600); // init(): openDB, loadLogs (209), fbInit (first vendors read FAILS)

    // 2. The first fbInit failed with the timeout: fdb is null, error is set.
    check('first fbInit attempt ran (vendors read called)', vendorsGetCalls === 1, 'calls=' + vendorsGetCalls);
    check('fdb is null after the timed-out setup', vm.runInContext('typeof fdb', sandbox) === 'object' && vm.runInContext('fdb', sandbox) === null);
    check('fbError records the timeout', /database timed out/.test(vm.runInContext('fbError', sandbox) || ''), 'fbError=' + vm.runInContext('fbError', sandbox));
    check('Cloud still empty while setup is down', cloudLogs.size === 0);

    // 3. ensureSignedIn() retries the setup itself when fdb is null.
    sandbox.setTab('settings');
    await sleep(200);
    sandbox.renderSettings();
    check('Settings status shows the Cloud error', /error — database timed out/.test(getEl('set-sync-status').textContent), 'status=' + getEl('set-sync-status').textContent);
    intervalCb(); // the 30s interval: ensureSignedIn -> fbInit retry
    await sleep(800);
    check('interval retried the setup (vendors read called again)', vendorsGetCalls === 2, 'calls=' + vendorsGetCalls);
    check('fdb is set after the retried setup', vm.runInContext('fdb', sandbox) !== null);

    // 4. After the recovered setup and sign-in, the migration moves 209 up.
    triggerAuth();
    await sleep(1200);
    check('sign-in landed and the listener attached', snapshotAttached === true);
    check('migration moved 209 to the Cloud after recovery', cloudLogs.has('test-209'));
    sandbox.renderSettings();
    check('Settings counts now show nothing waiting to sync', /Waiting to sync: 0/.test(getEl('set-sync-counts').textContent), 'counts=' + getEl('set-sync-counts').textContent);
    check('Settings status now shows connected', /connected/.test(getEl('set-sync-status').textContent), 'status=' + getEl('set-sync-status').textContent);

    // 5. Sync now and the Settings page still work after recovery.
    getEl('set-theme-light').click();
    await sleep(200);
    check('theme switch still works', docEl.getAttribute('data-theme') === 'light' && lsData['ml_theme'] === 'light');
    toasts.length = 0; createdUrls.length = 0;
    getEl('set-backup-btn').click();
    await sleep(400);
    check('backup still exports a file', createdUrls.length === 1 && toasts.some(t => /Backup saved/i.test(t.msg)));

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    process.exit(failed ? 1 : 0);
})().catch(e => { console.error('TEST HARNESS ERROR', e); process.exit(1); });
