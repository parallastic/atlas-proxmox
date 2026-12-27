// Keep shell order within each node, machine type and ID.
export function consoleBranches(tiles) {
  const groups = new Map();
  for (const t of tiles) {
    const key = JSON.stringify([t.node, t.type, t.machineId]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  return groups;
}
