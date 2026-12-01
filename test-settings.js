/* Functional tests for the MaintainLog Settings page (PR: settings).
 * A Settings tab holds the controls that used to live in the header:
 * Sync (status + Sync now), Save (Cloud + Phone / Phone only),
 * Appearance (Dark / Light), Import / Export (Backup / Restore).
 * The header Backup / Restore / theme buttons are removed.
 * The change must:
 *  1. Show the Settings view (and hide the others + the FAB) on setTab('settings').
 *  2. Render sync status (not connected / signing in / connected) and counts.
 *  3. Turn Cloud save OFF: detach the listener, dbPut stops writing to Cloud.
 *  4. Turn Cloud save back ON: re-attach, flush, unsynced logs reach the Cloud.
 *  5. Sync now pushes an unsynced log to the Cloud.
 *  6. Theme buttons switch Dark / Light and persist ml_theme.
 *  7. Backup button exports a file; Restore button opens the file picker.
 *  8. The old header buttons (bk-btn / rs-btn / theme-btn) are gone from the HTML.
 */
const fs = require('fs');
const vm = require('vm');

const html = fs.readFileSync('/home/hatch/workspace/maintainlog-settings/index.html', 'utf8');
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
const cloudDeletes = [];
let firestoreShouldFail = false;
let snapshotCb = null;
let snapshotAttached = false;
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

// ---------- Firebase auth mock ----------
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

// ---------- localStorage mock ----------
const lsData = {};
const localStorageMock = {
    getItem: (k) => (k in lsData ? lsData[k] : null),
    setItem: (k, v) => { lsData[k] = String(v); },
    removeItem: (k) => { delete lsData[k]; }
};

