import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { LockedRecord } from '../features/record/LockedRecord';
const harness = vi.hoisted(() => ({ invoke: vi.fn(), event: null as null | ((event: { payload: unknown }) => void) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: harness.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async (_: string, fn: typeof harness.event) => { harness.event = fn; return () => {}; }) }));
import { authenticateRecord, invokeRecord, recordCanRead, refreshProtection, useRecordPrivacy } from './recordPrivacy';
let epoch = 0;
beforeEach(async () => {
  Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {}, configurable: true });
  epoch++;
  harness.invoke.mockReset().mockImplementation(async (command) => {
    if (command === 'privacy_state') return { enabled: true, locked: true, epoch, busy: false };
    return undefined;
  });
  await refreshProtection();
});
it('starts protected without prompting and stays hidden on cancellation', async () => {
  const { result } = renderHook(() => useRecordPrivacy());
  await waitFor(() => expect(result.current.ready).toBe(true));
  expect(recordCanRead()).toBe(false);
  expect(harness.invoke.mock.calls.some(([c]) => c === 'privacy_authenticate')).toBe(false);
  harness.invoke.mockRejectedValueOnce('auth_cancelled');
  await act(async () => { expect(await authenticateRecord()).toBe(false); });
  expect(recordCanRead()).toBe(false);
  expect(result.current.error).toBe('Authentication was cancelled. You can try again.');
  expect(result.current.busy).toBe(false);
});
it('opens system authentication from the locked view and enables retry after cancellation', async () => {
  let cancel!: (error: string) => void;
  harness.invoke.mockImplementation(async (command) => {
    if (command === 'privacy_authenticate') {
      return new Promise((_, reject) => { cancel = reject; });
    }
    if (command === 'privacy_state') return { enabled: true, locked: true, epoch, busy: false };
    return undefined;
  });

  function LockedView() {
    const protection = useRecordPrivacy();
    return <LockedRecord protection={protection} words="" onWords={vi.fn()} capture={vi.fn()} voice={{}} />;
  }

  render(<LockedView />);
  expect(screen.getByText(/touch id or apple watch/i)).toBeVisible();
  const unlock = screen.getByRole('button', { name: /unlock record/i });
  fireEvent.click(unlock);
  expect(harness.invoke).toHaveBeenCalledWith('privacy_authenticate', { action: 'unlock' });
  expect(unlock).toHaveAccessibleName(/unlock record/i);
  expect(unlock).toBeDisabled();
  expect(screen.getByRole('status')).toHaveTextContent('Follow the authentication prompt from macOS.');

  await act(async () => cancel('auth_cancelled'));
  expect(unlock).toBeEnabled();
});
it('rejects late authentication success after a newer native lock event', async () => {
  renderHook(() => useRecordPrivacy());
  let complete!: (value: unknown) => void;
  harness.invoke.mockImplementation(async (command) => {
    if (command === 'privacy_authenticate') return new Promise((resolve) => { complete = resolve; });
    return { enabled: true, locked: true, epoch, busy: false };
  });
  let authentication!: Promise<boolean>;
  act(() => { authentication = authenticateRecord(); });
  act(() => { epoch++; harness.event?.({ payload: { enabled: true, locked: true, epoch, busy: true } }); });
  await act(async () => { complete({ enabled: true, locked: false, epoch: epoch - 1, busy: false }); expect(await authentication).toBe(false); });
  expect(recordCanRead()).toBe(false);
});
it('suppresses old private results but still returns a newly saved capture', async () => {
  renderHook(() => useRecordPrivacy());
  await act(async () => { harness.invoke.mockResolvedValueOnce({ enabled: true, locked: false, epoch, busy: false }); await refreshProtection(); });
  let complete!: (value: unknown) => void;
  harness.invoke.mockImplementation((command) => command === 'recent_fragments' ? new Promise((resolve) => { complete = resolve; }) : Promise.resolve());
  const reading = invokeRecord('recent_fragments');
  act(() => { epoch++; harness.event?.({ payload: { enabled: true, locked: true, epoch, busy: false } }); });
  complete(['private']);
  await expect(reading).rejects.toThrow('record_locked');
  harness.invoke.mockResolvedValueOnce({ id: 'new' });
  await expect(invokeRecord('capture_fragment')).resolves.toEqual({ id: 'new' });
});
