import { MondayError } from '../http/errors.js';
import { debug, log, newRunId, warn } from '../lib/log.js';

function operationName(query) {
  const match = /^\s*(query|mutation)?[^{]*\{\s*(\w+)/.exec(query || '');
  return match ? `${match[1] || 'query'} ${match[2]}` : 'query';
}

function summarize(data) {
  if (!data || typeof data !== 'object') return data;
  const summary = {};
  for (const [key, value] of Object.entries(data)) {
    summary[key] = Array.isArray(value) ? `${value.length} record(s)` : value == null ? null : 'ok';
  }
  return summary;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Transient failures (network, 429, 5xx, complexity) are retried. This is safe for every operation
// the app uses: reads, and status writes that set a fixed label on a fixed item.
// The limits keep a whole action under one minute, after which monday would run it again.
export function createMondayClient(config, {
  fetchImpl = fetch, attempts = 3, baseDelayMs = 500, timeoutMs = 8_000, retryBudgetMs = 12_000,
} = {}) {
  const endpoint = 'https://api.monday.com/v2';

  return {
    async query(token, query, variables, limits = {}) {
      const maxAttempts = limits.attempts ?? attempts;
      const started = Date.now();
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await this.queryOnce(token, query, variables, limits.timeoutMs ?? timeoutMs);
        } catch (error) {
          const delay = baseDelayMs * 2 ** (attempt - 1);
          if (!error.transient || attempt >= maxAttempts || Date.now() - started + delay > retryBudgetMs) throw error;
          await sleep(delay);
        }
      }
    },

    async queryOnce(token, query, variables, requestTimeoutMs = timeoutMs) {
      const callId = newRunId('api');
      const operation = operationName(query);
      const started = Date.now();
      debug(callId, `monday API -> ${operation}`, variables || {});

      let response;
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            Authorization: token,
            'Content-Type': 'application/json',
            'API-Version': config.apiVersion,
          },
          body: JSON.stringify({ query, variables }),
          signal: AbortSignal.timeout(requestTimeoutMs),
        });
      } catch (error) {
        warn(callId, `monday API x ${operation} network error after ${Date.now() - started} ms: ${error.message}`);
        throw new MondayError(error.message || 'Network error calling monday.com', { transient: true });
      }

      let body;
      try {
        body = await response.json();
      } catch {
        warn(callId, `monday API x ${operation} non-JSON response (${response.status}) after ${Date.now() - started} ms`);
        throw new MondayError(`monday.com returned a non-JSON response (${response.status})`, {
          transient: response.status >= 500,
          status: response.status,
        });
      }

      if (!response.ok || body.errors?.length) {
        const message = body.errors?.map((error) => error.message).join('; ')
          || `monday.com request failed (${response.status})`;
        const transient = response.status >= 500 || response.status === 429
          || /complexity|rate limit|timeout/i.test(message);
        warn(callId, `monday API x ${operation} failed (${response.status}) after ${Date.now() - started} ms: ${message}`);
        throw new MondayError(message, { transient, status: response.status });
      }

      log(callId, `monday API <- ${operation} ${response.status} in ${Date.now() - started} ms`, summarize(body.data));
      if (config.logPayloads) debug(callId, `monday API response ${operation}`, body.data);
      return body.data;
    },
  };
}