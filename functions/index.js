// MaintainLog backend for Muse.
//
// GET (key-guarded): Muse reads the due list with the x-maintain-key header.
//   ?window=N  — due within N days (default 7); overdue items are always included.
//   ?id=...    — read one log by id.
// POST (key-guarded): Muse updates a log.
//   { action: "done", id }            — mark a log completed.
//   { action: "snooze", id, hours }   — move dueAt out by hours (default 1) and
//                                        recompute the notified stages exactly the
//                                        way the service worker's Snooze button does,
//                                        so the new due time re-notifies on schedule.
// The key lives in the MAINTAIN_KEY secret, never in this repo.
// A keyless/wrong-key request gets 401; an unconfigured secret gets 503.
//
// Deploy: firebase deploy --only functions:maintain
//   (from the repo root, with .firebaserc pointing at maintain-e0368 — see README.md)
//   Deploying this function does not touch the existing planSchedule function.
"use strict";

const functions = require("firebase-functions");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");

const maintainKey = defineSecret("MAINTAIN_KEY");
admin.initializeApp();
const db = admin.firestore();

const SITE_ORIGIN = "https://arkive2025.github.io";
const COLLECTION = "logs";
const MAX_WINDOW_DAYS = 30;
const MAX_SNOOZE_HOURS = 72;
// Notification stages, copied from sw.js so a snooze from chat behaves
// exactly like the service worker's Snooze button.
const STAGES = [["day", -86400000], ["hour", -3600000], ["due", 0], ["late", 86400000]];

function setCors(req, res) {
  res.set("Access-Control-Allow-Origin", SITE_ORIGIN);
  res.set("Access-Control-Allow-Headers", "Content-Type, x-maintain-key");
  res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
}

function checkKey(req, res) {
  const key = process.env.MAINTAIN_KEY;
  if (!key) {
    res.status(503).json({ ok: false, error: "Maintain read is not configured yet." });
    return false;
  }
  if (req.headers["x-maintain-key"] !== key) {
    res.status(401).json({ ok: false, error: "unauthorized" });
    return false;
  }
  return true;
}

function parseBody(req) {
  const ct = String(req.headers["content-type"] || "");
  if (ct.includes("application/json")) {
    return req.body && typeof req.body === "object" ? req.body : {};
  }
  if (ct.includes("application/x-www-form-urlencoded")) {
    const raw = typeof req.body === "string" ? req.body : "";
    const out = {};
    for (const [k, v] of new URLSearchParams(raw)) out[k] = v;
    return out;
  }
  return req.body && typeof req.body === "object" ? req.body : {};
}

function toLog(d) {
  return { id: d.id, ...d.data() };
}

// Stages already passed for a (new) dueAt, keyed the way sw.js keys them.
// This is what the service worker writes when its Snooze button is tapped.
function snoozedNotified(dueAtIso, nowMs) {
  const due = new Date(dueAtIso).getTime();
  return STAGES.filter(([, off]) => due + off <= nowMs + 1000).map(([s]) => `${dueAtIso}|${s}`);
}

async function handleGet(req, res) {
  const id = typeof req.query.id === "string" ? req.query.id.trim() : "";
  if (id) {
    const doc = await db.collection(COLLECTION).doc(id).get();
    if (!doc.exists) return res.status(404).json({ ok: false, error: "Log not found." });
    return res.json({ ok: true, log: toLog(doc) });
  }
  const windowDays = Math.min(Math.max(parseFloat(req.query.window) || 7, 0), MAX_WINDOW_DAYS);
  const cutoff = new Date(Date.now() + windowDays * 86400000).toISOString();
  // Active logs only; sorted by dueAt in code so no composite index is needed.
  const snap = await db.collection(COLLECTION).where("status", "==", "active").limit(200).get();
  const logs = snap.docs
    .map(toLog)
    .filter((l) => !l.dueAt || l.dueAt <= cutoff)
    .sort((a, b) => (a.dueAt || "9999") < (b.dueAt || "9999") ? -1 : (a.dueAt || "9999") > (b.dueAt || "9999") ? 1 : 0);
  const now = new Date().toISOString();
  const overdue = logs.filter((l) => l.dueAt && l.dueAt < now).length;
  return res.json({ ok: true, windowDays, overdue, count: logs.length, logs });
}

async function handlePost(req, res) {
  const body = parseBody(req);
  const action = body.action;
  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!id) return res.status(400).json({ ok: false, error: "A log id is required." });
  if (action !== "done" && action !== "snooze") {
    return res.status(400).json({ ok: false, error: "Action must be done or snooze." });
  }
  const ref = db.collection(COLLECTION).doc(id);
  const doc = await ref.get();
  if (!doc.exists) return res.status(404).json({ ok: false, error: "Log not found." });
  const now = new Date();
  const updatedAt = now.toISOString();
  let update;
  if (action === "done") {
    update = { status: "completed", updatedAt };
  } else {
    const hours = Math.min(Math.max(parseFloat(body.hours) || 1, 0.5), MAX_SNOOZE_HOURS);
    const dueAt = new Date(now.getTime() + hours * 3600000).toISOString();
    update = { dueAt, notified: snoozedNotified(dueAt, now.getTime()), updatedAt };
  }
  await ref.update(update);
  const after = await ref.get();
  return res.json({ ok: true, log: toLog(after) });
}

exports.maintain = functions.runWith({ secrets: [maintainKey] }).https.onRequest((req, res) => {
  setCors(req, res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  if (!checkKey(req, res)) return;
  if (req.method === "GET") {
    return handleGet(req, res).catch((e) => {
      functions.logger.error("maintain read failed", e);
      return res.status(500).json({ ok: false, error: "Could not read logs." });
    });
  }
  if (req.method === "POST") {
    return handlePost(req, res).catch((e) => {
      functions.logger.error("maintain write failed", e);
      return res.status(500).json({ ok: false, error: "Could not update the log." });
    });
  }
  return res.status(405).json({ ok: false, error: "Method not allowed." });
});
