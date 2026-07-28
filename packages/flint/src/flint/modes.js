'use strict';

const { FlintError } = require('./errors');

const FLINT_MODES = Object.freeze({
  LITE: 'lite',
  ULTRA: 'ultra',
});
const DEFAULT_FLINT_MODE = FLINT_MODES.LITE;

function normalizeFlintMode(mode = DEFAULT_FLINT_MODE) {
  if (!Object.values(FLINT_MODES).includes(mode)) {
    throw new FlintError('INVALID_FLINT_MODE', `Unsupported Flint mode: ${mode}`);
  }
  return mode;
}

function assertUltraMode(mode) {
  const normalized = normalizeFlintMode(mode);
  if (normalized !== FLINT_MODES.ULTRA) {
    throw new FlintError(
      'FLINT_GATEWAY_MODE_REQUIRED',
      'Model gateway requires explicit ultra mode',
    );
  }
  return normalized;
}

module.exports = {
  DEFAULT_FLINT_MODE,
  FLINT_MODES,
  assertUltraMode,
  normalizeFlintMode,
};
