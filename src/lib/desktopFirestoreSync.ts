import { getApp, getApps, initializeApp, type FirebaseApp } from "firebase/app";
import {
  beforeAuthStateChanged,
  getAuth,
  linkWithCredential,
  onAuthStateChanged,
  onIdTokenChanged,
  OAuthProvider,
  reauthenticateWithCredential,
  signInWithCredential,
  signOut,
  type User,
} from "firebase/auth";
import {
  collection,
  deleteDoc,
  doc,
  getDocFromServer,
  getDocs,
  getDocsFromServer,
  initializeFirestore,
  limit,
  memoryLocalCache,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  runTransaction,
  writeBatch,
  startAfter,
  Timestamp,
  where,
  type CollectionReference,
  type DocumentData,
  type Firestore,
  type Query,
  type QueryDocumentSnapshot,
} from "firebase/firestore";
import {
  clearSyncTombstoneOutboxAll,
  deleteLocalEntriesForSync,
  enqueueSyncTombstone,
  getEntryTheme,
  ingestFirestoreEntries,
  listEntries,
  listSyncTombstoneOutbox,
  listDueSyncTombstoneOutbox,
  removeSyncTombstoneOutbox,
  type EntryTheme,
} from "@/features/entries/entryApi";
import type { Entry } from "@/types/entry";
import { getFirebaseWebOptions, isFirebaseSyncConfigured } from "./firebaseConfig";
import { isFirestoreDocumentTombstoned } from "./firestoreTombstone";
import {
  parseEntryThemeField,
  partitionUserThemeDocs,
  toFirestoreEntryThemeWire,
  USER_THEME_QUERY_LIMIT,
} from "./firestoreSyncTheme";
import {
  applyRemoteEntryTheme,
  applyRemoteUserThemeTombstones,
  clearSyncUserThemeOutboxAll,
  ingestRemoteUserThemes,
} from "./themeSyncApi";
import { backfillLocalThemesToRemote } from "./themeSyncBackfill";
import { flushSyncUserThemeOutbox } from "./userThemeFlush";
import { isThemesEnabled } from "./themeSettings";
import { ingestDesktopRecordMetadata } from "./recordMetadataSync";
import { canSyncOnDesktopDevice, pauseDesktopDeviceSync } from "./syncDevices";

async function applyRecordMetadataRows(rows: SyncIngestRow[]): Promise<boolean> {
  let changed = false;
  for (const row of rows) {
    if (row.record === undefined) continue;
    try {
      if (await ingestDesktopRecordMetadata(row.id, row.text, row.createdAt, row.record)) changed = true;
    } catch (error) {
      console.warn('[Chinotto sync] Record metadata not applied', row.id,
        error instanceof Error ? error.message : 'invalid metadata');
    }
  }
  return changed;
}

/** Shape of `OAuthCredential.toJSON()` from the OAuth bridge webview (Apple redirect). */
export type BridgedOAuthCredentialJson = {
  providerId: string;
  signInMethod: string;
  idToken?: string;
  accessToken?: string;
  secret?: string;
  nonce?: string;
  pendingToken?: string | null;
};

const INGEST_PAGE_SIZE = 500;
/** One-shot upload of pre-sync local rows to Firestore (per Firebase uid). */
const LOCAL_FIRESTORE_UPLOAD_UID_KEY = "chinotto_local_entries_firestore_upload_v1_uid";
const RECORD_ACCOUNT_UID_KEY = "chinotto_sync_record_owner_v1";
export const RECORD_PROFILE_MISMATCH =
  "This device’s Record is linked to another cloud profile. Use its existing sign-in.";

export function desktopRecordAccountUid(includeLegacyUpload = false): string | null {
  return localStorage.getItem(RECORD_ACCOUNT_UID_KEY) ??
    (includeLegacyUpload ? localStorage.getItem(LOCAL_FIRESTORE_UPLOAD_UID_KEY) : null);
}

export function setDesktopRecordAccountUid(uid: string | null) {
  if (uid === null) localStorage.removeItem(RECORD_ACCOUNT_UID_KEY);
  else localStorage.setItem(RECORD_ACCOUNT_UID_KEY, uid);
}

const LOCAL_UPLOAD_BATCH_SIZE = 25;
let localUploadInFlight: Promise<void> | null = null;
/** Tombstones are queried separately so deletes on older entries (outside the recent ingest window) still apply locally. */
const TOMBSTONE_QUERY_LIMIT = 1000;
/**
 * Desktop sync modal **gate** (`sync_desktop_sessions/{ds}`) only: poll interval.
 * Fewer watch streams on that path mitigates Firestore INTERNAL ASSERTION b815/ca9 in embedded WebKit.
 */
const SYNC_MODAL_GATE_POLL_MS = 2500;

const FIRESTORE_RULES_SYNC_MODAL_HINT =
  "Firestore Security Rules must allow: (1) anyone may read sync_desktop_sessions/{sessionId}; " +
  "(2) signed-in users may read/write users/{userId} when request.auth.uid == userId. " +
  "Paste rules from chinotto-mobile docs/internal/sync/sync.md (Security Rules) and Publish in Firebase Console.";

function isFirestorePermissionDenied(e: unknown): boolean {
  if (e && typeof e === "object" && "code" in e) {
    const c = String((e as { code: string }).code);
    return c === "permission-denied";
  }
  return false;
}

