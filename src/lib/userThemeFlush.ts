import { getApp, getApps, initializeApp } from "firebase/app";
import { getAuth } from "firebase/auth";
import { deleteField, doc, initializeFirestore, memoryLocalCache, serverTimestamp, setDoc } from "firebase/firestore";

import { getFirebaseWebOptions, isFirebaseSyncConfigured } from "./firebaseConfig";
import { canSyncOnDesktopDevice } from "./syncDevices";
import {
  clearUserThemeIngestSuppression,
  listSyncUserThemeOutbox,
  removeSyncUserThemeOutbox,
} from "./themeSyncApi";

function getOrInitApp() {
  if (getApps().length > 0) {
    return getApp();
  }
  return initializeApp(getFirebaseWebOptions());
}

function getOrInitFirestore() {
  return initializeFirestore(getOrInitApp(), {
    localCache: memoryLocalCache(),
  });
}

async function firebasePushUserThemeUpsert(
  uid: string,
  themeId: string,
  label: string,
  sortOrder: number
): Promise<void> {
  const db = getOrInitFirestore();
  const ref = doc(db, "users", uid, "user_themes", themeId);
  await setDoc(
    ref,
    {
      label,
      sortOrder,
      updatedAt: serverTimestamp(),
      deletedAt: deleteField(),
    },
    { merge: true }
  );
}

async function firebaseApplyUserThemeTombstone(uid: string, themeId: string): Promise<void> {
  const db = getOrInitFirestore();
  const ref = doc(db, "users", uid, "user_themes", themeId);
  await setDoc(ref, { deletedAt: serverTimestamp() }, { merge: true });
}

/** Flush durable user-theme outbox to Firestore. Best-effort; failures leave rows pending. */
export async function flushSyncUserThemeOutbox(): Promise<void> {
  if (!isFirebaseSyncConfigured()) {
    return;
  }
  const auth = getAuth(getOrInitApp());
  const user = auth.currentUser;
  if (!user || user.isAnonymous || !canSyncOnDesktopDevice(user.uid)) {
    return;
  }
  const rows = await listSyncUserThemeOutbox();
  for (const row of rows) {
    if (!canSyncOnDesktopDevice(user.uid)) return;
    try {
      if (row.op === "tombstone") {
        await firebaseApplyUserThemeTombstone(user.uid, row.themeId);
      } else {
        const label = row.label?.trim() ?? "";
        if (!label || row.sortOrder == null) {
          await removeSyncUserThemeOutbox(row.themeId);
          continue;
        }
        await firebasePushUserThemeUpsert(user.uid, row.themeId, label, row.sortOrder);
      }
      await removeSyncUserThemeOutbox(row.themeId);
      await clearUserThemeIngestSuppression(row.themeId);
    } catch (e: unknown) {
      if (import.meta.env.DEV) {
        console.warn("[chinotto sync] user theme flush failed, will retry", row.themeId, e);
      }
    }
  }
}
