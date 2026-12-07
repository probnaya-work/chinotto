import {
  beforeAuthStateChanged,
  getAuth,
  GoogleAuthProvider,
  linkWithCredential,
  reauthenticateWithCredential,
  signInWithCredential,
  type Auth,
  type User,
} from "firebase/auth";
import {
  desktopRecordAccountUid,
  getOrInitApp,
  RECORD_PROFILE_MISMATCH,
  setDesktopRecordAccountUid,
  startPostSignInSync,
} from "./desktopFirestoreSync";

const GOOGLE = "google.com";

export type GoogleAction = "sign-in" | "link" | "reauthenticate";

export function hasGoogleSignIn(user: User | null | undefined): boolean {
  return user?.providerData.some(({ providerId }) => providerId === GOOGLE) ?? false;
}

export function desktopGoogleAuth() {
  return getAuth(getOrInitApp());
}

function assertCurrent(auth: Auth, user: User | null, isCurrent: () => boolean) {
  if (!isCurrent() || auth.currentUser !== user) {
    throw new Error("The current sign-in changed. Start again from Sync.");
  }
}

function googleError(error: unknown): never {
  const code = error && typeof error === "object" && "code" in error ? error.code : "";
  if (code === "auth/credential-already-in-use" || code === "auth/account-exists-with-different-credential" ||
      code === "auth/email-already-in-use") {
    throw new Error("This sign-in already belongs to another cloud profile. Use the sign-in for your existing Record.");
  }
  if (code === "auth/user-mismatch") {
    throw new Error("Choose the Google account linked to this Record.");
  }
  throw error;
}

export async function applyGoogleIdentity(
  auth: Auth, user: User | null, idToken: string, action: GoogleAction, isCurrent: () => boolean,
): Promise<User> {
  assertCurrent(auth, user, isCurrent);
  const credential = GoogleAuthProvider.credential(idToken);
  if (action === "link" || action === "reauthenticate") {
    if (!user || user.isAnonymous) throw new Error("Sign in to your Record first.");
    const previousUid = desktopRecordAccountUid(true);
    if (previousUid && previousUid !== user.uid) throw new Error(RECORD_PROFILE_MISMATCH);
    try {
      if (action === "link" && !hasGoogleSignIn(user)) await linkWithCredential(user, credential);
      if (action === "reauthenticate") await reauthenticateWithCredential(user, credential);
    } catch (error) {
      return googleError(error);
    }
    assertCurrent(auth, user, isCurrent);
    if (action === "link") setDesktopRecordAccountUid(user.uid);
    return user;
  }
  if (user && !user.isAnonymous) throw new Error("Use Link Google while signed in to your Record.");

  const pinnedUid = desktopRecordAccountUid();
  const previousUid = desktopRecordAccountUid(true);
  if (user?.isAnonymous) {
    if (previousUid && previousUid !== user.uid) {
      throw new Error(RECORD_PROFILE_MISMATCH);
    }
    try {
      const { user: linked } = await linkWithCredential(user, credential);
      if (auth.currentUser?.uid !== user.uid || linked.uid !== user.uid || linked.isAnonymous) {
        throw new Error("Google sign-in finished, but the Firebase session was not saved.");
      }
      setDesktopRecordAccountUid(linked.uid);
      startPostSignInSync();
      return linked;
    } catch (error) {
      return googleError(error);
    }
  }
  let blocked: Error | undefined;
  // Firebase runs this before publishing a new session to the existing Firestore listeners.
  const stop = beforeAuthStateChanged(auth, (next) => {
    try {
      assertCurrent(auth, user, isCurrent);
      if (!next || next.isAnonymous) throw new Error("Google did not open a cloud session.");
      if (previousUid && previousUid !== next.uid) {
        throw new Error(RECORD_PROFILE_MISMATCH);
      }
      setDesktopRecordAccountUid(next.uid);
    } catch (error) {
      blocked = error instanceof Error ? error : new Error("Could not save this Record’s cloud profile.");
      throw blocked;
    }
  }, () => {
    if (!pinnedUid) setDesktopRecordAccountUid(null);
  });
  try {
    const result = await signInWithCredential(auth, credential);
    if (auth.currentUser?.uid !== result.user.uid || auth.currentUser.isAnonymous) {
      throw new Error("Google sign-in finished, but the Firebase session was not saved.");
    }
    startPostSignInSync();
    return result.user;
  } catch (error) {
    if (blocked) throw blocked;
    return googleError(error);
  } finally {
    stop();
  }
}
