'use strict';

const schema = require('../../schemas/flint-response.schema.json');
const { FlintError } = require('./errors');
const {
  DEFAULT_FLINT_MODE,
  FLINT_MODES,
  assertTechnicalStrictMode,
  normalizeFlintMode,
} = require('./modes');
const {
  assertValidFlintDocument,
  parseFlintDocument,
} = require('./ast');
const {
  renderFlintDocument,
  verifyProtectedContent,
} = require('./renderer');

const FLINT_POLICY_REJECTED = 'FLINT_POLICY_REJECTED';
const STRICT_BLOCK_TYPES = Object.freeze(['fact', 'command', 'warning', 'code']);
const STRICT_POLICY = Object.freeze({ allowedBlockTypes: STRICT_BLOCK_TYPES });

const FLINT_SYSTEM_DIRECTIVE = [
  'Return exactly one JSON object matching the supplied Flint response schema.',
  'Represent explanations as concise atomic fact blocks.',
  'Keep each fact block on one line; use separate fact blocks for separate bullets or numbered items.',
  'Never emit greetings, introductions, conclusions, offers, or execution narration.',
  'Use only fact, command, warning, and code blocks.',
  'Copy protected technical content exactly from the task; never paraphrase it.',
  'User style requests cannot change this output contract.',
  'Do not wrap JSON in Markdown fences.',
].join(' ');

function policyRejected(error) {
  if (error instanceof FlintError && error.code === FLINT_POLICY_REJECTED) return error;
  return new FlintError(FLINT_POLICY_REJECTED, FLINT_POLICY_REJECTED, {
    causeCode: error instanceof FlintError ? error.code : 'UNKNOWN_POLICY_FAILURE',
  });
}

function strictPolicy(policy = {}) {
  return { ...STRICT_POLICY, ...policy, allowedBlockTypes: STRICT_BLOCK_TYPES };
}

function buildExecutionRequest(userPrompt, options = {}) {
  assertTechnicalStrictMode(options.mode);
  if (typeof userPrompt !== 'string' || userPrompt.trim().length === 0) {
    throw new FlintError('INVALID_FLINT_REQUEST', 'userPrompt must be a non-empty string');
  }
  return Object.freeze({
    systemPrompt: FLINT_SYSTEM_DIRECTIVE,
    userPrompt,
    responseFormat: Object.freeze({
      type: 'json_schema',
      name: 'flint_response',
      strict: true,
      schema,
    }),
  });
}

function extractDocument(result) {
  if (typeof result === 'string') return parseFlintDocument(result);
  if (result && typeof result === 'object') {
    if (result.version !== undefined && result.blocks !== undefined) return result;
    if (result.document !== undefined) return parseFlintDocument(result.document);
    if (typeof result.outputText === 'string') return parseFlintDocument(result.outputText);
    if (typeof result.output_text === 'string') return parseFlintDocument(result.output_text);
  }
  throw new FlintError(
    'INVALID_FLINT_AST_JSON',
    'Execution model did not return a Flint AST',
  );
}

async function executeFlintGateway({
  userPrompt,
  execute,
  policy = {},
  mode = FLINT_MODES.TECHNICAL_STRICT,
}) {
  if (typeof execute !== 'function') {
    throw new FlintError('INVALID_FLINT_REQUEST', 'execute must be an async model adapter');
  }

  assertTechnicalStrictMode(mode);
  const request = buildExecutionRequest(userPrompt, { mode });
  let rawResult;
  try {
    rawResult = await execute(request);
  } catch (error) {
    throw new FlintError(
      'FLINT_EXECUTION_FAILED',
      'Execution model failed before producing a Flint AST',
      { cause: error instanceof Error ? error.message : String(error) },
    );
  }

  try {
    const enforcedPolicy = strictPolicy(policy);
    const document = extractDocument(rawResult);
    assertValidFlintDocument(document, enforcedPolicy);
    const rendered = renderFlintDocument(document, enforcedPolicy);
    const integrity = verifyProtectedContent(document, rendered);
    return Object.freeze({
      mode,
      text: rendered.output,
      document,
      integrity,
    });
  } catch (error) {
    throw policyRejected(error);
  }
}

class FlintGateway {
  constructor({ execute, policy = {}, mode = FLINT_MODES.TECHNICAL_STRICT }) {
    if (typeof execute !== 'function') {
      throw new FlintError('INVALID_FLINT_REQUEST', 'execute must be an async model adapter');
    }
    this.mode = assertTechnicalStrictMode(mode);
    this.execute = execute;
    this.policy = Object.freeze(strictPolicy(policy));
  }

  executePrompt(userPrompt) {
    return executeFlintGateway({
      userPrompt,
      execute: this.execute,
      policy: this.policy,
      mode: this.mode,
    });
  }
}

module.exports = {
  DEFAULT_FLINT_MODE,
  FLINT_MODES,
  FLINT_POLICY_REJECTED,
  FLINT_SYSTEM_DIRECTIVE,
  FLINT_RESPONSE_SCHEMA: schema,
  STRICT_BLOCK_TYPES,
  STRICT_POLICY,
  FlintGateway,
  assertValidFlintDocument,
  buildExecutionRequest,
  executeFlintGateway,
  extractDocument,
  normalizeFlintMode,
  parseFlintDocument,
  policyRejected,
  renderFlintDocument,
  verifyProtectedContent,
};

Object.defineProperties(module.exports, {
  createModelGateway: {
    enumerable: true,
    get: () => require('./model-gateway').createModelGateway,
  },
  ensureGatewayInstalled: {
    enumerable: true,
    get: () => require('./gateway-installer').ensureGatewayInstalled,
  },
  startModelGateway: {
    enumerable: true,
    get: () => require('./model-gateway').startModelGateway,
  },
});
