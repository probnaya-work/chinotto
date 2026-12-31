/** Group registrations for display only. Matching labels never establish identity. */
export function deviceGroups<T extends { name: string; isThisDevice: boolean }>(
  devices: readonly T[], now: number, lastSeen: (d: T) => number | null,
) {
  const day = 86400000;
  const recent: T[] = [];
  const earlier: T[] = [];
  const labels = new Set<string>();
  const ordered = [...devices].sort((a, b) => Number(b.isThisDevice) - Number(a.isThisDevice)
    || (lastSeen(b) ?? 0) - (lastSeen(a) ?? 0));
  for (const device of ordered) {
    const stamp = lastSeen(device);
    const age = stamp === null ? Infinity : now - stamp;
    const label = device.name.trim().toLowerCase();
    // Two recently active phones can have the same model. Keep both visible.
    const repeated = labels.has(label);
    if (!device.isThisDevice && (age >= 30 * day || (repeated && age >= day))) {
      earlier.push(device);
    } else {
      recent.push(device);
      labels.add(label);
      if (label.startsWith('iphone ')) labels.add('iphone');
    }
  }
  return { recent, earlier };
}

