import { Timestamp, runTransaction } from "firebase/firestore";
import { beforeEach, describe, expect, it, vi } from "vitest";

// `deleteCloudAccount` calls through `getOrInitApp`/`getOrInitFirestore`, which otherwise
// initialize a real Firebase app from env config. These mocks let it run against an
// in-memory fake instead; `firebase/auth` and `firebase/firestore` keep every other real
// export (via `importOriginal`) so the Timestamp-based tests below are unaffected.
const deleteCallLog = vi.hoisted(() => ({
  calls: [] as string[],
  collections: {} as Record<string, { __path: string }[]>,
}));

vi.mock("firebase/app", () => ({
  getApps: vi.fn(() => []),
  getApp: vi.fn(() => ({})),
  initializeApp: vi.fn(() => ({})),
}));

vi.mock("./syncDevices", () => ({canSyncOnDesktopDevice: () => true, pauseDesktopDeviceSync: () => () => {}}));
vi.mock("./themeSettings", () => ({isThemesEnabled: () => true}));
vi.mock("./firebaseConfig", () => ({
  isFirebaseSyncConfigured: () => true,
  getFirebaseWebOptions: () => ({
    apiKey: "test-api-key",
    authDomain: "test.firebaseapp.com",
    projectId: "test-project",
  }),
}));

vi.mock("firebase/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("firebase/auth")>();
  return {
    ...actual,
    getAuth: vi.fn(() => ({
      currentUser: { uid: "uid1", delete: vi.fn(async () => {}) },
    })),
  };
});

vi.mock("firebase/firestore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("firebase/firestore")>();
  return {
    ...actual,
    runTransaction: vi.fn(),
    initializeFirestore: vi.fn(() => ({})),
    memoryLocalCache: vi.fn(() => ({})),
    collection: (_db: unknown, ...segments: string[]) => ({ __path: segments.join("/") }),
    doc: (_db: unknown, ...segments: string[]) => ({ __path: segments.join("/") }),
    getDocsFromServer: vi.fn(async (coll: { __path: string }) => {
      deleteCallLog.calls.push(`getDocs:${coll.__path}`);
      const docs = deleteCallLog.collections[coll.__path] ?? [];
      return { docs: docs.map((d) => ({ ref: d, id: d.__path.split('/').pop() })) };
    }),
    writeBatch: () => {
      const paths: string[] = [];
      return {
        delete: (ref: { __path: string }) => paths.push(ref.__path),
        commit: async () => deleteCallLog.calls.push("batch:" + paths.join(",")),
      };
    },
    deleteDoc: vi.fn(async (ref: { __path: string }) => {
      deleteCallLog.calls.push(`deleteDoc:${ref.__path}`);
    }),
  };
});

import * as fs from "fs";
import * as path from "path";
import {
  pushEntryUpsertToFirestore,
  deleteCloudAccount,
  isFirestoreSessionAccessLostError,
  normalizeFirestoreCreatedAtForIngest,
  startPostSignInSync,
} from "./desktopFirestoreSync";

describe("normalizeFirestoreCreatedAtForIngest", () => {
  it("passes through non-empty ISO strings", () => {
    expect(normalizeFirestoreCreatedAtForIngest("2025-01-15T12:00:00.000Z")).toBe(
      "2025-01-15T12:00:00.000Z"
    );
  });

  it("trims string values", () => {
    expect(normalizeFirestoreCreatedAtForIngest("  2025-01-15T12:00:00.000Z  ")).toBe(
      "2025-01-15T12:00:00.000Z"
    );
  });

  it("converts Firestore Timestamp", () => {
    const ts = Timestamp.fromMillis(Date.UTC(2025, 2, 1, 12, 0, 0));
    const out = normalizeFirestoreCreatedAtForIngest(ts);
    expect(out).toBe(ts.toDate().toISOString());
  });

  it("converts plain { seconds, nanoseconds }", () => {
    const out = normalizeFirestoreCreatedAtForIngest({
      seconds: 1740820800,
      nanoseconds: 0,
    });
    expect(out).toBe(new Date(1740820800 * 1000).toISOString());
  });

  it("converts plain { seconds } only", () => {
    const out = normalizeFirestoreCreatedAtForIngest({ seconds: 1740820800 });
    expect(out).toBe(new Date(1740820800 * 1000).toISOString());
  });

  it("returns null for empty or missing", () => {
    expect(normalizeFirestoreCreatedAtForIngest(null)).toBeNull();
    expect(normalizeFirestoreCreatedAtForIngest("")).toBeNull();
    expect(normalizeFirestoreCreatedAtForIngest("   ")).toBeNull();
    expect(normalizeFirestoreCreatedAtForIngest({})).toBeNull();
  });
});

describe("isFirestoreSessionAccessLostError", () => {
  it("only treats an explicit unauthenticated response as a lost auth session", () => {
    expect(isFirestoreSessionAccessLostError({ code: "permission-denied" })).toBe(false);
    expect(isFirestoreSessionAccessLostError({ code: "unauthenticated" })).toBe(true);
    expect(isFirestoreSessionAccessLostError({ code: "unavailable" })).toBe(false);
    expect(isFirestoreSessionAccessLostError(null)).toBe(false);
  });
});

