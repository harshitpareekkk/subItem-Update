/**
 * Status columns have two different numbers:
 * - id: stable label id. The API write field is named "index", but it expects this id.
 * - index: display order. It changes when someone reorders labels. Do not write this.
 */

export function parseSettings(raw) {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }
  return raw;
}

export function statusLabelsFromSettings(rawSettings) {
  const settings = parseSettings(rawSettings);
  const labels = settings.labels;
  if (Array.isArray(labels)) {
    return labels
      .filter((label) => label && label.label && !label.is_deactivated)
      .map((label) => ({
        id: label.id == null ? null : Number(label.id),
        label: String(label.label),
      }));
  }
  if (labels && typeof labels === 'object') {
    const deactivated = new Set(Object.keys(settings.labels_deactivated || {}));
    return Object.entries(labels)
      .filter(([id, label]) => label && !deactivated.has(String(id)))
      .map(([id, label]) => ({
        id: Number(id),
        label: String(label),
      }));
  }
  return [];
}

function unwrapField(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const keys = Object.keys(raw);
  const wrapperKeys = ['value', 'title', 'fieldTypeKey', 'invalid'];
  if ('value' in raw && keys.every((key) => wrapperKeys.includes(key))) {
    return unwrapField(raw.value);
  }
  return raw;
}

export function parseStatusChoice(raw) {
  if (raw == null || raw === '') return null;
  let value = unwrapField(raw);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('{')) {
      try {
        value = JSON.parse(trimmed);
      } catch {
        return { id: null, label: trimmed };
      }
    } else if (/^\d+$/.test(trimmed)) {
      return { id: Number(trimmed), label: null };
    } else {
      return { id: null, label: trimmed };
    }
  }
  if (typeof value === 'number') return { id: value, label: null };
  if (!value || typeof value !== 'object') return null;

  const nested = value.label && typeof value.label === 'object' ? value.label : null;
  const labelText = nested
    ? nested.text ?? nested.label ?? null
    : value.label ?? value.text ?? value.title ?? null;
  const id = nested?.index ?? value.id ?? value.index ?? null;
  return {
    id: id == null || id === '' ? null : Number(id),
    label: labelText == null || labelText === '' ? null : String(labelText),
  };
}

export function statusWriteValue(status) {
  if (status?.id != null && !Number.isNaN(Number(status.id))) {
    return { index: Number(status.id) };
  }
  if (status?.label) return { label: status.label };
  return null;
}

export function isBlankStatus(status) {
  return !status || (status.id == null && !status.label);
}
