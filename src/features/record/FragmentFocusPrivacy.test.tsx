import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
vi.mock('../../lib/recordApi', () => ({
  lineFor: vi.fn(async () => [{ fragment: { id: 'f1', body: 'private wording', capturedAt: '2026-11-01T10:00:00Z', captureMethod: 'typed', correctionCount: 0 }, position: 0, isContinuation: false }]),
  fragmentHistory: vi.fn(async () => []),
}));
vi.mock('./traces', () => ({ tracesFor: () => [], tracesHeading: () => '', assembleTraces: async () => [] }));
import { FragmentFocus } from './FragmentFocus';
import * as api from '../../lib/recordApi';
const props = { id: 'f1', corpus: [], materials: { encounters: new Map(), voices: new Map() }, onLeave: () => {}, onChanged: () => {}, onOpen: () => {}, onHold: () => {}, onRelease: () => {}, heldIds: new Set<string>() };
it.each(['continue', 'correct'])('removes private DOM while preserving the unfinished %s', async (mode) => {
  const view = render(<FragmentFocus {...props} startCorrecting={mode === 'correct'} />);
  const label = mode === 'correct' ? 'Correct the wording' : 'Continue this line';
  const field = await screen.findByLabelText(label);
  fireEvent.change(field, { target: { value: 'unfinished words' } });
  vi.mocked(api.lineFor).mockClear();
  view.rerender(<FragmentFocus {...props} blocked startCorrecting={mode === 'correct'} />);
  expect(screen.queryByLabelText(label)).toBeNull();
  expect(view.container.textContent).toBe('');
  expect(api.lineFor).not.toHaveBeenCalled();
  // Escape in the capture field must not erase the suspended correction.
  fireEvent.keyDown(window, { key: 'Escape' });
  view.rerender(<FragmentFocus {...props} startCorrecting={mode === 'correct'} />);
  await waitFor(() => expect(screen.getByLabelText(label)).toHaveValue('unfinished words'));
});

it('keeps the correction-history action readable and opens the earlier wording', async () => {
  const line = await api.lineFor('f1');
  vi.mocked(api.lineFor).mockResolvedValueOnce(line.map((moment) => ({ ...moment, fragment: { ...moment.fragment, correctionCount: 1 } })));
  vi.mocked(api.fragmentHistory).mockResolvedValueOnce([
    { body: 'first authored version', supersededAt: '2026-11-02T10:00:00Z', revisionIndex: 0 },
    { body: 'private wording', supersededAt: '2026-11-03T10:00:00Z', revisionIndex: 1 },
  ]);
  render(<FragmentFocus {...props} />);
  const action = await screen.findByRole('button', { name: /wording corrected · show/ });
  expect(action.style.color).toBe('var(--ink-functional)');
  fireEvent.click(action);
  expect(await screen.findByText('earlier wording · first authored version')).toBeInTheDocument();
});

it("keeps manual line breaks and blank lines in an open thought", async () => {
  const body = "One\nTwo\n\nThree";
  const line = await api.lineFor('f1');
  vi.mocked(api.lineFor).mockResolvedValueOnce(line.map(m => ({...m,fragment:{...m.fragment,body}})));
  render(<FragmentFocus {...props}/>);
  const text = await screen.findByText("One Two Three");
  expect(text.textContent).toBe(body);
  expect(text).toHaveStyle({ whiteSpace: "pre-wrap" });
});
