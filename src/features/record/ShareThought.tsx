import { useEffect, useRef, useState } from "react";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { ArrowRight, Plus } from "lucide-react";
import { getOrInitFirestore } from "../../lib/desktopFirestoreSync";
import { invokeRecord } from "../../lib/recordPrivacy";
import { canSyncOnDesktopDevice } from "../../lib/syncDevices";
import * as sharing from "../../lib/contactSharing";
import { animate } from "./contour/animate";
import poster from "./contour/contour.png";
import { Verb } from "./Verb";

function Echo({ label, text }: { label: string; text: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (canvas.current && typeof WebGL2RenderingContext !== "undefined") return animate(canvas.current, text);
  }, [text]);
  return <figure>
    <div className="echo-art">
      <img src={poster} alt="" />
      <canvas ref={canvas} aria-hidden="true" width="651" height="420" />
    </div>
    <figcaption>{label}</figcaption>
  </figure>;
}

type Step = "people" | "confirm" | "sent" | "invite" | "link" | "paste" | "accept" | "manage" | "disconnect";
type Props = { uid: string; entry?: sharing.SharedEntry; close: () => void };
const arrow = <ArrowRight size={18} strokeWidth={1.2} aria-hidden />;

export function ShareThought({ uid, entry, close }: Props) {
  const [people, setPeople] = useState<sharing.Contact[]>();
  const [step, setStep] = useState<Step>("people");
  const [person, setPerson] = useState<sharing.Contact>();
  const [name, setName] = useState("");
  const [link, setLink] = useState("");
  const [paste, setPaste] = useState("");
  const [invite, setInvite] = useState<sharing.Invitation>();
  const [blocked, setBlocked] = useState<sharing.Contact[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const db = getOrInitFirestore();
  useEffect(() => sharing.watchContacts(db, uid, setPeople, () => {
    setPeople(undefined);
    setError("Couldn’t load your contacts. Check Sync and try again.");
  }), [db, uid, retry]);

  const pendingToken = link ? sharing.parseInvitation(link).token : undefined;
  const connected = pendingToken ? people?.find(p => p.invitationToken === pendingToken) : undefined;
  useEffect(() => {
    if (!connected) return;
    setLink("");
    if (step === "link" || step === "people") {
      setStep("people");
      setNotice(connected.name + " is in your contacts.");
    }
  }, [connected, step]);

  useEffect(() => {
    if (!pendingToken || connected) return;
    let stopped = false;
    let pending = false;
    let tries = 0;
    async function check() {
      if (document.hidden || pending || !pendingToken || !canSyncOnDesktopDevice(uid)) return;
      pending = true;
      try {
        const match = await sharing.acceptedContact(db, uid, pendingToken);
        if (!stopped && match) {
          setPeople(current => [...(current ?? []).filter(p => p.uid !== match.uid), match]
            .sort((a, b) => a.name.localeCompare(b.name)));
        }
      } catch {
        // Keep the subscription active when the server is temporarily unreachable.
      } finally { pending = false; }
    }
    const timer = window.setInterval(() => {
      if (++tries >= 20) window.clearInterval(timer);
      void check();
    }, 3000);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [db, uid, pendingToken, connected]);

  function go(next: Step) {
    setError("");
    setNotice("");
    setStep(next);
  }
  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (!canSyncOnDesktopDevice(uid)) throw new Error("Check Sync before continuing.");
      await action();
    } catch (e) {
      setError(e instanceof Error && !("code" in e) ? e.message :
        "Couldn’t complete that step. Check your connection and contact, then try again.");
    } finally { setBusy(false); }
  }
  async function send() {
    if (!person || !entry) return;
    const delivery = await sharing.deliveryIdFor(uid, person.uid, entry,
      value => invokeRecord<string>("hash_record_sync_value", { value }));
    if (!canSyncOnDesktopDevice(uid)) throw new Error("Check Sync before sending.");
    const result = await sharing.sendEntry(db, uid, person.uid, entry.body, delivery);
    go("sent");
    if (result === "already sent") setNotice("Already sent. No duplicate was made.");
  }
  const paired = (step === "confirm" || step === "sent") && person;
  const managing = step === "manage" || !entry;
  const back = <Verb quiet disabled={busy} onClick={() => go("people")}>‹ contacts</Verb>;
  const nameInput = <input placeholder="Your name" aria-label="Name your contact will see"
    maxLength={80} value={name} onChange={e => setName(e.target.value)} disabled={busy}/>;
  return <div className="thought-pair">
    <div className={"echo-pair " + step}>
      <Echo text={entry?.body ?? "Your Record"} label="Your Record" />
      {paired && <>{arrow}<Echo text={entry?.body ?? ""} label={"To " + person.name}/></>}
    </div>
    <div className="thought-contacts">
      <div className="thought-ends">
        {step === "people" ? (entry ? "Send to" : "Your contacts") : step === "sent" ? <i>Sent to {person?.name}</i> : back}
        <Verb quiet onClick={close}>close</Verb>
      </div>
      {(step === "people" || managing) && <>
        {step === "manage" && <h3>{entry ? "Manage contacts" : "Blocked contacts"}</h3>}
        {!people && !error && <p role="status">Loading contacts…</p>}
        {people?.length === 0 && step === "people" && <p>No contacts yet.</p>}
        {(entry || step !== "manage") && people?.map(p => <Verb key={p.uid} onClick={() => {
          setPerson(p);
          go(managing ? "disconnect" : "confirm");
        }}><bdi>{p.name}</bdi>{managing ? "manage" : arrow}</Verb>)}
        {step === "manage" ? blocked.map(p => <Verb key={p.uid} disabled={busy} onClick={() => run(async () => {
          await sharing.unblockContact(db, uid, p.uid);
          setBlocked(blocked.filter(b => b.uid !== p.uid));
        })}><bdi>{p.name}</bdi>unblock</Verb>) : <>
          <div className="thought-links">
            <Verb onClick={() => go(link ? "link" : "invite")}><Plus size={15}/> invite someone</Verb>
            <Verb quiet onClick={() => go("paste")}>use invitation</Verb>
            <Verb quiet disabled={busy} onClick={() => run(async () => {
              const excluded = await sharing.blockedContacts(db, uid);
              setBlocked(excluded);
              if (!entry && !excluded.length) { setNotice("No blocked contacts."); return; }
              go("manage");
            })}>{entry ? "manage" : "blocked contacts"}</Verb>
          </div>
        </>}
        {!people && error && <Verb onClick={() => { setError(""); setRetry(retry + 1); }}>try again</Verb>}
      </>}
      {step === "confirm" && person && <>
        <h3>Send to <bdi>{person.name}</bdi>?</h3>
        <p>They’ll get this thought with your name. Later edits stay separate.</p>
        <div className="thought-ends">
          <Verb quiet onClick={close}>cancel</Verb>
          <Verb disabled={busy} onClick={() => run(send)}>{busy ? "sending…" : "send"} {arrow}</Verb>
        </div>
      </>}
      {step === "sent" && <><h3>A copy is in {person?.name}’s Record.</h3>
        <div className="thought-ends"><Verb quiet onClick={() => go("people")}>send to someone else</Verb>
        <Verb onClick={close}>done</Verb></div></>}
      {step === "invite" && <>
        <h3>Invite someone</h3><p>They’ll see your name. Your Record stays private.</p>{nameInput}
        <Verb disabled={busy || !name.trim()} onClick={() => run(async () => {
          setLink(await sharing.inviteContact(db, uid, name, crypto.randomUUID()));
          go("link");
        })}>{busy ? "creating…" : "create invitation link"} {arrow}</Verb>
      </>}
      {step === "link" && <>
        <h3>Your invitation is ready.</h3>
        <p>Nothing has been sent yet. Share privately with one person within seven days.</p>
        <div className="thought-ends">
          <Verb quiet disabled={busy} onClick={() => run(async () => {
            await sharing.revokeInvitation(db, uid, link);
            setLink(""); go("people"); setNotice("Link revoked.");
          })}>revoke link</Verb>
          <Verb disabled={busy} onClick={() => run(async () => {
            await writeText(link); setNotice("Copied. Paste it into a private message.");
          })}>copy invitation link {arrow}</Verb>
        </div>
      </>}
      {step === "paste" && <>
        <h3>Use an invitation</h3>
        <input aria-label="Invitation link" placeholder="Paste the link" value={paste} autoComplete="off"
          disabled={busy} onChange={e => setPaste(e.target.value)}/>
        <Verb disabled={busy || !paste.trim()} onClick={() => run(async () => {
          const preview = await sharing.previewInvitation(db, uid, paste);
          if (preview.connected) { go("people"); setNotice("Already in your contacts."); return; }
          setInvite(preview); go("accept");
        })}>review invitation {arrow}</Verb>
      </>}
      {step === "accept" && invite && <>
        <h3>Connect with {invite.name}?</h3><p>They’ll see your name and can send you thoughts.</p>
        {nameInput}
        <Verb disabled={busy || !name.trim()} onClick={() => run(async () => {
          await sharing.acceptInvitation(db, uid, name, invite);
          setPaste(""); setInvite(undefined); go("people"); setNotice(invite.name + " is in your contacts.");
        })}>accept invitation {arrow}</Verb>
      </>}
      {step === "disconnect" && person && <>
        <h3>{person.name}</h3>
        <p>Removing or blocking disconnects both of you. Reports include their account ID, never your thoughts.</p>
        <div className="thought-links">
          {(["remove", "block", "block and report"] as const).map(label =>
            <Verb key={label} disabled={busy} onClick={() => run(async () => {
              if (label === "remove") await sharing.removeContact(db, uid, person.uid);
              else await sharing.blockContact(db, uid, person, label === "block and report");
              go("people"); setNotice(label === "remove" ? "Contact removed." : "Contact blocked.");
            })}>{label}</Verb>)}
        </div>
      </>}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
    </div>
  </div>;
}
