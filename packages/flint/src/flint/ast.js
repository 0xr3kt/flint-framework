'use strict';

const { FlintError } = require('./errors');

const AST_VERSION = 1;
const BLOCK_TYPES = Object.freeze([
  'fact',
  'command',
  'warning',
  'code',
]);
const PROTECTED_BLOCK_TYPES = new Set([
  'code',
  'command',
  'warning',
]);

const DEFAULT_POLICY = Object.freeze({
  maxBlocks: 128,
  maxTotalCharacters: 200_000,
  maxFactCharacters: 1_200,
  maxProtectedCharacters: 100_000,
  maxRenderedCharacters: 250_000,
  allowedBlockTypes: BLOCK_TYPES,
});

const CONTENT_KEYS = new Set(['id', 'type', 'content', 'metadata']);
const METADATA_KEYS = new Set(['language', 'label', 'presentation']);
const FIRST_FACT_PATTERNS = [
  /^(?:hello|hi|hey)(?:\s|[!,.])/i,
  /^(?:sure|certainly|absolutely)(?:\s|[!,.])/i,
  /^(?:here is|here's|below is)(?:\s|\b)/i,
];
const LAST_FACT_PATTERNS = [
  /^(?:i hope this helps|let me know if|feel free to)\b/i,
];

function isPlainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function validationError(path, code, message) {
  return { path, code, message };
}

function positiveInteger(value, fallback, name) {
  const next = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(next) || next < 1) {
    throw new FlintError('INVALID_FLINT_POLICY', `${name} must be a positive integer`);
  }
  return next;
}

function normalizePolicy(input = {}) {
  if (!isPlainObject(input)) {
    throw new FlintError('INVALID_FLINT_POLICY', 'Flint policy must be an object');
  }

  const allowedBlockTypes = input.allowedBlockTypes === undefined
    ? [...DEFAULT_POLICY.allowedBlockTypes]
    : input.allowedBlockTypes;
  if (!Array.isArray(allowedBlockTypes) || allowedBlockTypes.length === 0) {
    throw new FlintError(
      'INVALID_FLINT_POLICY',
      'allowedBlockTypes must be a non-empty array',
    );
  }
  const uniqueTypes = [...new Set(allowedBlockTypes)];
  const invalidType = uniqueTypes.find((type) => !BLOCK_TYPES.includes(type));
  if (invalidType) {
    throw new FlintError(
      'INVALID_FLINT_POLICY',
      `Unknown Flint block type: ${invalidType}`,
    );
  }

  return Object.freeze({
    maxBlocks: positiveInteger(input.maxBlocks, DEFAULT_POLICY.maxBlocks, 'maxBlocks'),
    maxTotalCharacters: positiveInteger(
      input.maxTotalCharacters,
      DEFAULT_POLICY.maxTotalCharacters,
      'maxTotalCharacters',
    ),
    maxFactCharacters: positiveInteger(
      input.maxFactCharacters,
      DEFAULT_POLICY.maxFactCharacters,
      'maxFactCharacters',
    ),
    maxProtectedCharacters: positiveInteger(
      input.maxProtectedCharacters,
      DEFAULT_POLICY.maxProtectedCharacters,
      'maxProtectedCharacters',
    ),
    maxRenderedCharacters: positiveInteger(
      input.maxRenderedCharacters,
      DEFAULT_POLICY.maxRenderedCharacters,
      'maxRenderedCharacters',
    ),
    allowedBlockTypes: Object.freeze(uniqueTypes),
  });
}

function parseFlintDocument(input) {
  if (isPlainObject(input)) return input;
  if (typeof input !== 'string') {
    throw new FlintError(
      'INVALID_FLINT_AST_JSON',
      'Execution model must return a Flint AST object or JSON string',
    );
  }

  try {
    const parsed = JSON.parse(input);
    if (!isPlainObject(parsed)) throw new Error('root must be an object');
    return parsed;
  } catch {
    throw new FlintError(
      'INVALID_FLINT_AST_JSON',
      'Execution model returned invalid Flint AST JSON',
    );
  }
}

function validateMetadata(metadata, path, errors) {
  if (metadata === undefined) return;
  if (!isPlainObject(metadata)) {
    errors.push(validationError(path, 'INVALID_METADATA', 'metadata must be an object'));
    return;
  }

  for (const key of Object.keys(metadata)) {
    if (!METADATA_KEYS.has(key)) {
      errors.push(validationError(`${path}.${key}`, 'UNKNOWN_FIELD', 'unknown metadata field'));
    }
  }
  for (const key of ['language', 'label']) {
    if (metadata[key] !== undefined) {
      if (typeof metadata[key] !== 'string' || metadata[key].length > 80 || /[\r\n\0]/.test(metadata[key])) {
        errors.push(validationError(
          `${path}.${key}`,
          'INVALID_METADATA',
          `${key} must be a single-line string no longer than 80 characters`,
        ));
      }
    }
  }
  if (
    metadata.presentation !== undefined
    && !['paragraph', 'bullet', 'numbered'].includes(metadata.presentation)
  ) {
    errors.push(validationError(
      `${path}.presentation`,
      'INVALID_METADATA',
      'presentation must be paragraph, bullet, or numbered',
    ));
  }
}

