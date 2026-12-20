import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useFindInput } from "./useFindInput";
import { Capture } from "./Capture";

const base = {
  value: "",
  onChange: vi.fn(),
  onLeave: vi.fn(),
  onStand: vi.fn(),
};

describe("desktop voice gestures", () => {
  it("keeps both halves of a quick space tap on the original field", () => {
    const start = vi.fn();
    const release = vi.fn();
    render(
      <Capture
        {...base}
        onStartSpeaking={start}
        onReleaseSpeaking={release}
      />,
    );

    const field = screen.getByLabelText("Capture a thought");
    fireEvent.keyDown(field, { key: " " });
    fireEvent.keyUp(field, { key: " " });
    expect(start).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("keeps both halves of a quick mouse click on the hint", () => {
    const start = vi.fn();
    const release = vi.fn();
    render(
      <Capture
        {...base}
        onStartSpeaking={start}
        onReleaseSpeaking={release}
      />,
    );

    const hint = screen.getByText("◌ hold space · tap locks");
    fireEvent.mouseDown(hint);
    fireEvent.mouseUp(hint);
    expect(start).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("makes a hands-free recording explicitly stoppable by click", () => {
    const finish = vi.fn();
    render(
      <Capture
        {...base}
        speaking
        speakingLocked
        onFinishSpeaking={finish}
      />,
    );

    const instruction = screen.getByText(
      "hands-free · click or space to leave it · esc to drop",
    );
    fireEvent.mouseDown(instruction.parentElement!);
    expect(finish).toHaveBeenCalledTimes(1);
  });
});

function FindCapture() {
  const field = useFindInput();
  return <Capture value={field.input} onChange={field.setInput} onFind={field.startFind}
    onLeaveFind={field.leaveFind} onLeave={base.onLeave} onStand={base.onStand} />;
}
it('opens visible Find in the focused field and gives an unfinished capture back', () => {
  render(<FindCapture />);
  const field = screen.getByLabelText('Capture a thought');
  fireEvent.change(field, { target: { value: 'unfinished thought' } });
  fireEvent.click(screen.getByRole('button', { name: 'Find in the Record' }));
  expect(field).toHaveValue('/');
  expect(field).toHaveFocus();
  fireEvent.change(field, { target: { value: '/query' } });
  fireEvent.click(screen.getByRole('button', { name: 'back to capture' }));
  expect(field).toHaveValue('unfinished thought');
  expect(field).toHaveFocus();
});

it('treats a date or slash as new wording in protected capture', () => {
  const leave = vi.fn(); const stand = vi.fn();
  const view = render(<Capture {...base} value="march 2024" captureOnly onLeave={leave} onStand={stand} />);
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
  expect(leave).toHaveBeenCalledWith('march 2024'); expect(stand).not.toHaveBeenCalled();
  view.rerender(<Capture {...base} value="/a new thought" captureOnly onLeave={leave} onStand={stand} />);
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
  expect(leave).toHaveBeenCalledWith('/a new thought');
});
