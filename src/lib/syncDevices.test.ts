import { describe, expect, it, vi } from "vitest";

type TestSnapshot = {
  metadata: { fromCache: boolean };
  docs: { id: string; data: () => { revokedAt?: Date } }[];
};

const fake = vi.hoisted(() => ({
  uid: "user",
  snapshot: (_value: TestSnapshot) => {},
  unsubscribe: vi.fn(),
}));
vi.mock("firebase/auth", () => ({ getAuth: () => ({ currentUser: { uid: fake.uid, isAnonymous: false } }) }));
vi.mock("./firebaseConfig", () => ({ isFirebaseSyncConfigured: () => true }));
vi.mock("./desktopFirestoreSync", () => ({ getOrInitApp: () => ({}), getOrInitFirestore: () => ({}) }));
vi.mock("./recordApi", () => ({ thisDevice: async () => ["this-mac", "Mac"] }));
vi.mock("firebase/firestore", () => ({
  collection: () => ({}),
  onSnapshot: (_ref: unknown, _options: unknown, callback: (snap: TestSnapshot) => void) => {
    fake.snapshot = callback;
    return fake.unsubscribe;
  },
  Timestamp: class {},
}));

import { canSyncOnDesktopDevice, subscribeDevices } from "./syncDevices";

describe("desktop device sync access", () => {
  it("waits for the server, stops when revoked, and ignores stale callbacks", async () => {
    const changeAccess = vi.fn();
    const stop = subscribeDevices(vi.fn(), changeAccess);
    await Promise.resolve();
    fake.snapshot({ metadata: { fromCache: true }, docs: [] });
    expect(canSyncOnDesktopDevice("user")).toBe(false);
    fake.snapshot({ metadata: { fromCache: false }, docs: [] });
    expect(canSyncOnDesktopDevice("user")).toBe(true);

    fake.uid = "other";
    expect(canSyncOnDesktopDevice("user")).toBe(false);
    expect(canSyncOnDesktopDevice("other")).toBe(false);
    fake.uid = "user";
    fake.snapshot({
      metadata: { fromCache: false },
      docs: [{ id: "this-mac", data: () => ({ revokedAt: new Date() }) }],
    });
    expect(canSyncOnDesktopDevice("user")).toBe(false);
    fake.snapshot({ metadata: { fromCache: true }, docs: [] });
    expect(changeAccess.mock.calls.flat()).toEqual(["checking", "active", "revoked"]);

    stop();
    fake.snapshot({ metadata: { fromCache: false }, docs: [] });
    expect(canSyncOnDesktopDevice("user")).toBe(false);
    expect(fake.unsubscribe).toHaveBeenCalledOnce();
  });
});
