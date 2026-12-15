/* Tests for MaintainLog popup Google sign-in (Dec 15, 2026).
 * Runs the real auth functions extracted from index.html against mocks.
 * No real Firebase, credentials, data, or photos are touched. */
const fs = require('fs');
const vm = require('vm');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const sw = fs.readFileSync(path.join(__dirname, 'sw.js'), 'utf8');
let passed = 0, failed = 0;
function check(name, ok) {
    console.log((ok ? 'PASS' : 'FAIL') + ': ' + name);
    ok ? passed++ : failed++;
}
function between(start, end) {
    const a = html.indexOf(start), b = html.indexOf(end, a);
    if (a < 0 || b < 0) throw new Error('extract failed: ' + start);
    return html.slice(a, b);
}
const authCode = between('function googleUser()', '/* Sign out detaches');
const fbInitCode = between('function fbInit()', "\ndocument.getElementById('signin-google-btn')");

function el(hidden) {
    const classes = new Set(hidden ? ['hidden'] : []);
    return {
        disabled: false, textContent: '', style: {},
        classList: {
            add: c => classes.add(c),
            remove: c => classes.delete(c),
            contains: c => classes.has(c),
            toggle: (c, on) => on ? classes.add(c) : classes.delete(c)
        }
    };
}

function makeContext(opts = {}) {
    const els = {
        'signin-overlay': el(false),
        'signin-google-btn': el(false),
        'signin-loading': el(true),
        'signin-error': el(true),
        'vm-status': el(false)
    };
    const calls = { popup: 0, redirect: 0, redirectResult: 0, init: 0, attach: 0, signOut: 0 };
    let timerFn = null, timerMs = null;
    const auth = {
        currentUser: opts.user || null,
        signInWithPopup: async () => {
            calls.popup++;
            if (opts.popup) return opts.popup(auth);
            auth.currentUser = { uid: 'u1', isAnonymous: false };
            return { user: auth.currentUser };
        },
        signInWithRedirect: async () => { calls.redirect++; },
        getRedirectResult: async () => { calls.redirectResult++; return null; },
        onAuthStateChanged: cb => { auth._cb = cb; },
        signOut: async () => { calls.signOut++; auth.currentUser = null; }
    };
    function GoogleAuthProvider() {}
    const collection = () => ({
        limit: () => ({ get: async () => ({}) }),
        onSnapshot: () => () => {}
    });
    const ctx = {
        console: { warn() {}, log() {} },
        document: { getElementById: id => els[id] || null },
        window: {
            ML_FIREBASE: { projectId: 'test' },
            matchMedia: () => ({ matches: !!opts.standalone })
        },
        navigator: { standalone: !!opts.standalone },
        setTimeout: (fn, ms) => { timerFn = fn; timerMs = ms; return 1; },
        clearTimeout: () => {},
        fbProblem: () => opts.problem || '',
        firebase: {
            apps: opts.appReady === false ? [] : [{}],
            initializeApp: () => { calls.init++; ctx.firebase.apps.push({}); },
            auth: Object.assign(() => auth, { GoogleAuthProvider }),
            firestore: () => ({ collection })
        },
        fbPromise: null, fdb: null, fbError: '', vendors: [], firstVendors: true,
        logs: [], attachLogsListener: () => { calls.attach++; },
        renderVendorOptions() {}, renderVendorList() {}, scheduleRender() {},
        syncJob() {}, applyJob() {}
    };
    vm.createContext(ctx);
    vm.runInContext(authCode + '\n' + fbInitCode, ctx);
    return { ctx, els, calls, auth, fireTimer: () => timerFn && timerFn(), timerMs: () => timerMs };
}