function validateContentBlock(block, path, policy, errors) {
  for (const key of Object.keys(block)) {
    if (!CONTENT_KEYS.has(key)) {
      errors.push(validationError(`${path}.${key}`, 'UNKNOWN_FIELD', 'unknown block field'));
    }
  }
  if (typeof block.content !== 'string' || block.content.length === 0) {
    errors.push(validationError(`${path}.content`, 'INVALID_CONTENT', 'content must be non-empty'));
    return 0;
  }
  if (block.content.includes('\0')) {
    errors.push(validationError(`${path}.content`, 'INVALID_CONTENT', 'content cannot contain NUL'));
  }

  const limit = block.type === 'fact'
    ? policy.maxFactCharacters
    : policy.maxProtectedCharacters;
  if (block.content.length > limit) {
    errors.push(validationError(
      `${path}.content`,
      'CONTENT_TOO_LARGE',
      `content exceeds ${limit} characters`,
    ));
  }
  if (block.type === 'fact' && /[\r\n]/.test(block.content)) {
    errors.push(validationError(
      `${path}.content`,
      'NON_ATOMIC_FACT',
      'fact content must be one atomic line',
    ));
  }
  validateMetadata(block.metadata, `${path}.metadata`, errors);
  return block.content.length;
}

function validateFlintDocument(document, policyInput = {}) {
  const policy = normalizePolicy(policyInput);
  const errors = [];
  if (!isPlainObject(document)) {
    return {
      valid: false,
      policy,
      errors: [validationError('$', 'INVALID_ROOT', 'document must be an object')],
    };
  }

  for (const key of Object.keys(document)) {
    if (!['version', 'blocks'].includes(key)) {
      errors.push(validationError(`$.${key}`, 'UNKNOWN_FIELD', 'unknown document field'));
    }
  }
  if (document.version !== AST_VERSION) {
    errors.push(validationError('$.version', 'INVALID_VERSION', `version must equal ${AST_VERSION}`));
  }
  if (!Array.isArray(document.blocks) || document.blocks.length === 0) {
    errors.push(validationError('$.blocks', 'INVALID_BLOCKS', 'blocks must be a non-empty array'));
    return { valid: false, policy, errors };
  }
  if (document.blocks.length > policy.maxBlocks) {
    errors.push(validationError(
      '$.blocks',
      'TOO_MANY_BLOCKS',
      `document exceeds ${policy.maxBlocks} blocks`,
    ));
  }

  const ids = new Set();
  let totalCharacters = 0;
  document.blocks.forEach((block, index) => {
    const path = `$.blocks[${index}]`;
    if (!isPlainObject(block)) {
      errors.push(validationError(path, 'INVALID_BLOCK', 'block must be an object'));
      return;
    }
    if (typeof block.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(block.id)) {
      errors.push(validationError(
        `${path}.id`,
        'INVALID_ID',
        'id must be 1-64 safe identifier characters',
      ));
    } else if (ids.has(block.id)) {
      errors.push(validationError(`${path}.id`, 'DUPLICATE_ID', `duplicate id: ${block.id}`));
    } else {
      ids.add(block.id);
    }
    if (!BLOCK_TYPES.includes(block.type)) {
      errors.push(validationError(`${path}.type`, 'INVALID_TYPE', 'unknown block type'));
      return;
    }
    if (!policy.allowedBlockTypes.includes(block.type)) {
      errors.push(validationError(`${path}.type`, 'BLOCKED_TYPE', `${block.type} is disabled by policy`));
    }

    totalCharacters += validateContentBlock(block, path, policy, errors);
  });

  if (totalCharacters > policy.maxTotalCharacters) {
    errors.push(validationError(
      '$.blocks',
      'DOCUMENT_TOO_LARGE',
      `document exceeds ${policy.maxTotalCharacters} source characters`,
    ));
  }

  const facts = document.blocks.filter((block) => block && block.type === 'fact');
  if (facts.length > 0) {
    if (FIRST_FACT_PATTERNS.some((pattern) => pattern.test(facts[0].content))) {
      errors.push(validationError(
        `$.blocks[${document.blocks.indexOf(facts[0])}].content`,
        'CONVERSATIONAL_OPENER',
        'first fact contains conversational filler',
      ));
    }
    const lastFact = facts[facts.length - 1];
    if (LAST_FACT_PATTERNS.some((pattern) => pattern.test(lastFact.content))) {
      errors.push(validationError(
        `$.blocks[${document.blocks.indexOf(lastFact)}].content`,
        'CONVERSATIONAL_CLOSER',
        'last fact contains conversational filler',
      ));
    }
  }

  return { valid: errors.length === 0, policy, errors };
}

function assertValidFlintDocument(document, policyInput = {}) {
  const result = validateFlintDocument(document, policyInput);
  if (!result.valid) {
    throw new FlintError(
      'INVALID_FLINT_AST',
      `Flint AST validation failed with ${result.errors.length} error(s)`,
      { errors: result.errors },
    );
  }
  return result.policy;
}

module.exports = {
  AST_VERSION,
  BLOCK_TYPES,
  DEFAULT_POLICY,
  PROTECTED_BLOCK_TYPES,
  assertValidFlintDocument,
  isPlainObject,
  normalizePolicy,
  parseFlintDocument,
  validateFlintDocument,
};
