// info: one line per event with ids and outcomes (safe for production).
// debug: adds request bodies and board content (item names, statuses). Development only.
// Sensitive keys (tokens, secrets, authorization) are always redacted.
const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
const REDACT_KEYS = /token|secret|authorization|password|apikey|code_verifier/i;
let current = LEVELS[(process.env.LOG_LEVEL || '').toLowerCase()]
  ?? (process.env.NODE_ENV === 'production' ? LEVELS.info : LEVELS.debug);
let counter = 0;

export function setLogLevel(level) {
  if (LEVELS[level] != null) current = LEVELS[level];
}

export function newRunId(prefix) {
  counter = (counter + 1) % 100000;
  return `${prefix}-${Date.now().toString(36)}-${counter}`;
}

function redact(value, depth = 0) {
  if (depth > 12 || value == null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((entry) => redact(entry, depth + 1));
  const copy = {};
  for (const [key, entry] of Object.entries(value)) {
    copy[key] = REDACT_KEYS.test(key) && key !== 'tokenSource' && typeof entry !== 'boolean' ? '[redacted]' : redact(entry, depth + 1);
  }
  return copy;
}

function stringify(value) {
  try {
    return JSON.stringify(redact(value));
  } catch {
    return '[unserializable]';
  }
}

function write(level, runId, message, data) {
  if (LEVELS[level] > current) return;
  const line = `${new Date().toISOString()} ${level.toUpperCase()} [${runId}] ${message}`;
  const out = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  if (data === undefined) out(line);
  else out(`${line} ${stringify(data)}`);
}

export function log(runId, message, data) {
  write('info', runId, message, data);
}

export function debug(runId, message, data) {
  write('debug', runId, message, data);
}

export function warn(runId, message, data) {
  write('warn', runId, message, data);
}

export function logError(runId, message, error) {
  const title = error?.title ? `${error.title}: ` : '';
  write('error', runId, `${message} -> ${title}${error?.message || error}`);
  // Expected errors (automation errors, 4xx HTTP errors) need no stack; unexpected ones do.
  const expected = Boolean(error?.title) || (Number(error?.status) >= 400 && Number(error?.status) < 500);
  if (!expected && error?.stack) console.error(error.stack);
}
