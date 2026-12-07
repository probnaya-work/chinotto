/**
 * Devices on this record.
 *
 * Sync knew a user and not a device, so the sync surface had nothing truthful to list and
 * `remove` had nothing to revoke. This adds a device per install, additively: a collection
 * beside the entries the legacy contract already carries, and shares it with mobile.
 *
 * A removed device is revoked rather than deleted. The row has to survive so the device
 * itself can find out it was removed — deleting it would look identical to never having
 * registered, and the device would cheerfully re-register on its next heartbeat.
 */

import { getAuth } from "firebase/auth";
import {
  collection,
  deleteField,
  doc,
  onSnapshot,
  serverTimestamp,
  setDoc,
  Timestamp,
} from "firebase/firestore";
import { isFirebaseSyncConfigured } from "./firebaseConfig";
import { IS_WINDOWS } from "./desktopPlatform";
import { getOrInitApp, getOrInitFirestore } from "./desktopFirestoreSync";
import { thisDevice } from "./recordApi";

export interface SyncDevice {
  id: string;
  name: string;
  platform: string;
  /** Null until the device has checked in at least once. */
  lastSeenAt: Date | null;
  revokedAt: Date | null;
  /** Whether this row is the machine you are looking at. */
  isThisDevice: boolean;
}

export type DesktopDeviceAccess = "checking" | "active" | "revoked";
let deviceAccess: { uid: string; state: DesktopDeviceAccess } | null = null;
let pausedUid: string | null = null;

/** Each sync path must wait for the device watcher to verify the current account. */
export function canSyncOnDesktopDevice(accountUid: string): boolean {
  return pausedUid !== accountUid && deviceAccess?.uid === accountUid &&
    deviceAccess.state === "active" && uid() === accountUid;
}

/** Suspends normal Record sync while this installation deletes the cloud copy. */
export function pauseDesktopDeviceSync(accountUid: string): () => void {
  pausedUid = accountUid;
  return () => { pausedUid = null; };
}

/** How often a device says it is still here. */
export const HEARTBEAT_MS = 60_000;

function uid(): string | null {
  if (!isFirebaseSyncConfigured()) return null;
  try {
    const user = getAuth(getOrInitApp()).currentUser;
    return user && !user.isAnonymous ? user.uid : null;
  } catch {
    return null;
  }
}

function toDate(value: unknown): Date | null {
  if (value instanceof Timestamp) return value.toDate();
  if (value instanceof Date) return value;
  return null;
}

/**
 * Registers this mac and marks it seen.
 *
 * `merge` rather than a plain write: the name is this machine's to set, but `revokedAt`
 * belongs to whichever device removed it, and a full write would erase a revocation that
 * arrived a moment earlier.
 */
export async function registerThisDevice(): Promise<void> {
  const user = uid();
  if (!user || !canSyncOnDesktopDevice(user)) return;
  const [id, name] = await thisDevice();
  if (!canSyncOnDesktopDevice(user)) return;
  const db = getOrInitFirestore();
  await setDoc(
    doc(db, "users", user, "devices", id),
    { name, platform: IS_WINDOWS ? "windows" : "mac", lastSeenAt: serverTimestamp() },
    { merge: true },
  );
}

/**
 * Watches the device list and allows Record sync only after a server-confirmed snapshot.
 */
export function subscribeDevices(
  onChange: (devices: SyncDevice[] | null) => void,
  onAccessChange: (state: DesktopDeviceAccess) => void,
): () => void {
  const user = uid();
  if (!user) {
    onChange(null);
    return () => {};
  }
  const session: NonNullable<typeof deviceAccess> = { uid: user, state: "checking" };
  deviceAccess = session;
  onAccessChange(session.state);
  let stopped = false;
  let unsub: (() => void) | null = null;
  const setAccess = (state: DesktopDeviceAccess) => {
    if (stopped || deviceAccess !== session || uid() !== user || session.state === state) return;
    session.state = state;
    onAccessChange(state);
  };
  const onUnavailable = () => {
    if (stopped) return;
    if (session.state !== "revoked") setAccess("checking");
    onChange(null);
  };

  void thisDevice()
    .then(([selfId]) => {
      if (stopped) return;
      unsub = onSnapshot(
        collection(getOrInitFirestore(), "users", user, "devices"),
        { includeMetadataChanges: true },
        (snap) => {
          if (stopped || deviceAccess !== session || uid() !== user) return;
          if (snap.metadata.fromCache) {
            if (session.state !== "revoked") setAccess("checking");
            return;
          }
          const self = snap.docs.find((d) => d.id === selfId);
          setAccess(self?.data().revokedAt != null ? "revoked" : "active");
          const devices = snap.docs
            .map((d) => {
              const data = d.data();
              return {
                id: d.id,
                name: typeof data.name === "string" ? data.name : "a device",
                platform: typeof data.platform === "string" ? data.platform : "unknown",
                lastSeenAt: toDate(data.lastSeenAt),
                revokedAt: toDate(data.revokedAt),
                isThisDevice: d.id === selfId,
              } satisfies SyncDevice;
            })
            // A revoked device is not on the record any more; it is kept only so it can
            // find that out for itself.
            .filter((d) => !d.revokedAt)
            .sort((a, b) => Number(b.isThisDevice) - Number(a.isThisDevice));
          onChange(devices);
        },
        onUnavailable,
      );
    })
    .catch(onUnavailable);

  return () => {
    stopped = true;
    if (deviceAccess === session) deviceAccess = null;
    unsub?.();
  };
}

/**
 * Removes another device from the record.
 *
 * What is already on that device stays there; it just stops receiving. That is a statement
 * about what this can do, not a softening — the legacy contract has no way to reach into
 * another device's local store, and claiming otherwise would be a lie in the confirm text.
 */
export async function removeDevice(id: string): Promise<void> {
  const user = uid();
  if (!user) throw new Error("this mac is not signed in");
  await setDoc(
    doc(getOrInitFirestore(), "users", user, "devices", id),
    { revokedAt: serverTimestamp() },
    { merge: true },
  );
}

/** Undoes a revocation, for a device that is being set up again rather than removed. */
export async function restoreDevice(id: string): Promise<void> {
  const user = uid();
  if (!user) return;
  await setDoc(
    doc(getOrInitFirestore(), "users", user, "devices", id),
    { revokedAt: deleteField() },
    { merge: true },
  );
}
