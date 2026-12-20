import { createHash, randomUUID } from "node:crypto";
import { deleteApp, initializeApp } from "firebase/app";
import {
  connectAuthEmulator,
  getAuth,
  GoogleAuthProvider,
  OAuthProvider,
  signInWithCredential,
} from "firebase/auth";
import {
  collection,
  connectFirestoreEmulator,
  doc,
  getDocFromServer,
  getDocsFromServer,
  getFirestore,
  setDoc,
  terminate,
} from "firebase/firestore";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyGoogleIdentity } from "./desktopGoogleIdentity";
import {
  deleteCloudAccount,
  getOrInitApp,
  getOrInitFirestore,
  pushEntryUpsertToFirestore,
  signInWithAppleCredential,
  signOutFirebaseSync,
} from "./desktopFirestoreSync";
import { publishRecordMetadata } from "./recordMetadataTransport";
import { heads, prepareRecordSync, readRecordWire, type SyncSnapshot } from "./recordSyncProtocol";
import { registerThisDevice, subscribeDevices, type DesktopDeviceAccess } from "./syncDevices";

vi.mock("./recordApi", () => ({ thisDevice: async () => ["desktop", "Chinotto pilot desktop"] }));

const projectId = "demo-chinotto-sync-qa";
const digest = async (value: string) => createHash("sha256").update(value).digest("hex");
const capturedAt = "2026-11-01T10:00:00.000Z";

function localPort(value: string | undefined): number {
  const localhost = value?.match(/^(?:127\.0\.0\.1|localhost):(\d+)$/);
  if (!localhost) throw new Error("Run this test against loopback Firebase emulators.");
  return Number(localhost[1]);
}

function fakeToken(sub: string): string {
  return JSON.stringify({ sub, email: `${sub}@chinotto.example`, email_verified: true });
}

