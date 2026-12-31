# Architecture

High-level overview of the Chinotto desktop app.

## Stack

- **Tauri 2** — desktop shell, Rust backend
- **React + TypeScript** — UI (Vite)
- **SQLite + FTS5** — local storage and full-text search

## Data model

The current Record stores **fragments** with immutable capture times, correction history, continuations, encounters and retained voice audio. The older **Entry** shape (`id`, `text`, `created_at`) remains in SQLite as a compatibility bridge for the deployed text sync contract. The current Record interface does not expose Spaces or recall themes.

## Local-first

SQLite on your machine is the source of truth for capture and search. Entry text is not sent to analytics.

**Optional sync:** when Firebase is configured and you sign in, text can sync across compatible devices. The Mac App Store build supports Sign in with Apple; configured direct macOS and Windows builds can use Google sign-in. Sync is free in the current Mac and iPhone store releases. Current clients also sync correction history and continuation links through additive [Record metadata](record-sync.md). Original audio remains local. Sync is not required for core use.

## Project layout

```
src/           React UI (features, lib, components)
src-tauri/     Rust app entry, Tauri commands, db/
docs/          Public documentation
```

Maintainer-only specs and release checklists stay local (not in the public tree).

## Frontend ↔ backend

The UI calls Rust via Tauri `invoke()`. Core flows: capture and list fragments, Find, jump-to-date, export and backup. Legacy Entry commands remain for sync compatibility.

## Updates

Direct-download macOS builds check [GitHub Releases](https://github.com/probnaya-work/chinotto/releases/latest) for signed in-app updates. Mac App Store builds update through the store. Windows beta distribution is tracked separately.


## Optional device protection

Device protection is off by default and local to each installation. System authentication opens
private reading and is required to enable or disable the setting; new capture remains available.
A native lifecycle cover protects previews before JavaScript can react. Backgrounding invalidates
the current read session, and successful answers from an older session cannot reopen it. Unsaved
wording remains in memory across a lock. This is an application access boundary, not database,
backup, export or cloud encryption. See [phase 4 verification](product-improvements.md#phase-4-local-result--15-november-2026)
for the remaining physical-device checks.


## Portable archives

Settings previews a validated Chinotto ZIP before restoring absent moment IDs. SQLite writes
are transactional and preceded by a consistent recovery copy. Original audio is staged,
verified and journaled independently; startup cleans interrupted installs before orphan audio
recovery. Imports preserve the durable model and regenerate local paths/indexes. See the
[archive contract](record-archive.md) for bounds, merge policy and compatibility.

## Actions on an open thought

The focused moment supplies the only text for contact delivery and for Ask with AI.
An authenticated, active device is required. Contact delivery uses the mobile Firestore
transaction and deterministic receipt. On ingest, an imported fragment can acquire a
contact name in its existing capture origin without changing the legacy entry or its text.
An AI answer stays in the panel until explicitly saved as a dated continuation.
The Firebase callable in europe-west1 supplies the allowance. For the isolated beta set
`VITE_CHINOTTO_AI_TESTFLIGHT=1` to use `askThoughtTestFlight`. Direct and Mac App Store
builds otherwise use `askThought` and require server support for allowance checks.
No subscription checkout is implemented in the desktop app.