(async () => {
    check('no redirect sign-in anywhere in index.html', !html.includes('signInWithRedirect'));
    check('dead redirect-result handling removed', !html.includes('getRedirectResult'));
    check('exactly one popup sign-in call', (html.match(/signInWithPopup/g) || []).length === 1);
    check('sign-in button is not disabled in markup', /id="signin-google-btn"(?![^>]*\bdisabled\b)/.test(html));
    check('service worker cache is v9, not main v7 or PR #19 v8', sw.includes("const CACHE = 'maintainlog-v9';"));
    check('service worker static-CDN allowlist intact', sw.includes('const CDN_OK =') && sw.includes('if (!CDN_OK.test(u.hostname)) return;'));
    check('own files stay network-first', sw.includes("fetch(e.request, { cache: 'no-cache' })"));

    for (const standalone of [true, false]) {
        const t = makeContext({ standalone });
        await t.ctx.startGoogleSignIn();
        const label = standalone ? 'installed app' : 'browser tab';
        check(label + ' uses popup once', t.calls.popup === 1);
        check(label + ' never uses redirect', t.calls.redirect === 0 && t.calls.redirectResult === 0);
        check(label + ' hides login after success', t.els['signin-overlay'].classList.contains('hidden'));
        check(label + ' button usable and spinner clear after success',
            !t.els['signin-google-btn'].disabled && t.els['signin-loading'].classList.contains('hidden'));
    }

    const early = makeContext({ standalone: true, appReady: false });
    await early.ctx.startGoogleSignIn();
    check('button works before fbInit by initializing Firebase app', early.calls.init === 1 && early.calls.popup === 1);

    const errors = [
        ['auth/popup-blocked', 'popup blocked'],
        ['auth/popup-closed-by-user', 'closed before it finished'],
        ['auth/cancelled-popup-request', 'already open'],
        ['auth/network-request-failed', 'Check your connection'],
        ['auth/unauthorized-domain', 'unauthorized domain'],
        ['auth/internal-error', 'auth/internal-error']
    ];
    for (const [code, needle] of errors) {
        const t = makeContext({ standalone: true, popup: async () => { throw { code }; } });
        await t.ctx.startGoogleSignIn();
        check(code + ' shows a plain visible error',
            !t.els['signin-error'].classList.contains('hidden') && t.els['signin-error'].textContent.includes(needle));
        check(code + ' re-enables button, clears spinner, no redirect fallback',
            !t.els['signin-google-btn'].disabled && t.els['signin-loading'].classList.contains('hidden') && t.calls.redirect === 0);
    }

    const missing = makeContext({ problem: 'Firebase library not loaded' });
    await missing.ctx.startGoogleSignIn();
    check('Firebase not loaded shows error and re-enables button',
        missing.els['signin-error'].textContent.includes('could not load') && !missing.els['signin-google-btn'].disabled);

    let release;
    const slow = makeContext({
        standalone: true,
        popup: auth => new Promise(res => { release = () => { auth.currentUser = { uid: 'u1', isAnonymous: false }; res({}); }; })
    });
    const pending = slow.ctx.startGoogleSignIn();
    check('slow popup notice is scoped to 45 seconds', slow.timerMs() === 45000);
    slow.fireTimer();
    check('stuck popup re-enables button with still-waiting message',
        !slow.els['signin-google-btn'].disabled && slow.els['signin-error'].textContent.includes('Still waiting for Google'));
    release();
    await pending;
    check('slow real sign-in can still land after notice', slow.els['signin-overlay'].classList.contains('hidden'));

    const remembered = makeContext({ user: { uid: 'u1', isAnonymous: false } });
    await remembered.ctx.fbInit();
    remembered.auth._cb(remembered.auth.currentUser);
    check('remembered Google user enters and attaches data listener',
        remembered.els['signin-overlay'].classList.contains('hidden') && remembered.calls.attach >= 1);
    check('fbInit does not ask for a redirect result', remembered.calls.redirectResult === 0);

    const signedOut = makeContext({});
    await signedOut.ctx.fbInit();
    signedOut.auth._cb(null);
    check('no user shows login', !signedOut.els['signin-overlay'].classList.contains('hidden'));

    const anon = makeContext({ user: { uid: 'a1', isAnonymous: true } });
    await anon.ctx.fbInit();
    check('stale anonymous session is signed out', anon.calls.signOut === 1);

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
