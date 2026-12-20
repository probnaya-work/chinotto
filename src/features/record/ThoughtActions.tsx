import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Encounter, Fragment } from "../../lib/recordApi";
import { isFirebaseSyncConfigured } from "../../lib/firebaseConfig";
import { withoutInvitations } from "../../lib/thoughtText";
import { ShareThought } from "./ShareThought";
import { AskThought } from "./AskThought";
import { Verb } from "./Verb";
import "./thoughtActions.css";

export type ThoughtPanel = "share" | "ask";

export function ThoughtActions({ active, toggle, children }: {
  active?: ThoughtPanel;
  toggle: (panel?: ThoughtPanel) => void;
  children: ReactNode;
}) {
  const [more, setMore] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!more) return;
    function outside(e: Event) {
      if (!menu.current?.contains(e.target as Node)) setMore(false);
    }
    function key(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      e.stopPropagation(); e.preventDefault(); setMore(false);
      menu.current?.querySelector("button")?.focus();
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    window.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      window.removeEventListener("keydown", key, true);
    };
  }, [more]);
  return <div className="thought-actions">
    {(["share", "ask"] as const).map(action =>
      <Verb key={action} aria-expanded={active === action}
        onClick={() => toggle(active === action ? undefined : action)}>
        {action === "share" ? "send to contact" : "ask with AI"}
      </Verb>)}
    <div ref={menu}>
      <Verb aria-label="More actions" aria-expanded={more} onClick={() => { toggle(); setMore(!more); }}>· · ·</Verb>
      {more && <div className="thought-more" onClickCapture={() => setMore(false)}>{children}</div>}
    </div>
  </div>;
}

export function ThoughtDetail({ uid, fragment, encounter, active, save, close, openSync }: {
  uid?: string;
  fragment: Fragment;
  encounter?: Encounter;
  active: ThoughtPanel;
  save: (answer: string) => Promise<void>;
  close: () => void;
  openSync?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = ref.current;
    if (node && node.getBoundingClientRect().bottom > window.innerHeight - 36) {
      node.scrollIntoView({ block: "nearest" });
    }
  }, [active]);
  const parts = [fragment.body];
  for (const extra of [encounter?.selectedText, encounter?.urlRaw]) {
    if (extra && !parts.some(p => p.includes(extra))) parts.push(extra);
  }
  const body = parts.filter(p => p.trim()).join("\n\n");
  const unavailable = !body ? "This thought has no text to send."
    : active === "share" && withoutInvitations(body) !== body ? "Private invitations can’t be forwarded with a thought."
    : !isFirebaseSyncConfigured() ? "Online features aren’t configured in this build."
    : !uid ? "Connect this device in Sync to " + (active === "ask" ? "ask about a thought." : "send a thought.") : null;
  return <div ref={ref} className="thought-panel">
    {unavailable || !uid ? <div className="thought-ends">
      <span>{unavailable}</span>
      {!uid && openSync && isFirebaseSyncConfigured() && <Verb onClick={openSync}>open sync →</Verb>}
      <Verb quiet onClick={close}>close</Verb>
    </div> : active === "share"
      ? <ShareThought uid={uid} entry={{ id: fragment.id, body }} close={close}/>
      : <AskThought uid={uid} fragment={fragment} encounter={encounter} close={close} save={save}/>}
  </div>;
}
