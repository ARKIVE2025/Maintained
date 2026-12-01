/* Functional tests for the MaintainLog sign-in retry fix (PR: auth retry).
 * Root cause: anonymous sign-in is called exactly once in fbInit. It is slow
 * (47s measured) and can fail once; when it does, the log sync never runs and
 * Settings shows logs "waiting to sync" forever, because the 30s interval and
 * Sync now both bail out when there is no signed-in user.
 * The fix adds ensureSignedIn(), which retries the anonymous sign-in whenever
 * the app checks for due logs (30s interval, visibilitychange, Sync now).
 * The change must:
 *  1. Retry sign-in from the 30s interval when there is no signed-in user.
 *  2. Retry sign-in from Sync now when there is no signed-in user.
 *  3. NOT retry sign-in once already signed in.
 *  4. After the retried sign-in lands, the migration moves the phone logs to
 *     the Cloud and the Settings counts update to "Waiting to sync: 0".
 *  5. Keep the Settings page working (tab, counts, theme, backup/restore).
 */
const fs = require('fs');
const vm = require('vm');

const html = fs.readFileSync('/home/hatch/workspace/maintainlog-auth-retry/index.html', 'utf8');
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
const cloudLogs = new Map();
let snapshotCb = null;
let snapshotAttached = false;
const firestoreMock = {
    collection: (name) => {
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
// Capture the 30s interval callback so the test can fire it on demand.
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
    vm.runInContext(main, sandbox, { filename: 'index.html' });
    sandbox.toast = (msg, kind) => { toasts.push({ msg, kind }); };
    await sleep(600); // init(): openDB, loadLogs (209), fbInit (one sign-in attempt)

    check('sign-in was attempted once at startup', signInCalls === 1, 'calls=' + signInCalls);
    check('no signed-in user yet (slow sign-in)', authMock.currentUser === null);
    check('Cloud still empty while sign-in is pending', cloudLogs.size === 0);

    // 1. The 30s interval retries the sign-in when there is no signed-in user.
    check('30s interval was registered', typeof intervalCb === 'function');
    intervalCb();
    await sleep(300);
    check('interval retried the sign-in', signInCalls === 2, 'calls=' + signInCalls);
    check('Cloud still empty after the retry (sign-in not landed yet)', cloudLogs.size === 0);

    // 2. Sync now also retries the sign-in.
    getEl('set-sync-now').click();
    await sleep(300);
    check('Sync now retried the sign-in', signInCalls === 3, 'calls=' + signInCalls);

    // 4. When the retried sign-in lands, the migration moves 209 to the Cloud.
    sandbox.setTab('settings');
    await sleep(200);
    triggerAuth();
    await sleep(1200);
    check('sign-in landed and the listener attached', snapshotAttached === true);
    check('migration moved 209 to the Cloud after sign-in', cloudLogs.has('test-209'));
    check('Settings counts now show nothing waiting to sync', /Waiting to sync: 0/.test(getEl('set-sync-counts').textContent), 'counts=' + getEl('set-sync-counts').textContent);
    check('Settings status now shows connected', /connected/.test(getEl('set-sync-status').textContent), 'status=' + getEl('set-sync-status').textContent);

    // 3. No more sign-in retries once signed in.
    const callsBefore = signInCalls;
    intervalCb();
    await sleep(300);
    check('interval does not retry sign-in once signed in', signInCalls === callsBefore, 'calls=' + signInCalls);
    getEl('set-sync-now').click();
    await sleep(300);
    check('Sync now does not retry sign-in once signed in', signInCalls === callsBefore, 'calls=' + signInCalls);

    // 5. Settings page still works end to end.
    check('Settings tab shows the settings view', !hasClass('settings-view', 'hidden'));
    getEl('set-theme-light').click();
    await sleep(200);
    check('theme switch still works', docEl.getAttribute('data-theme') === 'light' && lsData['ml_theme'] === 'light');
    getEl('set-theme-dark').click();
    await sleep(200);
    toasts.length = 0; createdUrls.length = 0;
    getEl('set-backup-btn').click();
    await sleep(400);
    check('backup still exports a file', createdUrls.length === 1 && toasts.some(t => /Backup saved/i.test(t.msg)));

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    process.exit(failed ? 1 : 0);
})().catch(e => { console.error('TEST HARNESS ERROR', e); process.exit(1); });
