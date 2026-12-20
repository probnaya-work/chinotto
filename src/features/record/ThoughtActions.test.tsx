import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ThoughtDetail } from "./ThoughtActions";
import { askThought, questionAllowance } from "../../lib/askThought";
import type { Fragment } from "../../lib/recordApi";
import { thoughtContext } from "../../lib/thoughtText";
import { parseInvitation } from "../../lib/contactSharing";

vi.mock("../../lib/firebaseConfig", () => ({isFirebaseSyncConfigured: () => true}));
vi.mock("../../lib/askThought", () => ({askThought: vi.fn(), questionAllowance: vi.fn()}));

const fragment: Fragment = {
  id: "one", body: "The tram was empty.", capturedAt: "2026-12-20T07:12:00Z",
  captureMethod: "typed", captureOrigin: "desktop", correctedAt: null, correctionCount: 0, legacyEditCount: 0,
};
const props = {fragment, uid: "test", save: vi.fn(), close: vi.fn()};
const limit = {remaining: 1, limit: 5, pro: false, proLimit: 300, inFlight: 0, resetsAt: "2027-01-01T00:00:00Z"};
const link = "https://getchinotto.app/invite#alex:53cc5b48-56ca-43a8-858b-11c348851851";

it("keeps invitation tokens and link queries out of questions", () => {
  expect(parseInvitation(link).from).toBe("alex");
  expect(() => parseInvitation(link + "#extra")).toThrow();
  const context = thoughtContext({...fragment, body: link + " https://example.test/one?private=1#data"}).context;
  expect(context).not.toContain("alex:");
  expect(context).not.toContain("private=1");
  expect(thoughtContext({...fragment,body:"https://example.test/?x=1"}).context).toBe("");
});

it("keeps the reply out of the Record until explicitly saved, even on the last question", async () => {
  vi.mocked(questionAllowance).mockResolvedValueOnce(limit);
  vi.mocked(askThought).mockResolvedValueOnce({answer:"Keep the pause.",truncated:false,allowance:{...limit,remaining:0}});
  render(<ThoughtDetail {...props} active="ask"/>);
  await screen.findByText(/1 free question/);
  expect(screen.queryByText(/review text/i)).toBeNull();
  expect(screen.getByText(/Only this thought and your question/)).toBeInTheDocument();
  const input = screen.getByLabelText("Question for AI");
  fireEvent.change(input, {target:{value:link}});
  expect(screen.getByText("send to Google Gemini")).toBeDisabled();
  fireEvent.change(input, {target:{value:"What detail?"}});
  fireEvent.keyDown(input, {key:"Enter"});
  expect(askThought).not.toHaveBeenCalled();
  fireEvent.keyDown(input, {key:"Enter",metaKey:true});
  await screen.findByText("Keep the pause.");
  expect(askThought).toHaveBeenCalledWith("test","What detail?","My thought:\nThe tram was empty.");
  expect(props.save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText(/save with this thought/));
  await waitFor(() => expect(props.save).toHaveBeenCalledWith("Keep the pause."));
});

it("shows a real allowance boundary without hiding sharing or resending a question", async () => {
  vi.mocked(questionAllowance).mockResolvedValueOnce({...limit, remaining:0});
  render(<ThoughtDetail {...props} active="ask"/>);
  expect(await screen.findByText(/300 questions a month/)).toBeInTheDocument();
  expect(screen.queryByLabelText("Question for AI")).toBeNull();
});

it("requires a connected profile before opening contacts", () => {
  const openSync = vi.fn();
  render(<ThoughtDetail {...props} active="share" uid={undefined} openSync={openSync}/>);
  fireEvent.click(screen.getByText(/open sync/));
  expect(openSync).toHaveBeenCalledOnce();
});

it("warns about truncation without repeating the thought in a disclosure", async () => {
  vi.mocked(questionAllowance).mockResolvedValueOnce(limit);
  const body = "word ".repeat(1700);
  render(<ThoughtDetail {...props} fragment={{...fragment, body}} active="ask"/>);
  await screen.findByText(/1 free question/);
  expect(screen.getByText(/Long text will be shortened/)).toBeInTheDocument();
  expect(screen.queryByText(/review text|word word/i)).toBeNull();
});
