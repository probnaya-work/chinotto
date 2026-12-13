import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { Settings } from "./Settings";

vi.mock("../../lib/desktopPlatform", () => ({
  DESKTOP_DEVICE: "this PC",
  DESKTOP_MODIFIER: "Ctrl+",
  IS_WINDOWS: true,
}));

it("keeps Windows settings and the Sync entry point specific to this PC", () => {
  const onOpenSync = vi.fn();
  const onAppearance = vi.fn();
  render(<Settings
    version="3.1.2"
    syncLine="off · working locally."
    syncVerb="set up"
    onOpenSync={onOpenSync}
    hasAccount={false}
    microphone="denied"
    onOpenSystemSettings={vi.fn()}
    onTryMenuBar={vi.fn()}
    appearance="system"
    onAppearance={onAppearance}
    liftContrast={false}
    onLiftContrast={vi.fn()}
    textScale={100}
    onTextScale={vi.fn()}
    iconVariant="dark"
    onIconVariant={vi.fn()}
    onExport={vi.fn()}
    exportNote=""
    backupLine="never"
    onBackUpNow={vi.fn()}
    analyticsOn={false}
    onAnalytics={vi.fn()}
    updateLine="Windows beta · updates are installed manually"
    updateVerb={null}
    onUpdate={vi.fn()}
    onDeleteAccount={vi.fn()}
    onLeave={vi.fn()}
  />);

  expect(screen.getByText("settings · this PC")).toBeInTheDocument();
  expect(screen.getByText("follows Windows appearance.")).toBeInTheDocument();
  expect(screen.getAllByText("Ctrl+Shift+K").length).toBeGreaterThan(0);
  expect(screen.queryByText(/microphone|menu bar|dock icon|macOS/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /set up/ }));
  expect(onOpenSync).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "appearance: light" }));
  expect(onAppearance).toHaveBeenCalledWith("light");
});
