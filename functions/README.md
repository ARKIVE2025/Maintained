# MaintainLog functions

Backend for Muse to read the MaintainLog due list and update logs from chat.
It follows the Foxtrot `quote` function's pattern (v1 `onRequest`, Node 22,
key in a Secret Manager secret, Admin SDK).

## The function

`maintain` — key-guarded HTTPS endpoint. The key is sent as the
`x-maintain-key` header. No key (or a wrong key) gets 401; a missing secret
gets 503.

- `GET /maintain?window=N` — active logs due within N days (default 7);
  overdue items are always included. Also returns the overdue count.
  `GET /maintain?id=...` reads one log.
- `POST /maintain` with `{ action: "done", id }` — marks a log completed.
- `POST /maintain` with `{ action: "snooze", id, hours }` — moves the due
  date out by `hours` (default 1, max 72) and recomputes the notified
  stages exactly the way the service worker's Snooze button does, so the
  new due time re-notifies on schedule instead of firing at once.

It reads and writes the Firestore `logs` collection — the same collection
the app's logs sync (PR #1) mirrors the phone's logs into. The app picks
up a change through its `logs` listener and updates its own copy, so the
service worker stops notifying for a completed or snoozed log.

Live URL after deploy:
`https://us-central1-maintain-e0368.cloudfunctions.net/maintain`

## The key

The key lives in the `MAINTAIN_KEY` secret, never in this repo. Set it
before the first deploy (or right after — the function returns 503 until
the secret exists):

```
firebase functions:secrets:set MAINTAIN_KEY
```

Paste a long random value when prompted. The same value must be stored in
Muse's secure connection for the MaintainLog connector — it is the only
credential that lets Muse call this endpoint.

## Deploy

From the repo root:

```
firebase deploy --only functions:maintain
```

This deploys only the `maintain` function. It does not touch the existing
`planSchedule` function. The project is `maintain-e0368` (see `.firebaserc`).

## Local check

```
cd functions && npm install && node --check index.js
```
