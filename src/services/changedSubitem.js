// monday's subitem trigger says which item changed, not which subitem. The subitem board's activity log
// does, so each run claims one logged status change. Simultaneous changes then get one run each.
//
// Claims are kept in memory: with several server instances, two runs can still claim the same change.
const LOOKBACK_MS = 45_000;
const CLAIM_TTL_MS = 10 * 60_000;
const RETRY_DELAY_MS = 1500;
const REQUEST_TIMEOUT_MS = 5000;

const ACTIVITY_QUERY = `
  query ($boardIds: [ID!]!, $itemIds: [ID!], $from: ISO8601DateTime) {
    boards(ids: $boardIds) {
      activity_logs(item_ids: $itemIds, from: $from, limit: 100) { id event data created_at }
    }
  }
`;

const claimed = new Map(); // activity log id -> expiry
const ownEntries = new Map(); // activity log id -> expiry, for changes this app made
const ownWrites = []; // { subitemId, index, label, expires }

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function prune(now) {
  for (const map of [claimed, ownEntries]) {
    for (const [id, expires] of map) if (expires <= now) map.delete(id);
  }
  for (let i = ownWrites.length - 1; i >= 0; i -= 1) if (ownWrites[i].expires <= now) ownWrites.splice(i, 1);
}

// Call before writing a status, so a run that reads the log meanwhile knows the change is ours.
// Returns a function that forgets the write if it failed.
export function rememberOwnWrite(subitemId, status) {
  prune(Date.now());
  const entry = {
    subitemId: String(subitemId),
    index: status?.id != null ? Number(status.id) : null,
    label: status?.label ? String(status.label).trim().toLowerCase() : null,
    expires: Date.now() + LOOKBACK_MS,
  };
  ownWrites.push(entry);
  return () => {
    const at = ownWrites.indexOf(entry);
    if (at >= 0) ownWrites.splice(at, 1);
  };
}

function takeOwnWrite(change) {
  const at = ownWrites.findIndex((write) => write.subitemId === change.subitemId
    && ((write.index != null && write.index === change.index)
      || (write.label != null && write.label === change.label)));
  if (at < 0) return false;
  ownWrites.splice(at, 1);
  return true;
}

function parseEntry(entry, subitemIds) {
  if (entry?.event !== 'update_column_value') return null;
  let data;
  try {
    data = typeof entry.data === 'string' ? JSON.parse(entry.data) : entry.data;
  } catch {
    return null;
  }
  if (!data || !['color', 'status'].includes(data.column_type)) return null;
  const subitemId = String(data.pulse_id ?? '');
  if (!subitemIds.has(subitemId)) return null;
  const label = data.value?.label;
  return {
    id: String(entry.id),
    subitemId,
    index: label?.index != null ? Number(label.index) : null,
    label: label?.text ? String(label.text).trim().toLowerCase() : null,
    at: Number(entry.created_at) / 1e4, // monday sends units of 100 ns
  };
}

async function readStatusChanges(monday, token, boardId, subitemIds, since) {
  const data = await monday.query(token, ACTIVITY_QUERY, {
    boardIds: [String(boardId)],
    itemIds: [...subitemIds],
    from: new Date(since).toISOString(),
  }, { attempts: 1, timeoutMs: REQUEST_TIMEOUT_MS });
  const logs = data?.boards?.[0]?.activity_logs || [];
  return logs.map((entry) => parseEntry(entry, subitemIds)).filter(Boolean);
}

// Synchronous on purpose: no await between choosing and claiming, so two runs can never claim the same change.
function claimOne(changes) {
  const now = Date.now();
  prune(now);
  const recent = changes
    .filter((change) => change.at >= now - LOOKBACK_MS)
    .sort((a, b) => a.at - b.at);

  for (const change of recent) {
    if (!claimed.has(change.id) && !ownEntries.has(change.id) && takeOwnWrite(change)) {
      ownEntries.set(change.id, now + CLAIM_TTL_MS);
    }
  }
  const open = recent.filter((change) => !claimed.has(change.id));
  const byPerson = open.filter((change) => !ownEntries.has(change.id));
  // Newest first: a change that started no run (a different label) is older than the one that did.
  const pick = (byPerson.length ? byPerson : open).at(-1);
  if (!pick) return null;
  claimed.set(pick.id, now + CLAIM_TTL_MS);
  return { subitemId: pick.subitemId, release: () => claimed.delete(pick.id) };
}

// Returns { subitemId, release }, or null when the activity log cannot tell.
export async function claimChangedSubitem(monday, token, parent, { trace = () => {}, retryDelayMs = RETRY_DELAY_MS } = {}) {
  const subitems = parent?.subitems || [];
  const boardId = subitems.find((subitem) => subitem.boardId)?.boardId;
  if (!boardId) return null;
  const subitemIds = new Set(subitems.map((subitem) => String(subitem.id)));

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const changes = await readStatusChanges(monday, token, boardId, subitemIds, Date.now() - LOOKBACK_MS);
      const claim = claimOne(changes);
      if (claim) {
        trace('changed subitem found in the activity log', { subitemId: claim.subitemId, attempt });
        return claim;
      }
    } catch (error) {
      trace('activity log not available; using the most recently updated subitem', { error: error.message });
      return null;
    }
    if (attempt === 1) await sleep(retryDelayMs);
  }
  trace('no status change in the activity log; using the most recently updated subitem');
  return null;
}

// For tests.
export function resetChangeClaims() {
  claimed.clear();
  ownEntries.clear();
  ownWrites.length = 0;
}