/** Firestore rejected the request as this client (e.g. after Firebase Auth user was deleted elsewhere). */
export function isFirestoreSessionAccessLostError(e: unknown): boolean {
  if (e && typeof e === "object" && "code" in e) {
    const c = String((e as { code: string }).code);
    // `permission-denied` means the signed-in user is not allowed to access one particular
    // Firestore path. It can be caused by a missing rule for a newly added collection and must
    // never destroy an otherwise valid Apple/Firebase session. Only Firebase's explicit
    // `unauthenticated` response proves that the auth session itself is gone.
    return c === "unauthenticated";
  }
  return false;
}

/**
 * Doc ids from the latest tombstone-query snapshot. Firestore already filtered `deletedAt != null`;
 * we trust the query result even when `instanceof Timestamp` / tombstone heuristics fail (duplicate SDK
 * bundles, plain `{ seconds }` shapes). Also used to block ingest from re-adding rows on stale cache.
 */
let lastTombstoneQueryDocIds: ReadonlySet<string> = new Set();

/** Throttle for getDocs tombstone reconcile (onSnapshot can be unreliable in some webviews). */
let lastTombstoneGetDocsAt = 0;

let appSingleton: FirebaseApp | null = null;
let dbSingleton: Firestore | null = null;

export function getOrInitApp(): FirebaseApp {
  if (appSingleton) {
    return appSingleton;
  }
  if (getApps().length > 0) {
    appSingleton = getApp();
    return appSingleton;
  }
  appSingleton = initializeApp(getFirebaseWebOptions());
  return appSingleton;
}

export function getOrInitFirestore(): Firestore {
  if (dbSingleton) {
    return dbSingleton;
  }
  dbSingleton = initializeFirestore(getOrInitApp(), {
    localCache: memoryLocalCache(),
  });
  return dbSingleton;
}

export type SyncIngestRow = {
  id: string;
  text: string;
  createdAt: string;
  theme?: EntryTheme | null;
  record?: unknown;
  sharedFrom?: string;
};

/** Exported for tests. Converts Firestore `createdAt` wire shapes to RFC3339 for Rust `ingest_firestore_entries`. */
export function normalizeFirestoreCreatedAtForIngest(value: unknown): string | null {
  if (value == null) {
    return null;
  }
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }
  if (typeof value === "object" && value !== null) {
    const o = value as Record<string, unknown>;
    if (typeof o.toDate === "function") {
      const d = (o as { toDate: () => Date }).toDate();
      if (d instanceof Date && !Number.isNaN(d.getTime())) {
        return d.toISOString();
      }
      return null;
    }
    if (typeof o.seconds === "number" && Number.isFinite(o.seconds)) {
      const nano =
        typeof o.nanoseconds === "number" && Number.isFinite(o.nanoseconds)
          ? o.nanoseconds
          : 0;
      return new Date(o.seconds * 1000 + nano / 1e6).toISOString();
    }
  }
  return null;
}

function partitionFirestoreSnapshotDocs(
  docs: QueryDocumentSnapshot<DocumentData>[]
): { tombstonedIds: string[]; activeRows: SyncIngestRow[] } {
  const tombstonedIds: string[] = [];
  const activeRows: SyncIngestRow[] = [];
  for (const d of docs) {
    const data = d.data();
    if (isFirestoreDocumentTombstoned(data)) {
      tombstonedIds.push(d.id);
      continue;
    }
    const text = typeof data.text === "string" ? data.text : "";
    if (!text.trim()) {
      continue;
    }
    const createdAt = normalizeFirestoreCreatedAtForIngest(data.createdAt);
    if (!createdAt) {
      continue;
    }
    const row: SyncIngestRow = { id: d.id, text, createdAt };
    if (typeof data.sharedFrom === "string" && data.sharedFrom.trim() && data.sharedFrom.length <= 80) {
      row.sharedFrom = data.sharedFrom.trim();
    }
    if (data.record !== undefined) row.record = data.record;
    const theme = parseEntryThemeField(data);
    if (theme !== undefined) {
      row.theme = theme;
    }
    activeRows.push(row);
  }
  return { tombstonedIds, activeRows };
}

async function applyIngestEntryThemes(rows: SyncIngestRow[]): Promise<boolean> {
  if (!isThemesEnabled()) {
    return false;
  }
  let changed = false;
  for (const row of rows) {
    if (row.theme === undefined) {
      continue;
    }
    try {
      if (await applyRemoteEntryTheme(row.id, row.theme)) {
        changed = true;
      }
    } catch (e) {
      if (import.meta.env.DEV) {
        console.error("[chinotto sync] entry theme apply failed", row.id, e);
      }
    }
  }
  return changed;
}

function userThemesCollection(db: Firestore, uid: string): CollectionReference<DocumentData> {
  return collection(db, "users", uid, "user_themes");
}

function userThemeIngestQuery(coll: CollectionReference<DocumentData>) {
  return query(coll, orderBy("updatedAt", "desc"), limit(USER_THEME_QUERY_LIMIT));
}

function userThemeTombstoneQuery(coll: CollectionReference<DocumentData>) {
  return query(
    coll,
    where("deletedAt", "!=", null),
    orderBy("deletedAt", "desc"),
    limit(USER_THEME_QUERY_LIMIT)
  );
}

