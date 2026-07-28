'use strict';

class FlintError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'FlintError';
    this.code = code;
    this.details = details;
  }
}

module.exports = { FlintError };
