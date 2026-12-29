// Each registry reports only its own ordering. WorkspaceController installs
// complete arrays, both from follow frames and from the mutation receipts.
const fields = ['archived', 'pinned'];

export function createTargetSidebar({ registry, watches, list, hidden }) {
  // After the first publication the visible list is a filtered union.
  // Preserve the initial local order until a Host frame or receipt replaces it.
  const initial = list?.getSnapshot?.();
  const local = {
    archived: initial?.archivedSessionIds ?? [],
    pinned: initial?.pinnedSessionIds ?? [],
  };
  function combined(field) {
    const result = local[field].filter(id => !registry.resolveSessionTarget(id));
    for (const watch of watches.values()) result.push(...watch[field]);
    return [...new Set(result)].filter(id => !hidden(id));
  }

  function publish() {
    list?.replaceArchived?.(combined('archived'));
    list?.replacePinned?.(combined('pinned'));
  }

  // A follow frame may overtake a reply. Keep the newer array in that case.
  function capture(watch) {
    const source = watch ?? local;
    const before = { archived: source.archived, pinned: source.pinned };
    return result => {
      if (!result?.ok || !result.value) return result;
      let value = result.value;
      for (const field of fields) {
        const key = field + 'SessionIds';
        const ids = value[key];
        if (!Array.isArray(ids)) continue;
        if (source[field] === before[field]) source[field] = ids;
        value = { ...value, [key]: combined(field) };
      }
      return value === result.value ? result : { ...result, value };
    };
  }

  function merge(frame) {
    if (frame.type === 'archived' || frame.type === 'pinned') {
      const key = frame.type + 'SessionIds';
      local[frame.type] = frame[key];
      return { ...frame, [key]: combined(frame.type) };
    }
    if (frame.type !== 'baseline' && frame.type !== 'replace') return frame;
    const { value } = frame;
    const items = [...value.items];
    for (const watch of watches.values()) items.push(...watch.workspaces.values());
    local.archived = value.archivedSessionIds ?? [];
    local.pinned = value.pinnedSessionIds ?? [];
    return {
      ...frame,
      value: { ...value, items, archivedSessionIds: combined('archived'), pinnedSessionIds: combined('pinned') },
    };
  }

  function remove(watch, id) {
    let changed = false;
    for (const field of fields) {
      if (!watch[field].includes(id)) continue;
      watch[field] = watch[field].filter(current => current !== id);
      changed = true;
    }
    if (changed) publish();
  }
  return { publish, capture, merge, remove };
}
