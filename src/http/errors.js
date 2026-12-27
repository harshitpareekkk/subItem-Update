export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

export class AutomationError extends Error {
  constructor({ httpStatus = 400, severityCode = 4000, title, description }) {
    super(description || title);
    this.name = 'AutomationError';
    this.httpStatus = httpStatus;
    this.severityCode = severityCode;
    this.title = title || 'Automation failed';
    this.description = description || this.title;
  }
}

export class MondayError extends Error {
  constructor(message, { transient = false, status = 0 } = {}) {
    super(message);
    this.name = 'MondayError';
    this.transient = transient;
    this.status = status;
  }
}

export function automationBody(error) {
  const body = {
    severityCode: error.severityCode,
    notificationErrorTitle: error.title,
    notificationErrorDescription: error.description,
    runtimeErrorDescription: error.description,
  };
  if (error.severityCode === 6000) body.disableErrorDescription = error.description;
  return body;
}

export function errorHandler(error, req, res, next) {
  if (res.headersSent) {
    next(error);
    return;
  }
  if (error instanceof AutomationError) {
    res.status(error.httpStatus).json(automationBody(error));
    return;
  }
  if (error instanceof HttpError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  if (error instanceof MondayError) {
    const status = error.transient ? 502 : 400;
    console.error('monday API error', error.message);
    res.status(status).json({ error: error.message });
    return;
  }
  if (error?.expose === true && error.status >= 400 && error.status < 500) {
    res.status(error.status).json({ error: error.status === 413 ? 'Request body is too large' : 'Invalid request' });
    return;
  }
  console.error(error);
  res.status(500).json({ error: 'Internal server error' });
}