async function applyRemoteUserThemeSnapshot(
  docs: QueryDocumentSnapshot<DocumentData>[],
  onIngested: () => void
): Promise<void> {
  if (!isThemesEnabled()) {
    return;
  }
  const { tombstonedIds, activeRows } = partitionUserThemeDocs(
    docs.map((d) => ({ id: d.id, data: () => d.data() }))
  );
  let changed = false;
  if (tombstonedIds.length > 0) {
    try {
      const removed = await applyRemoteUserThemeTombstones(tombstonedIds);
      if (removed > 0) {
        changed = true;
      }
    } catch (e) {
      if (import.meta.env.DEV) {
        console.error("[chinotto sync] user theme tombstone apply failed", e);
      }
    }
  }
  if (activeRows.length > 0) {
    try {
      const applied = await ingestRemoteUserThemes(activeRows);
      if (applied > 0) {
        changed = true;
      }
    } catch (e) {
      if (import.meta.env.DEV) {
        console.error("[chinotto sync] user theme ingest failed", e);
      }
    }
  }
  if (changed) {
    onIngested();
  }
}

async function applyRemoteTombstonesById(ids: string[]): Promise<number> {
  if (ids.length === 0) {
    return 0;
  }
  try {
    return await deleteLocalEntriesForSync(ids);
  } catch (e) {
    console.error("[chinotto sync] tombstone apply failed", e);
    return 0;
  }
}

function tombstoneQuery(coll: CollectionReference<DocumentData>) {
  return query(
    coll,
    where("deletedAt", "!=", null),
    orderBy("deletedAt", "desc"),
    limit(TOMBSTONE_QUERY_LIMIT)
  );
}

/**
 * One-shot server read of tombstoned doc ids (same query as the tombstone listener).
 * Backs up onSnapshot when the listener errors, never attaches, or misses updates in Tauri.
 */
/**
 * Paginated `getDocs` for active-shaped docs outside the live `limit(500)` window (mobile parity).
 * Idempotent with `INSERT OR IGNORE`; respects tombstone query ids and per-doc tombstone field.
 */
async function runFirestoreIngestBackfill(
  coll: CollectionReference<DocumentData>,
  shouldAbort: () => boolean,
  onSessionAccessLost?: () => void
): Promise<boolean> {
  let lastDoc: QueryDocumentSnapshot<DocumentData> | null = null;
  let readFromServer = true;

  while (!shouldAbort()) {
    const q: Query<DocumentData> = lastDoc
      ? query(
          coll,
          orderBy("createdAt", "desc"),
          startAfter(lastDoc),
          limit(INGEST_PAGE_SIZE)
        )
      : query(coll, orderBy("createdAt", "desc"), limit(INGEST_PAGE_SIZE));

    let snap;
    try {
      snap = await getDocs(q);
    } catch (e) {
      console.error("[chinotto sync] ingest backfill getDocs failed", e);
      if (isFirestoreSessionAccessLostError(e)) {
        onSessionAccessLost?.();
      }
      return false;
    }
    if (shouldAbort()) {
      return false;
    }
    readFromServer &&= !snap.metadata.fromCache;
    if (snap.empty) {
      break;
    }

    const docs = snap.docs as QueryDocumentSnapshot<DocumentData>[];
    lastDoc = docs[docs.length - 1]!;
    const { tombstonedIds, activeRows } = partitionFirestoreSnapshotDocs(docs);
    await applyRemoteTombstonesById(tombstonedIds);
    if (shouldAbort()) {
      return false;
    }
    const activeRowsSafe = activeRows.filter((r) => !lastTombstoneQueryDocIds.has(r.id));
    if (activeRowsSafe.length > 0) {
      try {
        await ingestFirestoreEntries(activeRowsSafe);
        await applyRecordMetadataRows(activeRowsSafe);
        await applyIngestEntryThemes(activeRowsSafe);
      } catch (e) {
        if (import.meta.env.DEV) {
          console.error("[chinotto sync] ingest backfill batch failed", e);
        }
        return false;
      }
    }

    if (snap.docs.length < INGEST_PAGE_SIZE) {
      break;
    }
  }

  return readFromServer && !shouldAbort();
}

async function pullTombstonesFromServer(
  coll: CollectionReference<DocumentData>,
  onIngested: () => void,
  stillSyncing: () => boolean,
  options: { force?: boolean; minIntervalMs?: number; onSessionAccessLost?: () => void } = {}
): Promise<void> {
  if (!stillSyncing()) return;
  const force = options.force ?? false;
  const minMs = options.minIntervalMs ?? 2000;
  const now = Date.now();
  if (!force && now - lastTombstoneGetDocsAt < minMs) {
    return;
  }
  lastTombstoneGetDocsAt = now;
  try {
    let cursor: QueryDocumentSnapshot<DocumentData> | null = null;
    const seen = new Set<string>();
    for (;;) {
      const page: Query<DocumentData> = cursor
        ? query(coll, where("deletedAt", "!=", null), orderBy("deletedAt", "desc"), startAfter(cursor), limit(TOMBSTONE_QUERY_LIMIT))
        : tombstoneQuery(coll);
      const snap = await getDocs(page);
      if (!stillSyncing()) return;
      if (snap.empty) break;
      const ids = snap.docs.map((d) => d.id);
      ids.forEach((id) => seen.add(id));
      const removed = await applyRemoteTombstonesById(ids);
      if (!stillSyncing()) return;
      if (removed > 0) onIngested();
      cursor = snap.docs[snap.docs.length - 1] as QueryDocumentSnapshot<DocumentData>;
      if (snap.docs.length < TOMBSTONE_QUERY_LIMIT) break;
    }
    lastTombstoneQueryDocIds = seen;
  } catch (e) {
    console.error("[chinotto sync] tombstone getDocs failed", e);
    if (isFirestoreSessionAccessLostError(e)) {
      options.onSessionAccessLost?.();
    }
  }
}

export type FirestoreEntryPush = {
  id: string;
  text: string;
  created_at: string;
};

/**
 * Upsert `users/{uid}/entries/{id}` so mobile (and other clients) receive new or restored thoughts.
 * Uses merge without clearing remote tombstones. Undo is local during the publication window.
 */