describe("Mac sync has no purchase dependency", () => {
  // Mac sync is enabled by Sign in with Apple alone. There is no Mac IAP, and sync must never
  // read or depend on a mobile-written entitlement flag (App Review Guideline 3.1.3(b)).
  const src = fs.readFileSync(path.join(__dirname, "desktopFirestoreSync.ts"), "utf8");

  it("does not reference the retired chinottoSyncAccess entitlement flag", () => {
    expect(src).not.toMatch(/chinottoSyncAccess/);
  });

  it("has no StoreKit/IAP/purchase code", () => {
    expect(src).not.toMatch(/StoreKit|\bIAP\b|purchase/i);
  });
});

describe("post-sign-in sync", () => {
  it("starts every remote task without holding the credential boundary open", () => {
    const never = () => new Promise<void>(() => {});
    const tombstones = vi.fn(never);
    const themes = vi.fn(never);
    const backfill = vi.fn(never);

    expect(startPostSignInSync({ tombstones, themes, backfill })).toBeUndefined();
    expect(tombstones).toHaveBeenCalledOnce();
    expect(themes).toHaveBeenCalledOnce();
    expect(backfill).toHaveBeenCalledOnce();
  });
});

describe("deleteCloudAccount", () => {
  const confirmIdentity = async () => true;

  beforeEach(() => {
    deleteCallLog.calls.length = 0;
    for (const key of Object.keys(deleteCallLog.collections)) {
      delete deleteCallLog.collections[key];
    }
    deleteCallLog.collections["users/uid1/entries"] = [{ __path: "users/uid1/entries/e1" }];
    deleteCallLog.collections["users/uid1/user_themes"] = [{ __path: "users/uid1/user_themes/t1" }];
    deleteCallLog.collections["users/uid1/devices"] = [{ __path: "users/uid1/devices/d1" }];
  });

  it("deletes entries and user_themes before the parent account doc", async () => {
    await deleteCloudAccount(confirmIdentity);

    const entryDeleteIndex = deleteCallLog.calls.indexOf("deleteDoc:users/uid1/entries/e1");
    const themeDeleteIndex = deleteCallLog.calls.indexOf("deleteDoc:users/uid1/user_themes/t1");
    const parentDeleteIndex = deleteCallLog.calls.indexOf("deleteDoc:users/uid1");

    expect(entryDeleteIndex).toBeGreaterThan(-1);
    expect(themeDeleteIndex).toBeGreaterThan(-1);
    expect(parentDeleteIndex).toBeGreaterThan(-1);
    expect(entryDeleteIndex).toBeLessThan(parentDeleteIndex);
    expect(themeDeleteIndex).toBeLessThan(parentDeleteIndex);
  });

  it("deletes the user_themes and devices subcollections", async () => {
    await deleteCloudAccount(confirmIdentity);
    expect(deleteCallLog.calls).toContain("deleteDoc:users/uid1/user_themes/t1");
    expect(deleteCallLog.calls).toContain("deleteDoc:users/uid1/devices/d1");
  });

  it("removes both contact links together and leaves the recipient’s entries alone", async () => {
    deleteCallLog.collections["users/uid1/contacts"] = [{ __path: "users/uid1/contacts/uid2" }];
    await deleteCloudAccount(confirmIdentity);
    expect(deleteCallLog.calls).toContain("batch:users/uid1/contacts/uid2,users/uid2/contacts/uid1");
    expect(deleteCallLog.calls).toContain("getDocs:users/uid1/reports");
    expect(deleteCallLog.calls).toContain("getDocs:users/uid1/contactBlocks");
    expect(deleteCallLog.calls.join(" ")).not.toContain("users/uid2/entries");
  });

  it("leaves all cloud data alone when reauthentication is cancelled", async () => {
    await expect(deleteCloudAccount(async () => false)).resolves.toBe(false);
    expect(deleteCallLog.calls).toEqual([]);
  });

  it("is idempotent when a subcollection is already empty", async () => {
    deleteCallLog.collections["users/uid1/entries"] = [];
    deleteCallLog.collections["users/uid1/user_themes"] = [];

    await expect(deleteCloudAccount(confirmIdentity)).resolves.toBe(true);
    expect(deleteCallLog.calls).toContain("deleteDoc:users/uid1");
  });
});

describe("protecting cloud text from old clients and first-login backfill", () => {
  const entry = { id:"one",text:"earlier\n",created_at:"2026-11-01T10:00:00Z" };
  function transaction(data: unknown) {
    const set = vi.fn();
    vi.mocked(runTransaction).mockImplementationOnce(async (_db, body) =>
      body({ get: async () => ({ data: () => data }), set } as unknown as Parameters<typeof body>[0]));
    return set;
  }
  it("only fills missing entries and preserves line endings", async () => {
    const update = transaction({text:"newer",record:{version:1}});
    expect(await pushEntryUpsertToFirestore(entry,null,"create","uid1")).toBe(true);
    expect(update).not.toHaveBeenCalled();
    const create = transaction(undefined);
    expect(await pushEntryUpsertToFirestore(entry)).toBe(true);
    expect(create.mock.calls[0][1].text).toBe(entry.text);
  });
  it("never revives a tombstone or replaces text on a theme change", async () => {
    const removed = transaction({deletedAt:"today"});
    await pushEntryUpsertToFirestore(entry,null,"theme");
    expect(removed).not.toHaveBeenCalled();
    const update = transaction({text:"newer"});
    await pushEntryUpsertToFirestore(entry,null,"theme");
    expect(Object.keys(update.mock.calls[0][1]).sort()).toEqual(["theme","updatedAt"]);
    expect(await pushEntryUpsertToFirestore(entry,null,"create","another")).toBe(false);
  });
});
