// Loaded by `npm test` before the test files. Many tests trigger errors on purpose, so the app's log lines are hidden.
// Failed tests are still reported in full. Set TEST_LOGS=1 to see the log lines.
if (!process.env.TEST_LOGS) {
  for (const method of ['log', 'info', 'warn', 'error']) console[method] = () => {};
}
