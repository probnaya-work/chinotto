import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Auth, User } from "firebase/auth";

const firebase = vi.hoisted(() => ({
  beforeAuthStateChanged: vi.fn(),
  linkWithCredential: vi.fn(),
  reauthenticateWithCredential: vi.fn(),
  signInWithCredential: vi.fn(),
}));

vi.mock("firebase/auth", async (importOriginal) => ({
  ...await importOriginal<typeof import("firebase/auth")>(),
  ...firebase,
}));

import { applyGoogleIdentity } from "./desktopGoogleIdentity";
import { desktopRecordAccountUid, setDesktopRecordAccountUid } from "./desktopFirestoreSync";

function session(user: User | null) {
  return { currentUser: user } as Auth;
}

function user(uid: string, providerId: string): User {
  return { uid, isAnonymous: false, providerData: [{ providerId }] } as User;
}

describe("desktop Google identity", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
  });

  it("links Google to the original Apple UID without opening another session", async () => {
    const appleUser = user("apple-uid", "apple.com");
    const auth = session(appleUser);
    firebase.linkWithCredential.mockResolvedValue({ user: appleUser });

    await expect(applyGoogleIdentity(auth, appleUser, "id-token", "link", () => true))
      .resolves.toBe(appleUser);
    expect(firebase.linkWithCredential).toHaveBeenCalledWith(
      appleUser, expect.objectContaining({ providerId: "google.com" }),
    );
    expect(firebase.signInWithCredential).not.toHaveBeenCalled();
    expect(desktopRecordAccountUid()).toBe(appleUser.uid);
  });

  it("keeps the existing session and owner when Google belongs to another profile", async () => {
    const appleUser = user("apple-uid", "apple.com");
    const auth = session(appleUser);
    firebase.linkWithCredential.mockRejectedValue({ code: "auth/credential-already-in-use" });

    await expect(applyGoogleIdentity(auth, appleUser, "id-token", "link", () => true))
      .rejects.toThrow("another cloud profile");
    expect(auth.currentUser).toBe(appleUser);
    expect(firebase.signInWithCredential).not.toHaveBeenCalled();
    expect(desktopRecordAccountUid()).toBeNull();
  });

  it("blocks a different Google UID before Firebase can publish it to sync observers", async () => {
    const auth = session(null);
    setDesktopRecordAccountUid("record-uid");
    const stop = vi.fn();
    firebase.beforeAuthStateChanged.mockImplementation((_auth, beforeChange) => {
      firebase.signInWithCredential.mockImplementation(async () => {
        await beforeChange(user("other-uid", "google.com"));
      });
      return stop;
    });

    await expect(applyGoogleIdentity(auth, null, "id-token", "sign-in", () => true))
      .rejects.toThrow("another cloud profile");
    expect(auth.currentUser).toBeNull();
    expect(desktopRecordAccountUid()).toBe("record-uid");
    expect(stop).toHaveBeenCalledOnce();
  });

  it("ignores an OAuth callback from a cancelled attempt", async () => {
    await expect(applyGoogleIdentity(session(null), null, "id-token", "sign-in", () => false))
      .rejects.toThrow("Start again from Sync");
    expect(firebase.signInWithCredential).not.toHaveBeenCalled();
  });
});
