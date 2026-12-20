import { useEffect, useRef, useState } from "react";
import { ArrowRight } from "lucide-react";
import { askThought, questionAllowance, QuestionLimit, reportReply, type Allowance, type ThoughtAnswer } from "../../lib/askThought";
import { thoughtContext, withoutInvitations } from "../../lib/thoughtText";
import { DESKTOP_MODIFIER } from "../../lib/desktopPlatform";
import type { Fragment, Encounter } from "../../lib/recordApi";
import { Verb } from "./Verb";

type Props = {
  uid: string;
  fragment: Fragment;
  encounter?: Encounter;
  close: () => void;
  save: (answer: string) => Promise<void>;
};

export function AskThought({ uid, fragment, encounter, close, save }: Props) {
  const [status, setStatus] = useState<Allowance>();
  const [check, setCheck] = useState(0);
  const [question, setQuestion] = useState("");
  const [reply, setReply] = useState<ThoughtAnswer>();
  const [source, setSource] = useState(false);
  const [busy, setBusy] = useState<"asking" | "saving" | "reporting">();
  const [report, setReport] = useState<"confirm" | "done">();
  const [error, setError] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  const info = thoughtContext(fragment, encounter, source);
  const privateLink = question !== withoutInvitations(question);
  const disabled = !status?.remaining || !!busy || !question.trim() || !info.context || privateLink || info.context.length > 19000;
  useEffect(() => {
    let stale = false;
    setError("");
    setStatus(undefined);
    void questionAllowance(uid).then(
      result => { if (!stale) setStatus(result); },
      e => { if (!stale) setError(e.message); },
    );
    return () => { stale = true; };
  }, [uid, check]);
  useEffect(() => {
    if (!reply) field.current?.focus({ preventScroll: true });
  }, [reply]);

  useEffect(() => {
    if (!status || reply) return;
    const remaining = Date.parse(status.resetsAt) - Date.now();
    if (remaining <= 0 || remaining > 2147483000) return;
    const timer = setTimeout(() => setCheck(n => n + 1), remaining + 100);
    return () => clearTimeout(timer);
  }, [status, reply]);

  async function ask() {
    if (disabled) return;
    setBusy("asking"); setError("");
    try {
      const result = await askThought(uid, question.trim(), info.context);
      setStatus(result.allowance);
      setReply(result);
    } catch (e) {
      if (e instanceof QuestionLimit) setStatus(e.allowance);
      else setError(e instanceof Error ? e.message : "Couldn’t ask. Try again.");
    } finally { setBusy(undefined); }
  }
  async function keep() {
    if (!reply || busy) return;
    setBusy("saving"); setError("");
    try { await save(reply.answer); }
    catch { setError("Couldn’t save the reply. Try again."); }
    finally { setBusy(undefined); }
  }
  async function sendReport() {
    if (!reply || busy) return;
    setBusy("reporting"); setError("");
    try { await reportReply(uid, reply.answer); setReport("done"); }
    catch { setError("Couldn’t report the reply. Try again."); }
    finally { setBusy(undefined); }
  }
  const exhausted = status && status.remaining === 0;
  return <div className="thought-ask">
    <div className="thought-ends">
      <span>{reply ? "Your question" : "Ask with AI"}</span>
      <span className="thought-links">
        {status && !exhausted && <i>{status.remaining} {status.pro ? "Pro" : "free"} {status.remaining === 1 ? "question" : "questions"} left this month</i>}
        <Verb quiet onClick={close}>close</Verb>
      </span>
    </div>
    {reply ? <>
      <p className="thought-question">{question.trim()}</p>
      <div className="thought-answer" role="status"><i>AI reply{reply.truncated ? " · shortened" : ""}</i>
        <p>{reply.answer}</p>
      </div>
      <div className="thought-ends">
        <span className="thought-links">
          <Verb quiet disabled={!!busy} onClick={() => {
            setReply(undefined); setReport(undefined); setQuestion(""); setError("");
          }}>ask again</Verb>
          {!report && <Verb quiet disabled={!!busy} onClick={() => setReport("confirm")}>report</Verb>}
          {report === "done" && "Reported."}
        </span>
        <Verb disabled={!!busy} onClick={keep}>{busy === "saving" ? "saving…" : "save with this thought"} ↵</Verb>
      </div>
      {report === "confirm" ? <div className="thought-links">Send this answer to Chinotto for review?
        <Verb disabled={!!busy} onClick={sendReport}>send report</Verb>
        <Verb quiet onClick={() => setReport(undefined)}>cancel</Verb></div>
        : <p className="thought-caption">Only saved replies appear in your Record.</p>}
    </> : exhausted ? <>
      <h3>{status.inFlight ? "A question is still being processed." : "You’ve used your " + status.limit + (status.pro ? " Pro" : " free") + " questions."}</h3>
      <p>Questions renew on {new Date(status.resetsAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" })} (UTC). Writing and sharing stay available.</p>
      {!status.pro && <p><i>Chinotto Pro · {status.proLimit} questions a month</i></p>}
      <Verb onClick={() => setCheck(check + 1)}>check status</Verb>
    </> : <>
      <textarea ref={field} rows={2} placeholder="Ask about this thought…" aria-label="Question for AI"
        value={question} maxLength={2000} disabled={!!busy} onChange={e => setQuestion(e.target.value)}
        onKeyDown={e => {
          if (!e.nativeEvent.isComposing && e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault(); void ask();
          }
        }} />
      {info.source && <label><input type="checkbox" checked={source} disabled={!!busy}
        onChange={e => setSource(e.target.checked)}/> Include source · {info.source}</label>}
      <p>Only this thought and your question go to Google Gemini.</p>
      {info.context && <details><summary>Review text{info.context.includes("[…]") ? " · shortened" : ""}</summary><p>{info.context}</p></details>}
      {privateLink && <p role="alert">Remove the private invitation from your question.</p>}
      {!info.context && <p>{info.source ? "Include the source above to ask about this link." : "This thought has no text to send."}</p>}
      {info.context.length > 19000 && <p role="alert">The source is too long. Leave it out to continue.</p>}
      <div className="thought-ends">
        <span>{!status && !error ? "Checking allowance…" : DESKTOP_MODIFIER + " ↵"}</span>
        <Verb disabled={disabled} onClick={ask}>{busy === "asking" ? "waiting for a reply…" : "send to Google Gemini"} <ArrowRight size={17} strokeWidth={1.2}/></Verb>
      </div>
    </>}
    {error && <p role="alert">{error} {!status && <Verb onClick={() => setCheck(check + 1)}>try again</Verb>}</p>}
  </div>;
}