// ---------- Capable DOM mock (elements tracked by id, classList is real) ----------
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
// Tab buttons (Logs, Make Ready, Bookings, Items, Calendar, Settings).
const tabBtns = ['logs', 'makeready', 'bookings', 'items', 'calendar', 'settings'].map(t => {
    const b = new El('tab-' + t);
    b.dataset.tab = t;
    return b;
});
const docEl = new El('documentElement');
const toasts = [];
const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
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
    await sleep(600); // init(): openDB, loadLogs (209), fbInit

    // 8. Old header buttons are gone from the HTML; settings controls exist.
    check('header Backup button removed', !/id="bk-btn"/.test(html));
    check('header Restore button removed', !/id="rs-btn"/.test(html));
    check('header theme button removed', !/id="theme-btn"/.test(html));
    check('Settings tab button exists', /data-tab="settings"/.test(html));
    check('settings view exists with all four sections', /id="settings-view"/.test(html) && /Sync now/.test(html) && /set-save-cloud/.test(html) && /set-theme-dark/.test(html) && /set-backup-btn/.test(html));

    // 1. Settings tab shows the settings view, hides the others and the FAB.
    sandbox.setTab('settings');
    await sleep(200);
    check('settings view shown on Settings tab', !hasClass('settings-view', 'hidden'), 'classes=' + [...getEl('settings-view')._classes].join(','));
    check('logs view hidden on Settings tab', hasClass('logs-view', 'hidden'));
    check('items/calendar/bookings views hidden on Settings tab', hasClass('items-view', 'hidden') && hasClass('cal-view', 'hidden') && hasClass('book-view', 'hidden'));
    check('FAB hidden on Settings tab', hasClass('fab', 'hidden'));
    check('Settings tab button is active', tabBtns.find(b => b.dataset.tab === 'settings').classList.contains('on'));

    // 2. renderSettings: signing in before auth; counts from the phone cache.
    sandbox.renderSettings();
    check('sync status is "signing in" before auth', /signing in/.test(getEl('set-sync-status').textContent), 'status=' + getEl('set-sync-status').textContent);
    check('counts show 1 log on phone, 1 waiting to sync', /Logs on this phone: 1/.test(getEl('set-sync-counts').textContent) && /Waiting to sync: 1/.test(getEl('set-sync-counts').textContent), 'counts=' + getEl('set-sync-counts').textContent);

    // Auth: listener attaches; migration moves 209 to the Cloud.
    triggerAuth();
    await sleep(1200);
    sandbox.renderSettings();
    check('sync status is "connected" after auth', /connected/.test(getEl('set-sync-status').textContent), 'status=' + getEl('set-sync-status').textContent);
    check('migration moved 209 to the Cloud after auth', cloudLogs.has('test-209'));
    check('no logs waiting to sync after migration', /Waiting to sync: 0/.test(getEl('set-sync-counts').textContent), 'counts=' + getEl('set-sync-counts').textContent);
    check('Cloud-save toggle defaults to Cloud + Phone', hasClass('set-save-cloud', 'on') && !hasClass('set-save-phone', 'on'));

    // 3. Cloud save OFF: listener detaches; dbPut stops writing to the Cloud.
    sandbox.setCloudSave(false);
    await sleep(300);
    check('Cloud save OFF detaches the listener', snapshotAttached === false, 'attached=' + snapshotAttached);
    check('Cloud-save toggle shows Phone only', !hasClass('set-save-cloud', 'on') && hasClass('set-save-phone', 'on'));
    check('Cloud save OFF persisted', lsData['ml_cloud_save'] === 'off');
    const log214 = {
        id: 'test-214', apartment: '214', task: 'Phone-only log', type: 'log',
        requestedBy: '', status: 'active', dueAt: new Date(now + 3600000).toISOString(),
        pinned: false, moveIn: null, urgent: false, needsPaint: false, needsClean: false,
        vendor: null, checks: null, notified: [], images: [],
        createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString()
    };
    await sandbox.dbPut(JSON.parse(JSON.stringify(log214)));
    await sleep(400);
    check('dbPut with Cloud save OFF did not write to the Cloud', !cloudLogs.has('test-214'));
    check('dbPut with Cloud save OFF still saved to the phone cache', idbData.logs.has('test-214'));
    check('dbPut with Cloud save OFF still shows the log in the list', getLogsArray().some(l => l.id === 'test-214'));

    // 4. Cloud save back ON: listener re-attaches; the phone-only log syncs up.
    sandbox.setCloudSave(true);
    await sleep(1200);
    check('Cloud save ON re-attaches the listener', snapshotAttached === true, 'attached=' + snapshotAttached);
    check('phone-only log reached the Cloud after turning save back on', cloudLogs.has('test-214'), 'cloud=' + JSON.stringify([...cloudLogs.keys()]));
    check('Cloud save ON persisted', lsData['ml_cloud_save'] === 'on');

    // 5. Sync now pushes an unsynced log to the Cloud.
    // Make 214 unsynced again by clearing its flag in the array, then sync.
    const arr214 = getLogsArray().find(l => l.id === 'test-214');
    if (arr214) { arr214.logSynced = false; arr214.logSig = null; }
    cloudLogs.delete('test-214');
    getEl('set-sync-now').click();
    await sleep(800);
    check('Sync now pushed the unsynced log to the Cloud', cloudLogs.has('test-214'));
    check('Sync now showed a toast', toasts.some(t => /Sync started/i.test(t.msg)), 'toasts=' + JSON.stringify(toasts));

    // 6. Theme buttons switch Dark / Light and persist.
    getEl('set-theme-light').click();
    await sleep(200);
    check('Light theme sets data-theme=light', docEl.getAttribute('data-theme') === 'light');
    check('Light theme persisted in ml_theme', lsData['ml_theme'] === 'light');
    check('Light theme button is active', hasClass('set-theme-light', 'on') && !hasClass('set-theme-dark', 'on'));
    getEl('set-theme-dark').click();
    await sleep(200);
    check('Dark theme removes data-theme', docEl.getAttribute('data-theme') === null);
    check('Dark theme persisted in ml_theme', lsData['ml_theme'] === 'dark');
    check('Dark theme button is active', hasClass('set-theme-dark', 'on') && !hasClass('set-theme-light', 'on'));

    // 7. Backup exports a file; Restore opens the file picker.
    toasts.length = 0; createdUrls.length = 0;
    getEl('set-backup-btn').click();
    await sleep(400);
    check('Backup button created a download', createdUrls.length === 1, 'urls=' + createdUrls.length);
    check('Backup button showed a success toast', toasts.some(t => /Backup saved/i.test(t.msg)), 'toasts=' + JSON.stringify(toasts));
    clickedIds.length = 0;
    getEl('set-restore-btn').click();
    await sleep(200);
    check('Restore button opened the file picker', clickedIds.includes('rs-file'), 'clicked=' + JSON.stringify(clickedIds));

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    process.exit(failed ? 1 : 0);
})().catch(e => { console.error('TEST HARNESS ERROR', e); process.exit(1); });