export async function pushEntryUpsertToFirestore(
  entry: FirestoreEntryPush,
  theme?: EntryTheme | null,
  mode: "create" | "theme" = "create",
  expectedUid?: string,
): Promise<boolean> {
  if (!isFirebaseSyncConfigured()) {
    return false;
  }
  const auth = getAuth(getOrInitApp());
  const user = auth.currentUser;
  if (!user || (expectedUid && expectedUid !== user.uid) || user.isAnonymous || !canSyncOnDesktopDevice(user.uid)) {
    return false;
  }
  const trimmed = entry.text.trim();
  if (!trimmed) {
    return false;
  }
  const ms = Date.parse(entry.created_at);
  if (Number.isNaN(ms)) {
    return false;
  }
  const db = getOrInitFirestore();
  const ref = doc(db, "users", user.uid, "entries", entry.id);
  const payload: Record<string, unknown> = {
    text: entry.text,
    createdAt: Timestamp.fromMillis(ms),
    updatedAt: serverTimestamp(),
  };
  if (isThemesEnabled() && theme !== undefined) {
    payload.theme = theme == null ? null : toFirestoreEntryThemeWire(theme);
  }
  try {
    await runTransaction(db, async tx => {
      const current = await tx.get(ref);
      if (auth.currentUser?.uid !== user.uid || !canSyncOnDesktopDevice(user.uid)) {
        throw new Error("Sync session changed");
      }
      // Never replay the legacy entries table over another client's words.
      // Authored edits use publishRecordMetadata, which merges history transactionally.
      const existing = current.data();
      if (!existing) tx.set(ref, payload, { merge: true });
      else if (existing.deletedAt == null && mode === "theme" && "theme" in payload) {
        tx.set(ref, { theme: payload.theme, updatedAt: serverTimestamp() }, { merge: true });
      }
    });
    return true;
  } catch (e) {
    if (isFirestoreSessionAccessLostError(e)) {
      void invalidateFirebaseSyncAfterRemoteSessionLost("pushEntry");
      return false;
    }
    if (import.meta.env.DEV) {
      console.warn("[chinotto sync] push entry failed", entry.id, e);
    }
    return false;
  }
}

function localFirestoreUploadDoneForUid(uid: string): boolean {
  try {
    return localStorage.getItem(LOCAL_FIRESTORE_UPLOAD_UID_KEY) === uid;
  } catch {
    return false;
  }
}

function markLocalFirestoreUploadDone(uid: string): void {
  try {
    localStorage.setItem(LOCAL_FIRESTORE_UPLOAD_UID_KEY, uid);
  } catch {
    /* ignore */
  }
}

/**
 * On first sign-in, fill only missing documents. A backfill is never an edit.
 * Skips tombstone outbox ids; runs after `flushSyncTombstoneOutbox` so deletes win.
 */
async function runLocalEntriesFirestoreBackfillUpload(
  uid: string,
  shouldAbort: () => boolean
): Promise<void> {
  if (localUploadInFlight) {
    return localUploadInFlight;
  }
  localUploadInFlight = runLocalEntriesFirestoreBackfillUploadInner(uid, shouldAbort).finally(
    () => {
      localUploadInFlight = null;
    }
  );
  return localUploadInFlight;
}

async function runLocalEntriesFirestoreBackfillUploadInner(
  uid: string,
  shouldAbort: () => boolean
): Promise<void> {
  if (localFirestoreUploadDoneForUid(uid)) {
    return;
  }
  let entries: Entry[];
  try {
    entries = await listEntries();
  } catch (e) {
    console.error("[chinotto sync] local upload list_entries failed", e);
    return;
  }
  let tombstonePending = new Set<string>();
  try {
    tombstonePending = new Set(await listSyncTombstoneOutbox());
  } catch (e) {
    console.error("[chinotto sync] local upload list tombstone outbox failed", e);
    return;
  }
  const candidates = entries.filter((e) => !tombstonePending.has(e.id));
  if (shouldAbort()) return;
  if (candidates.length === 0) {
    markLocalFirestoreUploadDone(uid);
    return;
  }

  console.log(`[chinotto sync] local upload: pushing ${candidates.length} entries to Firestore`);

  let failed = 0;
  for (let i = 0; i < candidates.length; i += LOCAL_UPLOAD_BATCH_SIZE) {
    if (shouldAbort()) {
      return;
    }
    const batch = candidates.slice(i, i + LOCAL_UPLOAD_BATCH_SIZE);
    for (const entry of batch) {
      if (shouldAbort()) {
        return;
      }
      const theme = isThemesEnabled() ? await getEntryTheme(entry.id) : undefined;
      if (shouldAbort()) return;
      const ok = await pushEntryUpsertToFirestore(
        {
          id: entry.id,
          text: entry.text,
          created_at: entry.created_at,
        },
        theme, "create", uid
      );
      if (!ok) {
        failed += 1;
        if (shouldAbort()) {
          return;
        }
      }
    }
  }

  if (shouldAbort()) return;
  if (failed > 0) {
    console.warn(
      `[chinotto sync] local upload: ${failed}/${candidates.length} entry pushes failed; will retry after next sign-in`
    );
    return;
  }

  markLocalFirestoreUploadDone(uid);
  console.log(`[chinotto sync] local upload: done (${candidates.length} entries)`);
}

/**
 * Push pre-sync local SQLite entries to Firestore once per uid. Runs on auth (not gated by sync modal).
 */
