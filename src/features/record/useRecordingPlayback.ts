import { useCallback, useEffect, useRef, useState } from "react";
import { recordingPlaybackStatus, toggleRecordingPlayback } from "../../lib/recordApi";
import { recordCanRead, recordEpoch } from "../../lib/recordPrivacy";
import type { Fragment } from "../../lib/recordApi";

export function useRecordingPlayback(onError: (message: string | null) => void) {
  const [playingId, setPlayingId] = useState<string | null>(null);
  const pending = useRef(false);

  const play = useCallback(async (fragment: Fragment) => {
    if (pending.current || !recordCanRead()) return;
    pending.current = true;
    const epoch = recordEpoch();
    onError(null);
    try {
      setPlayingId(await toggleRecordingPlayback(fragment.id));
    } catch (error) {
      setPlayingId(null);
      if (recordCanRead() && recordEpoch() === epoch) onError(String(error));
    } finally {
      pending.current = false;
    }
  }, [onError]);

  useEffect(() => {
    const reset = () => setPlayingId(null);
    window.addEventListener("chinotto-record-locked", reset);
    return () => window.removeEventListener("chinotto-record-locked", reset);
  }, []);

  useEffect(() => {
    if (!playingId) return;
    let active = true;
    const poll = window.setInterval(async () => {
      if (pending.current) return;
      const current = await recordingPlaybackStatus().catch(() => null);
      if (active && !pending.current) setPlayingId(current);
    }, 250);
    return () => {
      active = false;
      window.clearInterval(poll);
    };
  }, [playingId]);

  return { playingId, play };
}
