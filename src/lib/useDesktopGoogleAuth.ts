import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { desktopGoogleAuth, applyGoogleIdentity, type GoogleAction } from "./desktopGoogleIdentity";
import { isFirebaseSyncConfigured } from "./firebaseConfig";
import { IS_MAC_APP_STORE } from "./distribution";
import { IS_WINDOWS } from "./desktopPlatform";
import { isTauriShell } from "./recordDevData";

export function desktopGoogleClientId() {
  const id = import.meta.env.VITE_GOOGLE_DESKTOP_CLIENT_ID?.trim();
  const onMac = typeof navigator !== "undefined" && /^Mac/i.test(navigator.platform);
  return isTauriShell() && !IS_MAC_APP_STORE && (onMac || IS_WINDOWS) &&
    isFirebaseSyncConfigured() && id && /^[A-Za-z0-9-]{1,128}\.apps\.googleusercontent\.com$/.test(id)
    ? id
    : null;
}

export function useDesktopGoogleAuth(active: boolean) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const attempt = useRef<symbol | null>(null);
  const nativeCancellation = useRef<Promise<unknown>>(Promise.resolve());
  const clientId = desktopGoogleClientId();
  const clearError = useCallback(() => setError(null), []);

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
    if (!clientId || !active || attempt.current) return false;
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
      const token = await invoke<string | null>("start_google_oauth", { clientId });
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
  }, [active, clientId]);

  return { available: clientId !== null, busy, error, run, cancel, clearError };
}
