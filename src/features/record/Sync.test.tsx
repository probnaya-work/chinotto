import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Sync, type SyncProps } from "./Sync";

function props(overrides: Partial<SyncProps> = {}): SyncProps {
  return {
    state: "off",
    offline: false,
    pending: 0,
    devices: null,
    conflicts: [],
    now: new Date("2026-10-04T20:00:00Z"),
    phoneReady: false,
    onAlreadyDone: vi.fn(),
    onContinueWithApple: vi.fn(),
    onCancelSignIn: vi.fn(),
    qrUrl: "https://getchinotto.app/sync",
    onRemoveDevice: vi.fn(),
    onStopSyncing: vi.fn(),
    onResolveConflict: vi.fn(),
    onOpenFragment: vi.fn(),
    errorMessage: null,
    onLeave: vi.fn(),
    ...overrides,
  };
}

describe("Sync", () => {
  it("explains a device removal and lets the user sign out", () => {
    const onStopSyncing = vi.fn();
    render(<Sync {...props({ state: "revoked", onStopSyncing })} />);

    expect(screen.getByText("this device was removed.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /sign out on/ }));
    expect(onStopSyncing).toHaveBeenCalledOnce();
  });

  it("lets Continue with Apple work on the first click", () => {
    const onContinueWithApple = vi.fn();
    render(<Sync {...props({ onContinueWithApple })} />);

    const button = screen.getByRole("button", { name: "continue with apple" });
    expect(button).toBeEnabled();
    expect(button).toHaveClass("chinotto-verb--filled");
    fireEvent.click(button);
    expect(onContinueWithApple).toHaveBeenCalledOnce();
  });

  it("keeps the recovery action visibly filled after a sign-in error", () => {
    render(<Sync {...props({ state: "error", errorMessage: "The network went away." })} />);

    expect(screen.getByRole("button", { name: "try apple sign-in again" })).toHaveClass(
      "chinotto-verb--filled",
    );
  });

  it("offers an immediate escape from a sign-in request that lost its system sheet", () => {
    const onCancelSignIn = vi.fn();
    render(<Sync {...props({ state: "connecting", onCancelSignIn })} />);

    fireEvent.click(screen.getByRole("button", { name: "cancel and try again" }));
    expect(onCancelSignIn).toHaveBeenCalledOnce();
  });

  it("keeps the same wave through sign-in, device verification and first load", () => {
    const { rerender } = render(<Sync {...props({ state: "connecting" })} />);
    const bars = () => Array.from(screen.getByRole("status").querySelectorAll(".chinotto-rec-bar"));
    const wave = bars();
    expect(wave).toHaveLength(9);
    for (const step of [
      { state: "checking", title: "verifying this device…" },
      { state: "on", recordSync: "loading", title: "loading your record…" },
    ] as const) {
      rerender(<Sync {...props(step)} />);
      expect(screen.getByRole("status")).toHaveTextContent(step.title);
      const current = bars();
      wave.forEach((bar, i) => expect(current[i]).toBe(bar));
    }
    rerender(<Sync {...props({ state: "on" })} />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("stops the wave while device verification waits for the network", () => {
    const { container } = render(<Sync {...props({ state: "checking", offline: true })} />);
    expect(screen.getByText("waiting for a connection.")).toBeInTheDocument();
    expect(container.querySelector(".chinotto-rec-bar")).toBeNull();
  });

  it("shows the actual sign-in failure instead of inventing an expired session", () => {
    render(<Sync {...props({ state: "error", errorMessage: "The network went away." })} />);

    expect(screen.getByText(/The network went away/)).toBeInTheDocument();
    expect(screen.queryByText(/sign-in expired/i)).not.toBeInTheDocument();
  });

  it("offers Google sign-in in a build without Apple sign-in", () => {
    const onContinueWithGoogle = vi.fn();
    render(<Sync {...props({ onContinueWithApple: undefined, onContinueWithGoogle })} />);

    fireEvent.click(screen.getByRole("button", { name: "continue with Google" }));
    expect(onContinueWithGoogle).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "continue with apple" })).toBeNull();
  });

  it("shows the incoming Record until it is ready and offers a retry after failure", () => {
    const onRetryRecordSync = vi.fn();
    const { rerender } = render(<Sync {...props({ state: "on", recordSync: "loading", onRetryRecordSync })} />);

    expect(screen.getByRole("status")).toHaveTextContent("loading your record…");
    expect(screen.getByRole("status")).toHaveTextContent("you can keep writing.");
    expect(screen.queryByText("devices on this record")).toBeNull();
    rerender(<Sync {...props({ state: "on", offline: true, recordSync: "offline", onRetryRecordSync })} />);
    expect(screen.getByRole("status")).toHaveTextContent("waiting for a connection.");
    rerender(<Sync {...props({ state: "on", recordSync: "failed", onRetryRecordSync })} />);
    expect(screen.getByRole("status")).toHaveTextContent("couldn’t load your record.");
    fireEvent.click(screen.getByRole("button", { name: "try again" }));
    expect(onRetryRecordSync).toHaveBeenCalledOnce();

    rerender(<Sync {...props({ state: "on", onRetryRecordSync })} />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("retries linking, rather than opening a new Firebase session, after a link error", () => {
    const onLinkGoogle = vi.fn();
    render(<Sync {...props({ state: "error", onLinkGoogle })} />);

    fireEvent.click(screen.getByRole("button", { name: "try linking Google again" }));
    expect(onLinkGoogle).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "try apple sign-in again" })).toBeNull();
  });
});

it('keeps an unsuccessful metadata send visible while capture remains local', () => {
  render(<Sync {...props({ state: 'on', pending: 1, failed: 1 })} />);
  expect(screen.getByText(/some history or links could not be sent/)).toBeInTheDocument();
});

it("lists same-name devices separately without counting every installation as a new phone", () => {
  const now = new Date();
  const phone = (id: string, days: number, name = "iPhone") => ({
    id, isThisDevice: false, name, platform: "iphone", revokedAt: null,
    lastSeenAt: new Date(now.getTime() - days * 86400000),
  });
  const onRemoveDevice = vi.fn();
  render(<Sync {...props({ state:"on", now, onRemoveDevice, devices:[
    phone("a", 3), phone("b", 0), phone("c", 0), phone("d", 31, "iPad"),
  ] })}/>);
  expect(screen.getAllByText("iPhone")).toHaveLength(2);
  expect(screen.queryByText("iPad")).toBeNull();
  fireEvent.click(screen.getByText("earlier installations · 2 ↓"));
  expect(screen.getAllByText("iPhone")).toHaveLength(3);
  expect(screen.getByText("iPad")).toBeInTheDocument();
  expect(onRemoveDevice).not.toHaveBeenCalled();
});

it("does not mistake the time a difference was found for an edit timestamp", () => {
  const onResolveConflict = vi.fn();
  render(<Sync {...props({state:"on", onResolveConflict, conflicts:[
    {fragmentId:"f",localText:"line\n",remoteText:"line",shows:"local",noticedAt:"2026-10-04T18:12:00Z"},
  ]})}/>);
  expect(screen.getByText(/only the outer spacing differs/)).toBeInTheDocument();
  expect(screen.queryByText(/corrected|edited on two devices/i)).toBeNull();
  expect(onResolveConflict).not.toHaveBeenCalled();
});
