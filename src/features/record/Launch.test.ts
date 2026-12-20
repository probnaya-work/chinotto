import { act, render, renderHook, screen } from "@testing-library/react";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  Launch,
  LAUNCH_EXIT_MS,
  LAUNCH_EXIT_REDUCED_MS,
  LAUNCH_HOLD_MS,
  LAUNCH_HOLD_REDUCED_MS,
  launchExitMs,
  launchHoldMs,
  useLaunch,
} from "./Launch";

it("shows the launch mark first and removes it after handing off to the app", () => {
  const { container, rerender } = render(createElement(Launch, { phase: "mark" }));
  expect(screen.getByRole("img", { name: "Chinotto" })).toBeInTheDocument();
  expect(container.firstElementChild).toHaveStyle({ pointerEvents: "auto" });

  rerender(createElement(Launch, { phase: "leaving" }));
  expect(container.firstElementChild).toHaveStyle({ pointerEvents: "none" });

  rerender(createElement(Launch, { phase: "done" }));
  expect(container).toBeEmptyDOMElement();
});

it("does not replay the launch when the first usable surface changes after launch", () => {
  vi.useFakeTimers();
  try {
    const { result, rerender, unmount } = renderHook(({ ready }) => useLaunch(ready), {
      initialProps: { ready: false },
    });
    expect(result.current).toBe("mark");
    rerender({ ready: true });
    act(() => vi.advanceTimersByTime(LAUNCH_HOLD_MS));
    expect(result.current).toBe("leaving");
    rerender({ ready: false });
    act(() => vi.advanceTimersByTime(LAUNCH_EXIT_MS));
    expect(result.current).toBe("done");
    rerender({ ready: true });
    expect(result.current).toBe("done");
    unmount();
  } finally {
    vi.useRealTimers();
  }
});

describe("the launch hold", () => {
  it("holds the rest of the window when the record was quick", () => {
    expect(launchHoldMs(0)).toBe(LAUNCH_HOLD_MS);
    expect(launchHoldMs(600)).toBe(LAUNCH_HOLD_MS - 600);
  });

  it("never extends a slow record", () => {
    // The rule the design states outright: if loading took longer than the hold, the
    // lockup leaves at once. Launch may only ever make a fast start slower.
    expect(launchHoldMs(LAUNCH_HOLD_MS)).toBe(0);
    expect(launchHoldMs(LAUNCH_HOLD_MS + 1)).toBe(0);
    expect(launchHoldMs(30_000)).toBe(0);
  });

  it("is a ceiling, so the total is never more than the window", () => {
    for (const load of [0, 100, 1_000, 2_599, 2_600, 10_000]) {
      expect(load + launchHoldMs(load)).toBeLessThanOrEqual(
        Math.max(LAUNCH_HOLD_MS, load),
      );
    }
  });

  it("marks the moment more briefly under reduced motion, and still never waits", () => {
    expect(launchHoldMs(0, true)).toBe(LAUNCH_HOLD_REDUCED_MS);
    expect(launchHoldMs(LAUNCH_HOLD_REDUCED_MS + 10, true)).toBe(0);
    expect(launchExitMs(true)).toBe(LAUNCH_EXIT_REDUCED_MS);
    expect(launchExitMs()).toBe(LAUNCH_EXIT_MS);
  });

  it("keeps the reduced-motion path shorter than the full one", () => {
    expect(LAUNCH_HOLD_REDUCED_MS).toBeLessThan(LAUNCH_HOLD_MS);
    expect(LAUNCH_EXIT_REDUCED_MS).toBeLessThan(LAUNCH_EXIT_MS);
  });
});
