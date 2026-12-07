import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { desktopGoogleAuth, applyGoogleIdentity, type GoogleAction } from "./desktopGoogleIdentity";
import { isFirebaseSyncConfigured } from "./firebaseConfig";
import { IS_MAC_APP_STORE } from "./distribution";
import { isTauriShell } from "./recordDevData";

export function useDesktopGoogleAuth(active: boolean) {
  const [available, setAvailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const attempt = useRef<symbol | null>(null);
  const nativeCancellation = useRef<Promise<unknown>>(Promise.resolve());
  const clearError = useCallback(() => setError(null), []);

  useEffect(() => {
    if (!isTauriShell() || IS_MAC_APP_STORE || !isFirebaseSyncConfigured()) return;
    let mounted = true;
    void invoke<boolean>("google_oauth_available").then((configured) => {
      if (mounted) setAvailable(configured);
    }).catch(() => {});
    return () => { mounted = false; };
  }, []);

  const cancelPending = useCallback(() => {
    if (attempt.current) {
      attempt.current = null;
      nativeCancellation.current = invoke("cancel_google_oauth").catch(() => {});
    }
  }, []);

  const cancel = useCallback(() => {
    cancelPending();
    setBusy(false);
  }, [cancelPending]);

  useEffect(() => {
    if (!active) cancel();
    return cancelPending;
  }, [active, cancel, cancelPending]);

  const run = useCallback(async (action: GoogleAction): Promise<boolean> => {
    if (!available || !active || attempt.current) return false;
    const currentAttempt = Symbol();
    const isCurrent = () => attempt.current === currentAttempt;
    attempt.current = currentAttempt;
    setBusy(true);
    setError(null);
    try {
      await nativeCancellation.current;
      if (!isCurrent()) return false;
      const auth = desktopGoogleAuth();
      await auth.authStateReady();
      if (!isCurrent()) return false;
      const user = auth.currentUser;
      const token = await invoke<string | null>("start_google_oauth");
      if (!token || !isCurrent()) return false;
      await applyGoogleIdentity(auth, user, token, action, isCurrent);
      return isCurrent();
    } catch (failure) {
      if (!isCurrent()) return false;
      const message = (failure instanceof Error ? failure.message : String(failure)) ||
        "Google sign-in did not finish. Try again.";
      if (action === "reauthenticate") throw new Error(message);
      setError(message);
      return false;
    } finally {
      if (isCurrent()) {
        attempt.current = null;
        setBusy(false);
      }
    }
  }, [active, available]);

  return { available, busy, error, run, cancel, clearError };
}