export function startLocalEntriesFirestoreUploadOnAuth(): () => void {
  if (!isFirebaseSyncConfigured()) {
    return () => {};
  }

  let auth: ReturnType<typeof getAuth>;
  try {
    auth = getAuth(getOrInitApp());
  } catch (e) {
    console.error("[chinotto sync] Firebase init failed; local upload disabled.", e);
    return () => {};
  }

  let aborted = false;

  const unsub = onAuthStateChanged(auth, (user) => {
    if (aborted || !user || user.isAnonymous) {
      return;
    }
    const uidAtStart = user.uid;
    void (async () => {
      try {
        await auth.authStateReady();
      } catch {
        /* ignore */
      }
      const stillSignedIn = () =>
        !aborted &&
        auth.currentUser != null &&
        auth.currentUser.uid === uidAtStart &&
        !auth.currentUser.isAnonymous &&
        canSyncOnDesktopDevice(uidAtStart);
      if (!stillSignedIn()) {
        return;
      }
      await flushSyncTombstoneOutbox();
      if (!stillSignedIn()) {
        return;
      }
      await runLocalEntriesFirestoreBackfillUpload(uidAtStart, () => !stillSignedIn());
    })();
  });

  return () => {
    aborted = true;
    unsub();
  };
}

let tombstoneFlushRetry: ReturnType<typeof setTimeout> | undefined;

const TOMBSTONE_UNDO_SECS = 8;

/**
 * Flush pending `{ op: "tombstone", entryId }` rows to Firestore with `deletedAt: serverTimestamp()`.
 * Replace the whole document so no text, history, links or sender name remain.
 *
 * Tombstones younger than eight seconds are skipped so `bring back` can still reach other
 * devices. Remaining young rows schedule another flush when they become due.
 */
export async function flushSyncTombstoneOutbox(): Promise<void> {
  if (!isFirebaseSyncConfigured()) {
    return;
  }
  const auth = getAuth(getOrInitApp());
  const user = auth.currentUser;
  if (!user || user.isAnonymous || !canSyncOnDesktopDevice(user.uid)) {
    return;
  }
  const db = getOrInitFirestore();
  const ids = await listDueSyncTombstoneOutbox(TOMBSTONE_UNDO_SECS);
  for (const entryId of ids) {
    if (!canSyncOnDesktopDevice(user.uid)) return;
    const ref = doc(db, "users", user.uid, "entries", entryId);
    try {
      await setDoc(ref, { deletedAt: serverTimestamp() });
      await removeSyncTombstoneOutbox(entryId);
    } catch (e) {
      if (isFirestoreSessionAccessLostError(e)) {
        void invalidateFirebaseSyncAfterRemoteSessionLost("tombstoneFlush");
        break;
      }
      if (import.meta.env.DEV) {
        console.warn("[chinotto sync] tombstone flush failed, will retry", entryId, e);
      }
    }
  }
  const stillWaiting = (await listSyncTombstoneOutbox()).filter((id) => !ids.includes(id));
  if (stillWaiting.length > 0 && tombstoneFlushRetry == null) {
    tombstoneFlushRetry = setTimeout(() => {
      tombstoneFlushRetry = undefined;
      void flushSyncTombstoneOutbox();
    }, 1000);
  }
}

/**
 * After local SQLite delete (user action): enqueue tombstone and try immediate Firestore flush.
 */
export async function notifyEntryDeletedForSync(entryId: string): Promise<void> {
  if (!isFirebaseSyncConfigured()) {
    return;
  }
  await enqueueSyncTombstone(entryId);
  await flushSyncTombstoneOutbox();
}

/**
 * Subscribe to auth + Firestore `users/{uid}/entries` (see docs/internal/sync.md; wire contract: mobile `docs/internal/sync/sync.md`).
 * Applies remote tombstones (physical local delete) and ingests active docs.
 */