describe.skipIf(process.env.CHINOTTO_SYNC_EMULATOR_TEST !== "1")("Chinotto Sync pilot on Firebase emulators", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("shares a Record between linked logins and stops exchange on a removed device", async () => {
    const authPort = localPort(process.env.FIREBASE_AUTH_EMULATOR_HOST);
    const firestorePort = localPort(process.env.FIRESTORE_EMULATOR_HOST);
    const options = { projectId, apiKey: "demo-chinotto-pilot" };
    vi.stubEnv("VITE_FIREBASE_PROJECT_ID", projectId);
    vi.stubEnv("VITE_FIREBASE_API_KEY", options.apiKey);
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });

    const desktop = getOrInitApp();
    const otherDevice = initializeApp(options, "other-device");
    const desktopDb = getOrInitFirestore();
    const otherDb = getFirestore(otherDevice);
    const desktopAuth = getAuth(desktop);
    const otherAuth = getAuth(otherDevice);
    connectAuthEmulator(desktopAuth, `http://127.0.0.1:${authPort}`, { disableWarnings: true });
    connectAuthEmulator(otherAuth, `http://127.0.0.1:${authPort}`, { disableWarnings: true });
    connectFirestoreEmulator(desktopDb, "127.0.0.1", firestorePort);
    connectFirestoreEmulator(otherDb, "127.0.0.1", firestorePort);
    let stopDevices: (() => void) | undefined;

    try {
      const run = randomUUID();
      const apple = new OAuthProvider("apple.com").credential({ idToken: fakeToken(`apple-${run}`) });
      const owner = await signInWithAppleCredential(apple.toJSON() as Parameters<typeof signInWithAppleCredential>[0]);
      const google = fakeToken(`google-${run}`);
      await applyGoogleIdentity(desktopAuth, owner, google, "link", () => true);
      const other = await signInWithCredential(otherAuth, GoogleAuthProvider.credential(google));
      expect(other.user.uid).toBe(owner.uid);

      const entry = { id: "pilot-record", text: "A thought on two devices", created_at: capturedAt };
      expect(await pushEntryUpsertToFirestore(entry)).toBe(false);
      let access: DesktopDeviceAccess = "checking";
      stopDevices = subscribeDevices(() => {}, (next) => { access = next; });
      await vi.waitFor(() => expect(access).toBe("active"), { timeout: 5000 });
      await registerThisDevice();

      expect(await pushEntryUpsertToFirestore(entry)).toBe(true);
      const recordOnOtherDevice = doc(otherDb, "users", owner.uid, "entries", entry.id);
      expect((await getDocFromServer(recordOnOtherDevice)).data()?.text).toBe(entry.text);

      const snapshot: SyncSnapshot = {
        id: entry.id, body: entry.text, capturedAt, history: [], continuation: null,
        state: null, generation: 1, dirty: true, resolvedAt: null,
      };
      const original = await prepareRecordSync(snapshot, digest);
      const corrected = (body: string) => prepareRecordSync({
        ...snapshot, body, state: original.state,
        history: [{ body: entry.text, supersededAt: "2026-11-02T10:00:00.000Z" }],
      }, digest);
      await publishRecordMetadata(desktopDb, owner.uid, entry.id, original.wire, digest, () => true);
      const [desktopEdit, otherEdit] = await Promise.all([
        corrected("Desktop wording"),
        corrected("Other device wording"),
      ]);
      await Promise.all([
        publishRecordMetadata(desktopDb, owner.uid, entry.id, desktopEdit.wire, digest, () => true),
        publishRecordMetadata(otherDb, owner.uid, entry.id, otherEdit.wire, digest, () => true),
      ]);
      const recordOnDesktop = doc(desktopDb, "users", owner.uid, "entries", entry.id);
      const merged = await Promise.all([
        getDocFromServer(recordOnDesktop),
        getDocFromServer(recordOnOtherDevice),
      ]);
      for (const record of merged) {
        const wire = await readRecordWire(entry.id, record.data()!.record, digest);
        expect(heads(wire).map((id) => wire.wordings[id].body).sort()).toEqual([
          "Desktop wording",
          "Other device wording",
        ]);
      }

      // A stale first-login queue must not overwrite either the selected projection
      // or the two branches after another client has edited this entry.
      const beforeReplay = (await getDocFromServer(recordOnOtherDevice)).data();
      expect(await pushEntryUpsertToFirestore(entry, null, "create", owner.uid)).toBe(true);
      expect((await getDocFromServer(recordOnOtherDevice)).data()).toEqual(beforeReplay);

      await setDoc(doc(otherDb, "users", owner.uid, "devices", "other-device"), { name: "Other device" });
      await setDoc(doc(otherDb, "users", owner.uid, "devices", "desktop"), { revokedAt: new Date() }, { merge: true });
      await vi.waitFor(() => expect(access).toBe("revoked"), { timeout: 5000 });
      const blocked = { ...entry, id: "after-revocation" };
      expect(await pushEntryUpsertToFirestore(blocked)).toBe(false);
      expect((await getDocFromServer(doc(otherDb, "users", owner.uid, "entries", blocked.id))).exists()).toBe(false);

      stopDevices();
      stopDevices = undefined;
      await signOutFirebaseSync();
      const signedBackIn = await applyGoogleIdentity(desktopAuth, null, google, "sign-in", () => true);
      expect(signedBackIn.uid).toBe(owner.uid);
      stopDevices = subscribeDevices(() => {}, (next) => { access = next; });
      await vi.waitFor(() => expect(access).toBe("revoked"), { timeout: 5000 });
      expect(await pushEntryUpsertToFirestore(blocked)).toBe(false);

      expect(await deleteCloudAccount(async () => false)).toBe(false);
      expect((await getDocFromServer(recordOnOtherDevice)).exists()).toBe(true);
      await setDoc(doc(otherDb, "users", owner.uid, "user_themes", "pilot-theme"), { label: "Pilot" });
      expect(await deleteCloudAccount(async (user) => {
        await applyGoogleIdentity(desktopAuth, user, google, "reauthenticate", () => true);
        return true;
      })).toBe(true);
      expect(desktopAuth.currentUser).toBeNull();
      for (const name of ["entries", "devices", "user_themes"]) {
        expect((await getDocsFromServer(collection(otherDb, "users", owner.uid, name))).empty).toBe(true);
      }
    } finally {
      stopDevices?.();
      await Promise.all([terminate(desktopDb), terminate(otherDb)]);
      await Promise.all([deleteApp(desktop), deleteApp(otherDevice)]);
    }
  }, 30_000);
});
