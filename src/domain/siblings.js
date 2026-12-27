export function nextSubitem(subitems, currentId) {
  const index = subitems.findIndex((item) => String(item.id) === String(currentId));
  if (index === -1) return { error: 'missing' };
  if (index >= subitems.length - 1) return { error: 'last' };
  return { item: subitems[index + 1] };
}

export function firstSubitem(subitems) {
  if (!subitems?.length) return { error: 'none' };
  return { item: subitems[0] };
}

export function columnText(item, columnId) {
  const column = (item?.columns || []).find((entry) => String(entry.id) === String(columnId));
  return column?.text ?? '';
}