export function startDesktopFirestoreIngest(
  onIngested: () => void,
  onInitialIngestFinished: (readFromServer: boolean) => void,
): () => void {
  if (!isFirebaseSyncConfigured()) {
    return () => {};
  }

  let auth: ReturnType<typeof getAuth>;
  try {
    auth = getAuth(getOrInitApp());
  } catch (e) {
    console.error("[chinotto sync] Firebase init failed; sync disabled for this session.", e);
    onInitialIngestFinished(false);
    return () => {};
  }

  let unsubIngest: (() => void) | undefined;
  let unsubTombstones: (() => void) | undefined;
  let unsubUserThemes: (() => void) | undefined;
  let unsubUserThemeTombstones: (() => void) | undefined;
  let tombstonePollTimer: ReturnType<typeof setInterval> | undefined;
  let generation = 0;

  const detachFirestoreListeners = () => {
    generation += 1;
    if (tombstonePollTimer != null) {
      clearInterval(tombstonePollTimer);
      tombstonePollTimer = undefined;
    }
    lastTombstoneQueryDocIds = new Set();
    lastTombstoneGetDocsAt = 0;
    unsubIngest?.();
    unsubIngest = undefined;
    unsubTombstones?.();
    unsubTombstones = undefined;
    unsubUserThemes?.();
    unsubUserThemes = undefined;
    unsubUserThemeTombstones?.();
    unsubUserThemeTombstones = undefined;
  };

  const unsubAuth = onAuthStateChanged(auth, (user) => {
    detachFirestoreListeners();
    if (!user || user.isAnonymous || !canSyncOnDesktopDevice(user.uid)) {
      return;
    }
    const uidAtStart = user.uid;
    const started = generation;
    const stillSignedIn = () => generation === started && canSyncOnDesktopDevice(uidAtStart);
    let coll: ReturnType<typeof collection>;
    let userThemeColl: ReturnType<typeof collection>;
    try {
      const db = getOrInitFirestore();
      coll = collection(db, "users", user.uid, "entries");
      userThemeColl = userThemesCollection(db, user.uid);
    } catch (e) {
      console.error("[chinotto sync] Firestore init failed after sign-in; ingest skipped.", e);
      onInitialIngestFinished(false);
      return;
    }

    const handleIngestSessionAccessLost = () => {
      if (!stillSignedIn()) return;
      detachFirestoreListeners();
      void invalidateFirebaseSyncAfterRemoteSessionLost("ingest");
    };

    void (async () => {
      let readFromServer = false;
      try {
        await flushSyncTombstoneOutbox();
        await flushSyncUserThemeOutbox();
        if (!stillSignedIn()) return;
        await pullTombstonesFromServer(coll, onIngested, stillSignedIn, {
          force: true,
          onSessionAccessLost: handleIngestSessionAccessLost,
        });
        if (!stillSignedIn()) return;
        readFromServer = await runFirestoreIngestBackfill(
          coll,
          () => !stillSignedIn(),
          handleIngestSessionAccessLost,
        );
      } catch (e) {
        console.error("[chinotto sync] initial ingest failed", e);
      }
      if (!stillSignedIn()) {
        return;
      }
      onInitialIngestFinished(readFromServer);

      tombstonePollTimer = setInterval(() => {
        void pullTombstonesFromServer(coll, onIngested, stillSignedIn, {
          force: true,
          onSessionAccessLost: handleIngestSessionAccessLost,
        });
      }, 12_000);
      const qIngest = query(coll, orderBy("updatedAt", "desc"), limit(INGEST_PAGE_SIZE));
      unsubIngest = onSnapshot(
        qIngest,
        async (snap) => {
          // Always reconcile tombstones from the server before ingesting "active" rows from this
          // snapshot. Otherwise `pullTombstonesFromServer` can no-op (2s throttle) while `snap` is
          // still stale → we skip `lastTombstoneQueryDocIds` and re-insert a row Firestore already
          // tombstoned (mobile wrote `deletedAt`).
          await pullTombstonesFromServer(coll, onIngested, stillSignedIn, {
            force: true,
            onSessionAccessLost: handleIngestSessionAccessLost,
          });
          if (!stillSignedIn()) return;
          const { tombstonedIds, activeRows } = partitionFirestoreSnapshotDocs(
            snap.docs as QueryDocumentSnapshot<DocumentData>[]
          );
          let changed = false;
          const removedMain = await applyRemoteTombstonesById(tombstonedIds);
          if (!stillSignedIn()) return;
          if (removedMain > 0) {
            changed = true;
          }
          const activeRowsSafe = activeRows.filter((r) => !lastTombstoneQueryDocIds.has(r.id));
          if (activeRowsSafe.length > 0) {
            try {
              const inserted = await ingestFirestoreEntries(activeRowsSafe);
              if (await applyRecordMetadataRows(activeRowsSafe)) changed = true;
              if (inserted > 0) {
                changed = true;
              }
              if (await applyIngestEntryThemes(activeRowsSafe)) {
                changed = true;
              }
            } catch (e) {
              if (import.meta.env.DEV) {
                console.error("[chinotto sync] ingest failed", e);
              }
            }
          }
          if (changed) {
            onIngested();
          }
          await flushSyncTombstoneOutbox();
          await flushSyncUserThemeOutbox();
        },
        (err) => {
          console.error("[chinotto sync] ingest snapshot error", err);
          if (isFirestoreSessionAccessLostError(err)) {
            handleIngestSessionAccessLost();
          }
        }
      );

      const qTombstones = tombstoneQuery(coll);
      unsubTombstones = onSnapshot(
        qTombstones,
        async (snap) => {
          if (!stillSignedIn()) return;
          // Query already enforces `deletedAt != null`; do not rely on JS tombstone heuristics here.
          const ids = snap.docs.map((d) => d.id);
          lastTombstoneQueryDocIds = new Set(ids);
          const removed = await applyRemoteTombstonesById(ids);
          if (removed > 0) {
            onIngested();
          }
          await flushSyncTombstoneOutbox();
          await flushSyncUserThemeOutbox();
        },
        (err) => {
          console.error("[chinotto sync] tombstone snapshot error", err);
          if (isFirestoreSessionAccessLostError(err)) {
            handleIngestSessionAccessLost();
          }
        }
      );

      void getDocs(userThemeIngestQuery(userThemeColl)).then(async (snap) => {
        if (!stillSignedIn()) {
          return;
        }
        await applyRemoteUserThemeSnapshot(
          snap.docs as QueryDocumentSnapshot<DocumentData>[],
          onIngested
        );
      });

      unsubUserThemes = onSnapshot(
        userThemeIngestQuery(userThemeColl),
        async (snap) => {
          if (!stillSignedIn()) return;
          await applyRemoteUserThemeSnapshot(
            snap.docs as QueryDocumentSnapshot<DocumentData>[],
            onIngested
          );
        },
        (err) => {
          console.error("[chinotto sync] user theme ingest error", err);
          if (isFirestoreSessionAccessLostError(err)) {
            handleIngestSessionAccessLost();
          }
        }
      );

      unsubUserThemeTombstones = onSnapshot(
        userThemeTombstoneQuery(userThemeColl),
        async (snap) => {
          if (!stillSignedIn() || !isThemesEnabled()) {
            return;
          }
          const ids = snap.docs.map((d) => d.id);
          try {
            const removed = await applyRemoteUserThemeTombstones(ids);
            if (removed > 0) {
              onIngested();
            }
          } catch (e) {
            if (import.meta.env.DEV) {
              console.error("[chinotto sync] user theme tombstone snapshot failed", e);
            }
          }
        },
        (err) => {
          console.error("[chinotto sync] user theme tombstone snapshot error", err);
          if (isFirestoreSessionAccessLostError(err)) {
            handleIngestSessionAccessLost();
          }
        }
      );
    })();
  });

  return () => {
    detachFirestoreListeners();
    unsubAuth();
  };
}

