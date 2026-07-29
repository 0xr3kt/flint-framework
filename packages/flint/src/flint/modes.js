'use strict';

const { FlintError } = require('./errors');

const FLINT_MODES = Object.freeze({
  LITE: 'lite',
  ULTRA: 'ultra',
  TECHNICAL_STRICT: 'technical_strict',
});
const DEFAULT_FLINT_MODE = FLINT_MODES.LITE;

function normalizeFlintMode(mode = DEFAULT_FLINT_MODE) {
  if (!Object.values(FLINT_MODES).includes(mode)) {
    throw new FlintError('INVALID_FLINT_MODE', `Unsupported Flint mode: ${mode}`);
  }
  return mode;
}

function assertTechnicalStrictMode(mode) {
  const normalized = normalizeFlintMode(mode);
  if (normalized !== FLINT_MODES.TECHNICAL_STRICT) {
    throw new FlintError(
      'FLINT_GATEWAY_MODE_REQUIRED',
      'Model gateway requires explicit technical_strict mode',
    );
  }
  return normalized;
}

module.exports = {
  DEFAULT_FLINT_MODE,
  FLINT_MODES,
  assertTechnicalStrictMode,
  normalizeFlintMode,
};
