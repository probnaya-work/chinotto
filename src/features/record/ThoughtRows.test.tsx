import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import type { Fragment } from "../../lib/recordApi";
import { FragmentRow } from "./FragmentRow";
import { CompactRow } from "./CompactRow";
import { continuationLabel } from "./format";

const fragment: Fragment = {
  id: "capture", body: "First\nSecond", capturedAt: "2026-12-20T07:12:00Z",
  captureMethod: "typed", captureOrigin: "desktop", correctedAt: null, correctionCount: 0, legacyEditCount: 0,
};

it("preserves typed breaks across expanded and compact rows without changing the one-line tiers", () => {
  const view = render(<FragmentRow fragment={fragment} now={new Date()} />);
  expect(screen.getByText("First Second")).toHaveStyle({whiteSpace:"pre-wrap"});
  for (const tier of ["d1", "d2", "d3", "d4"] as const) {
    view.rerender(<CompactRow fragment={fragment} tier={tier}/>);
    const row = screen.getByRole("listitem");
    expect(row.textContent).toContain(fragment.body);
    expect(row.style.whiteSpace).toBe(tier === "d1" || tier === "d2" ? "pre-wrap" : "nowrap");
  }
});

it("uses the singular caption for one continuation", () => {
  expect(continuationLabel(1)).toBe("continued once");
  expect(continuationLabel(2)).toBe("continued 2 times");
});