function authErrorCode(e: unknown): string {
  if (e && typeof e === "object" && "code" in e && typeof (e as { code: unknown }).code === "string") {
    const c = (e as { code: string }).code;
    /** Some SDKs / wrappers emit `failed-precondition` without the `auth/` prefix. */
    return c === "failed-precondition" ? "auth/failed-precondition" : c;
  }
  return "";
}

function isAuthFailedPrecondition(e: unknown): boolean {
  return authErrorCode(e) === "auth/failed-precondition";
}

type PostSignInSyncTasks = {
  tombstones: () => Promise<void>;
  themes: () => Promise<void>;
  backfill: () => Promise<void>;
};

/** Starts ordinary sync work without making a successful credential exchange wait for it. */
export function startPostSignInSync(
  tasks: PostSignInSyncTasks = {
    tombstones: flushSyncTombstoneOutbox,
    themes: flushSyncUserThemeOutbox,
    backfill: backfillLocalThemesToRemote,
  },
): void {
  void tasks.tombstones().catch((error) => {
    console.warn("[chinotto sync] post-sign-in tombstone flush failed", error);
  });
  void tasks.themes().catch((error) => {
    console.warn("[chinotto sync] post-sign-in theme flush failed", error);
  });
  void tasks.backfill().catch((error) => {
    console.warn("[chinotto sync] post-sign-in theme backfill failed", error);
  });
}

function parseAppleCredential(credentialJson: BridgedOAuthCredentialJson) {
  const idToken = credentialJson.idToken?.trim();
  if (!idToken) {
    throw new Error("Apple sign-in did not provide an ID token");
  }
  const credential = OAuthProvider.credentialFromJSON({
    ...credentialJson,
    idToken,
    accessToken: credentialJson.accessToken?.trim() ? credentialJson.accessToken : undefined,
  });
  if (!credential) {
    throw new Error("Apple sign-in credential could not be built");
  }
  return credential;
}

export async function reauthenticateAppleSyncUser(user: User, credentialJson: BridgedOAuthCredentialJson): Promise<User> {
  const auth = getAuth(getOrInitApp());
  if (auth.currentUser !== user) throw new Error("The current sign-in changed. Open account settings again.");
  await reauthenticateWithCredential(user, parseAppleCredential(credentialJson));
  if (auth.currentUser !== user) throw new Error("The current sign-in changed. Open account settings again.");
  return user;
}

/** Applies the Apple credential from the browser bridge or the native macOS sign-in sheet. */
export async function signInWithAppleCredential(credentialJson: BridgedOAuthCredentialJson): Promise<User> {
  if (!isFirebaseSyncConfigured()) throw new Error("Sync is not configured");
  const auth = getAuth(getOrInitApp());
  await auth.authStateReady();
  const credential = parseAppleCredential(credentialJson);

  const signInAfterClearingSession = async (): Promise<User> => {
    try {
      return (await signInWithCredential(auth, credential)).user;
    } catch (e) {
      if (!isAuthFailedPrecondition(e)) {
        throw e;
      }
      await signOut(auth);
      await auth.authStateReady();
      return (await signInWithCredential(auth, credential)).user;
    }
  };

  const cur = auth.currentUser;
  const pinnedUid = desktopRecordAccountUid(true);
  let blocked = false;
  const stop = pinnedUid ? beforeAuthStateChanged(auth, (next) => {
    if (next && next.uid !== pinnedUid) {
      blocked = true;
      throw new Error(RECORD_PROFILE_MISMATCH);
    }
  }) : undefined;
  let signedInUser: User;
  try {
    if (cur?.isAnonymous && (!pinnedUid || pinnedUid === cur.uid)) {
      try {
        signedInUser = (await linkWithCredential(cur, credential)).user;
      } catch (e) {
        if (!isAuthFailedPrecondition(e)) throw e;
        await signOut(auth);
        await auth.authStateReady();
        signedInUser = await signInAfterClearingSession();
      }
    } else {
      if (cur) {
        await signOut(auth);
        await auth.authStateReady();
      }
      signedInUser = await signInAfterClearingSession();
    }
  } catch (error) {
    if (blocked) throw new Error(RECORD_PROFILE_MISMATCH);
    throw error;
  } finally {
    stop?.();
  }

  // `signInWithCredential` normally updates `currentUser` before resolving. Treat any other
  // outcome as a failed exchange instead of letting the UI silently fall back to “off”.
  const currentUser = auth.currentUser;
  if (!currentUser || currentUser.isAnonymous || currentUser.uid !== signedInUser.uid) {
    throw new Error("Apple sign-in completed, but the Firebase session was not saved");
  }

  setDesktopRecordAccountUid(currentUser.uid);
  return currentUser;
}

export async function signOutFirebaseSync(): Promise<void> {
  if (!isFirebaseSyncConfigured()) {
    return;
  }
  const auth = getAuth(getOrInitApp());
  await signOut(auth);
}

let firebaseSyncInvalidation: Promise<void> | null = null;

