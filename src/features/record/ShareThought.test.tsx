import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ShareThought } from "./ShareThought";
import * as sharing from "../../lib/contactSharing";

const db = {};
vi.mock("../../lib/desktopFirestoreSync", () => ({ getOrInitFirestore: () => db }));
vi.mock("../../lib/syncDevices", () => ({ canSyncOnDesktopDevice: () => true }));
vi.mock("../../lib/contactSharing", async importOriginal => ({
  ...await importOriginal<typeof sharing>(),
  watchContacts: vi.fn(),
  inviteContact: vi.fn(),
  acceptedContact: vi.fn(),
  sendEntry: vi.fn(),
}));

const token = "53cc5b48-56ca-43a8-858b-11c348851851";
const person = { uid: "recipient", name: "Rita", invitationToken: token };

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

async function openLink() {
  vi.useFakeTimers();
  vi.mocked(sharing.watchContacts).mockImplementation((_db, _uid, receive) => {
    receive([]);
    return () => {};
  });
  vi.mocked(sharing.inviteContact).mockResolvedValue("https://getchinotto.app/invite#alex:" + token);
  const view = render(<ShareThought uid="alex" entry={{id:"one",body:"Bring tea"}} close={() => {}} />);
  fireEvent.click(screen.getByText("invite someone"));
  fireEvent.change(screen.getByLabelText(/Name your contact/), {target:{value:"Alex"}});
  await act(async () => { fireEvent.click(screen.getByText("create invitation link")); });
  expect(screen.getByText("copy invitation link")).toBeInTheDocument();
  return view;
}

it("returns to the new contact without auto-sending when the live stream is delayed", async () => {
  vi.mocked(sharing.acceptedContact).mockResolvedValue(person);
  await openLink();
  await act(() => vi.advanceTimersByTimeAsync(3000));
  expect(sharing.acceptedContact).toHaveBeenCalledWith(db, "alex", token);
  expect(screen.getByText("Rita")).toBeInTheDocument();
  expect(screen.queryByText("copy invitation link")).toBeNull();
  expect(sharing.sendEntry).not.toHaveBeenCalled();
  await act(() => vi.advanceTimersByTimeAsync(9000));
  expect(sharing.acceptedContact).toHaveBeenCalledTimes(1);
});

it("keeps the active link when another contact arrives and stops checking on close", async () => {
  const view = await openLink();
  const receive = vi.mocked(sharing.watchContacts).mock.calls[0][2];
  act(() => receive([{ ...person, invitationToken:"another" }]));
  expect(screen.getByText("copy invitation link")).toBeInTheDocument();
  view.unmount();
  await act(() => vi.advanceTimersByTimeAsync(6000));
  expect(sharing.acceptedContact).not.toHaveBeenCalled();
});
