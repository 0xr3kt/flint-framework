'use strict';

const crypto = require('crypto');
const { FlintError } = require('./errors');
const {
  PROTECTED_BLOCK_TYPES,
  assertValidFlintDocument,
} = require('./ast');

function hashContent(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function markdownFence(content) {
  const runs = content.match(/`+/g) || [];
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0);
  return '`'.repeat(Math.max(3, longest + 1));
}

function fenced(content, language) {
  const fence = markdownFence(content);
  const prefix = `${fence}${language || ''}\n`;
  return {
    text: `${prefix}${content}\n${fence}`,
    protectedStart: prefix.length,
    protectedEnd: prefix.length + content.length,
  };
}

function prefixed(content, prefix) {
  return {
    text: `${prefix}${content}`,
    protectedStart: prefix.length,
    protectedEnd: prefix.length + content.length,
  };
}

function renderBlock(block, numberedIndex) {
  switch (block.type) {
    case 'fact': {
      const presentation = block.metadata?.presentation || 'paragraph';
      if (presentation === 'bullet') return { text: `- ${block.content}` };
      if (presentation === 'numbered') return { text: `${numberedIndex}. ${block.content}` };
      return { text: block.content };
    }
    case 'code':
      return fenced(block.content, block.metadata?.language || '');
    case 'command':
      return fenced(block.content, block.metadata?.language || 'sh');
    case 'warning':
      return prefixed(block.content, '**Warning:** ');
    default:
      throw new FlintError('INVALID_FLINT_AST', `Unsupported block type: ${block.type}`);
  }
}

function renderFlintDocument(document, policyInput = {}) {
  const policy = assertValidFlintDocument(document, policyInput);
  let output = '';
  let numberedIndex = 0;
  const protectedSpans = [];

  document.blocks.forEach((block) => {
    const isNumbered = block.type === 'fact' && block.metadata?.presentation === 'numbered';
    numberedIndex = isNumbered ? numberedIndex + 1 : 0;
    const rendered = renderBlock(block, numberedIndex);
    if (output.length > 0) output += '\n\n';
    const blockOffset = output.length;
    output += rendered.text;

    if (PROTECTED_BLOCK_TYPES.has(block.type)) {
      const start = blockOffset + rendered.protectedStart;
      const end = blockOffset + rendered.protectedEnd;
      protectedSpans.push({
        id: block.id,
        type: block.type,
        start,
        end,
        hash: hashContent(block.content),
      });
    }
  });

  if (output.length > policy.maxRenderedCharacters) {
    throw new FlintError(
      'FLINT_OUTPUT_TOO_LARGE',
      `Rendered output exceeds ${policy.maxRenderedCharacters} characters`,
    );
  }

  return { output, protectedSpans };
}

function verifyProtectedContent(document, rendered) {
  if (!rendered || typeof rendered.output !== 'string' || !Array.isArray(rendered.protectedSpans)) {
    throw new FlintError('INVALID_RENDER_RESULT', 'Renderer returned an invalid result');
  }
  const expected = document.blocks.filter((block) => PROTECTED_BLOCK_TYPES.has(block.type));
  if (expected.length !== rendered.protectedSpans.length) {
    throw new FlintError(
      'PROTECTED_CONTENT_MISMATCH',
      'Protected block count changed during rendering',
    );
  }

  const integrity = expected.map((block, index) => {
    const span = rendered.protectedSpans[index];
    const content = rendered.output.slice(span.start, span.end);
    const expectedHash = hashContent(block.content);
    const actualHash = hashContent(content);
    if (
      span.id !== block.id
      || span.type !== block.type
      || span.hash !== expectedHash
      || actualHash !== expectedHash
      || content !== block.content
    ) {
      throw new FlintError(
        'PROTECTED_CONTENT_MISMATCH',
        `Protected block failed integrity verification: ${block.id}`,
        { blockId: block.id, type: block.type },
      );
    }
    return Object.freeze({ id: block.id, type: block.type, hash: expectedHash });
  });

  return Object.freeze({ algorithm: 'sha256', blocks: Object.freeze(integrity) });
}

module.exports = {
  hashContent,
  renderFlintDocument,
  verifyProtectedContent,
};
