import assert from 'node:assert/strict';
import test from 'node:test';

import gateway from '../../src/flint/gateway.js';
import modelGateway from '../../src/flint/model-gateway.js';

const {
  assertValidFlintDocument,
} = gateway;
const {
  normalizeWireDocument,
  WIRE_RESPONSE_SCHEMA,
} = modelGateway;

const FACT = {
  id: 'pool-definition',
  type: 'fact',
  content: 'Connection pools reuse open database connections.',
  metadata: {
    language: 'en',
    label: 'Definition',
    presentation: 'paragraph',
  },
};

const CODE = {
  id: 'pool-example',
  type: 'code',
  content: 'const pool = createPool();\nawait pool.query("SELECT 1");',
  metadata: {
    language: 'js',
    label: 'Example',
    presentation: '',
  },
};

function variant(type) {
  return WIRE_RESPONSE_SCHEMA.properties.blocks.items.anyOf.find(
    (entry) => entry.properties.type.const === type
      || entry.properties.type.enum?.includes(type),
  );
}

test('wire schema rejects multiline facts before canonical validation', () => {
  const factPattern = new RegExp(variant('fact').properties.content.pattern);

  assert.equal(factPattern.test(FACT.content), true);
  assert.equal(factPattern.test(`${FACT.content}\nSecond fact.`), false);
});

test('wire schema preserves multiline protected content', () => {
  const codePattern = new RegExp(variant('code').properties.content.pattern);

  assert.equal(codePattern.test(CODE.content), true);
});

test('wire documents normalize into a valid canonical Flint AST', () => {
  const document = normalizeWireDocument({
    version: 1,
    blocks: [FACT, CODE],
  });

  assert.equal(document.blocks[1].metadata.presentation, undefined);
  assert.doesNotThrow(() => assertValidFlintDocument(document));
});