/**
 * Clears the local tombstone queue and signs out of Firebase so the app stays local-only without
 * tight retries on a dead `users/{uid}` path (account removed on another client, revoked token, etc.).
 */
export function invalidateFirebaseSyncAfterRemoteSessionLost(source: string): Promise<void> {
  if (firebaseSyncInvalidation) {
    return firebaseSyncInvalidation;
  }
  firebaseSyncInvalidation = (async () => {
    if (import.meta.env.DEV) {
      console.warn(`[chinotto sync] ending cloud session (${source})`);
    }
    try {
      await clearSyncTombstoneOutboxAll();
    } catch (err) {
      console.warn("[chinotto sync] clear tombstone outbox failed", err);
    }
    try {
      await clearSyncUserThemeOutboxAll();
    } catch (err) {
      console.warn("[chinotto sync] clear user theme outbox failed", err);
    }
    try {
      await signOutFirebaseSync();
    } catch (err) {
      console.warn("[chinotto sync] signOut after invalid session failed", err);
    }
  })().finally(() => {
    firebaseSyncInvalidation = null;
  });
  return firebaseSyncInvalidation;
}

export function subscribeSyncAuth(onChange: (user: User | null) => void): () => void {
  if (!isFirebaseSyncConfigured()) {
    onChange(null);
    return () => {};
  }
  try {
    const auth = getAuth(getOrInitApp());
    return onIdTokenChanged(auth, onChange);
  } catch (e) {
    console.error("[chinotto sync] subscribeSyncAuth: Firebase init failed.", e);
    onChange(null);
    return () => {};
  }
}

/**
 * Desktop sync modal: poll for mobile unlock on this session (`?ds=` on the QR URL).
 * Uses **getDocFromServer** polling (not cache) instead of onSnapshot to avoid extra watch streams
 * and stale reads after mobile writes (see SYNC_MODAL_GATE_POLL_MS).
 * Rules must allow unauthenticated **read** on `sync_desktop_sessions/{sessionId}`.
 */
export function subscribeDesktopSyncGateSession(
  sessionId: string,
  onUnlocked: (unlocked: boolean) => void,
  options?: { onPermissionDenied?: () => void; onReadSucceeded?: () => void }
): () => void {
  if (!isFirebaseSyncConfigured()) {
    onUnlocked(false);
    return () => {};
  }
  if (!sessionId?.trim()) {
    onUnlocked(false);
    return () => {};
  }
  try {
    const db = getOrInitFirestore();
    const ref = doc(db, "sync_desktop_sessions", sessionId);
    let stopped = false;
    let loggedPermissionDenied = false;
    const poll = async () => {
      if (stopped) {
        return;
      }
      try {
        const snap = await getDocFromServer(ref);
        if (stopped) {
          return;
        }
        options?.onReadSucceeded?.();
        onUnlocked(snap.data()?.unlocked === true);
      } catch (e) {
        if (isFirestorePermissionDenied(e)) {
          if (!loggedPermissionDenied) {
            loggedPermissionDenied = true;
            console.warn(
              `[chinotto sync] desktop gate: permission denied — ${FIRESTORE_RULES_SYNC_MODAL_HINT}`,
              e
            );
            options?.onPermissionDenied?.();
          }
        } else {
          console.error("[chinotto sync] desktop gate poll error", e);
        }
        if (!stopped) {
          onUnlocked(false);
        }
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), SYNC_MODAL_GATE_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  } catch (e) {
    console.error("[chinotto sync] desktop gate listener setup failed", e);
    onUnlocked(false);
    return () => {};
  }
}

let accountDeletionInFlight = false;

/** Confirms the signed-in identity before removing cloud data. Local Record data stays intact. */
export async function deleteCloudAccount(confirmIdentity: (user: User) => Promise<boolean>): Promise<boolean> {
  if (!isFirebaseSyncConfigured()) {
    throw new Error("sync is not set up on this mac");
  }
  const auth = getAuth(getOrInitApp());
  const user = auth.currentUser;
  if (!user || user.isAnonymous) {
    throw new Error("this mac is not signed in");
  }
  if (accountDeletionInFlight) return false;
  accountDeletionInFlight = true;
  let resumeSync: (() => void) | undefined;
  const checkUser = () => {
    if (auth.currentUser !== user) throw new Error("The current sign-in changed. Open account settings again.");
  };
  try {
    if (!(await confirmIdentity(user))) return false;
    checkUser();
    resumeSync = pauseDesktopDeviceSync(user.uid);
    const db = getOrInitFirestore();

    for (const name of ["contactInvites", "contacts", "contactDeliveries", "contactBlocks", "reports", "entries", "user_themes", "devices"]) {
      checkUser();
      const snapshot = await getDocsFromServer(collection(db, "users", user.uid, name));
      for (const item of snapshot.docs) {
        checkUser();
        if (name === "contacts") {
          const batch = writeBatch(db);
          batch.delete(item.ref);
          batch.delete(doc(db, "users", item.id, "contacts", user.uid));
          await batch.commit();
        } else {
          await deleteDoc(item.ref);
        }
      }
    }
    checkUser();
    await deleteDoc(doc(db, "users", user.uid));
    checkUser();
    await user.delete();
    if (desktopRecordAccountUid() === user.uid) setDesktopRecordAccountUid(null);
    if (localStorage.getItem(LOCAL_FIRESTORE_UPLOAD_UID_KEY) === user.uid) {
      localStorage.removeItem(LOCAL_FIRESTORE_UPLOAD_UID_KEY);
    }
    return true;
  } finally {
    resumeSync?.();
    accountDeletionInFlight = false;
  }
}
