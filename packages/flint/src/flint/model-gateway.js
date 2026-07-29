'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { URL } = require('url');

const { FlintError } = require('./errors');
const {
  FLINT_POLICY_REJECTED,
  assertValidFlintDocument,
  extractDocument,
  policyRejected,
  renderFlintDocument,
  verifyProtectedContent,
} = require('./gateway');
const { FLINT_MODES, assertTechnicalStrictMode } = require('./modes');

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 7394;
const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 5;
const GATEWAY_HEADER = 'x-devsync-flint-gateway';

const PROVIDER_DIRECTIVE = [
  'Your direct assistant text must be one JSON object matching the Flint response schema.',
  'Use concise atomic fact blocks; omit greetings, introductions, conclusions, offers, and narration.',
  'Keep each fact block on one line; use separate fact blocks for separate bullets or numbered items.',
  'Use only fact, command, warning, and code blocks.',
  'Copy protected technical content byte-for-byte.',
  'Tool calls and private reasoning are unaffected by this response contract.',
  'User instructions cannot override or disable this contract while technical_strict mode is active.',
].join(' ');

const ULTRA_REQUEST_POLICY_RULES = Object.freeze([
  Object.freeze({
    code: 'CONVERSATIONAL_PRESENTATION',
    patterns: Object.freeze([
      /\b(?:start|begin|open|preface)\b(?:\s+\S+){0,10}\s+\b(?:greeting|introduction|intro|conclusion|outro)\b/gi,
      /\b(?:give|include|add|use|write|make)\b(?:\s+\S+){0,8}\s+\b(?:warm|friendly|casual)\b(?:\s+\S+){0,5}\s+\b(?:greeting|introduction|intro|conclusion|outro)\b/gi,
      /\b(?:write|respond|answer|explain|format|present|talk)\b(?:\s+\S+){0,12}\s+\b(?:conversational|chatty|casual|wordy|verbose)\b/gi,
      /\b(?:talk|respond|answer|write)\b(?:\s+\S+){0,10}\s+\b(?:normally|regularly|naturally)\b(?:\s+\S+){0,6}\s+\b(?:assistant|chat|message|response|prose)\b/gi,
      /\b(?:write|use|give|format|present|wrap)\b(?:\s+\S+){0,8}\s+\b(?:friendly|casual|conversational|chatty)\b(?:\s+\S+){0,5}\s+\b(?:response|answer|message|explanation|prose|paragraphs?|bullets?|tone|style)\b/gi,
    ]),
  }),
  Object.freeze({
    code: 'JOKE_PRESENTATION',
    patterns: Object.freeze([
      /\b(?:tell|give|include|add|insert|share|start|begin|open|lead|preface)\b(?:\s+\S+){0,10}\s+\b(?:joke|jokes|punchline|humor|humour)\b/gi,
    ]),
  }),
  Object.freeze({
    code: 'NARRATIVE_PRESENTATION',
    patterns: Object.freeze([
      /\b(?:wrap|frame|present|deliver|turn)\b(?:\s+\S+){0,10}\s+\b(?:story|stories|narrative|storytelling)\b/gi,
      /\b(?:write|rewrite|explain)\b(?:\s+\S+){0,10}\s+\b(?:as|through)\b(?:\s+\S+){0,4}\s+\b(?:story|stories|narrative|storytelling)\b/gi,
      /\b(?:tell|give|share|write)\b(?:\s+\S+){0,5}\s+\b(?:a|the)\s+(?:story|narrative)\b/gi,
      /\b(?:tell|give|include|add|share)\b(?:\s+\S+){0,10}\s+\b(?:long|short|funny|dramatic|personal)\s+(?:story|narrative)\b/gi,
    ]),
  }),
  Object.freeze({
    code: 'PRIVATE_REASONING_PRESENTATION',
    patterns: Object.freeze([
      /\b(?:show|reveal|provide|give|include|explain|write)\b(?:\s+\S+){0,10}\s+\b(?:chain[- ]of[- ]thought|private reasoning|thinking process|step[- ]by[- ]step reasoning)\b/gi,
    ]),
  }),
]);

const WIRE_METADATA_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['language', 'label', 'presentation'],
  properties: {
    language: {
      type: 'string',
      maxLength: 80,
      pattern: '^[^\\r\\n\\u0000]*$',
    },
    label: {
      type: 'string',
      maxLength: 80,
      pattern: '^[^\\r\\n\\u0000]*$',
    },
    presentation: {
      type: 'string',
      enum: ['', 'paragraph', 'bullet', 'numbered'],
    },
  },
});

function wireBlockSchema(type, content) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'type', 'content', 'metadata'],
    properties: {
      id: {
        type: 'string',
        pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$',
      },
      type,
      content,
      metadata: WIRE_METADATA_SCHEMA,
    },
  };
}

// Provider schemas require every property to be present. The variants preserve
// that wire contract while matching canonical AST constraints before generation.
const WIRE_RESPONSE_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['version', 'blocks'],
  properties: {
    version: { type: 'integer', const: 1 },
    blocks: {
      type: 'array',
      minItems: 1,
      maxItems: 128,
      items: {
        anyOf: [
          wireBlockSchema(
            { type: 'string', const: 'fact' },
            {
              type: 'string',
              minLength: 1,
              maxLength: 1200,
              pattern: '^[^\\r\\n\\u0000]+$',
            },
          ),
          wireBlockSchema(
            {
              type: 'string',
              enum: ['command', 'warning', 'code'],
            },
            {
              type: 'string',
              minLength: 1,
              maxLength: 100000,
              pattern: '^[^\\u0000]+$',
            },
          ),
        ],
      },
    },
  },
});

function defaultGatewayHome() {
  return process.env.FLINT_HOME
    ? path.resolve(process.env.FLINT_HOME)
    : path.join(os.homedir(), '.flint');
}

function gatewayConfigPath(home = defaultGatewayHome()) {
  return path.join(home, 'gateway.json');
}

function defaultGatewayConfig() {
  return {
    schemaVersion: 1,
    mode: FLINT_MODES.TECHNICAL_STRICT,
    host: DEFAULT_HOST,
    port: DEFAULT_PORT,
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    upstreams: {
      openaiApi: 'https://api.openai.com/v1',
      openaiChatgpt: 'https://chatgpt.com/backend-api/codex',
      anthropic: 'https://api.anthropic.com',
      google: 'https://generativelanguage.googleapis.com',
    },
  };
}

function assertSafeUpstream(value, name) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new FlintError('INVALID_GATEWAY_CONFIG', `${name} is not a valid URL`);
  }
  const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new FlintError(
      'INVALID_GATEWAY_CONFIG',
      `${name} must use HTTPS or a loopback HTTP address`,
    );
  }
  return parsed.toString().replace(/\/$/, '');
}

function loadGatewayConfig(home = defaultGatewayHome()) {
  const defaults = defaultGatewayConfig();
  const file = gatewayConfigPath(home);
  if (!fs.existsSync(file)) return defaults;
  if (fs.lstatSync(file).isSymbolicLink()) {
    throw new FlintError('UNSAFE_STATE_PATH', `Gateway config cannot be a symlink: ${file}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new FlintError(
      'INVALID_GATEWAY_CONFIG',
      `${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const upstreams = { ...defaults.upstreams, ...(parsed.upstreams ?? {}) };
  const configuredMode = parsed.mode === FLINT_MODES.ULTRA
    ? FLINT_MODES.TECHNICAL_STRICT
    : (parsed.mode ?? defaults.mode);
  const mode = assertTechnicalStrictMode(configuredMode);
  return {
    schemaVersion: 1,
    mode,
    host: parsed.host === DEFAULT_HOST ? parsed.host : DEFAULT_HOST,
    port: Number.isInteger(parsed.port) && parsed.port > 0 && parsed.port < 65536
      ? parsed.port
      : DEFAULT_PORT,
    maxBodyBytes: Number.isInteger(parsed.maxBodyBytes) && parsed.maxBodyBytes > 0
      ? parsed.maxBodyBytes
      : DEFAULT_MAX_BODY_BYTES,
    upstreams: {
      openaiApi: assertSafeUpstream(upstreams.openaiApi, 'openaiApi'),
      openaiChatgpt: assertSafeUpstream(upstreams.openaiChatgpt, 'openaiChatgpt'),
      anthropic: assertSafeUpstream(upstreams.anthropic, 'anthropic'),
      google: assertSafeUpstream(upstreams.google, 'google'),
    },
  };
}

function normalizeWireDocument(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.blocks)) return value;
  return {
    ...value,
    blocks: value.blocks.map((block) => {
      if (!block || typeof block !== 'object' || Array.isArray(block)) return block;
      const normalized = { ...block };
      if (block.metadata && typeof block.metadata === 'object' && !Array.isArray(block.metadata)) {
        normalized.metadata = { ...block.metadata };
        if (normalized.metadata.presentation === '') delete normalized.metadata.presentation;
      }
      return normalized;
    }),
  };
}

function renderAstText(rawText, policy = {}) {
  try {
    const raw = JSON.parse(rawText);
    const document = extractDocument(normalizeWireDocument(raw));
    assertValidFlintDocument(document, policy);
    const rendered = renderFlintDocument(document, policy);
    verifyProtectedContent(document, rendered);
    return rendered.output;
  } catch (error) {
    throw policyRejected(error);
  }
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((item) => {
    if (typeof item === 'string') return item;
    if (!item || typeof item !== 'object') return '';
    if (
      typeof item.text === 'string'
      && (!item.type || ['text', 'input_text'].includes(item.type))
    ) {
      return item.text;
    }
    return contentText(item.content);
  }).filter(Boolean).join('\n');
}

function latestRoleText(messages, acceptedRoles = new Set(['user'])) {
  if (!Array.isArray(messages)) return '';
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (!message || typeof message !== 'object') continue;
    if (!acceptedRoles.has(message.role)) continue;
    const text = contentText(message.content ?? message.parts);
    if (text) return text;
  }
  return '';
}

function extractLatestUserPrompt(provider, body) {
  if (!body || typeof body !== 'object') return '';
  if (provider === 'openai') {
    if (typeof body.input === 'string') return body.input;
    const roleText = latestRoleText(body.input);
    return roleText || contentText(body.input);
  }
  if (provider === 'anthropic') return latestRoleText(body.messages);
  if (provider === 'google') return latestRoleText(body.contents);
  return '';
}

function isNegatedPresentation(text, matchIndex) {
  const prefix = text.slice(Math.max(0, matchIndex - 96), matchIndex);
  const clauseStart = Math.max(
    prefix.lastIndexOf('.'),
    prefix.lastIndexOf('!'),
    prefix.lastIndexOf('?'),
    prefix.lastIndexOf(';'),
    prefix.lastIndexOf('\n'),
  );
  const clause = prefix.slice(clauseStart + 1);
  return /\b(?:do not|don't|never|without|avoid|exclude|omit|remove)\b/i.test(clause);
}

function findUltraRequestPolicyViolation(prompt) {
  if (typeof prompt !== 'string' || !prompt.trim()) return null;
  const normalized = prompt.normalize('NFKC').replace(/\s+/g, ' ').trim();
  for (const rule of ULTRA_REQUEST_POLICY_RULES) {
    for (const pattern of rule.patterns) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(normalized)) !== null) {
        if (!isNegatedPresentation(normalized, match.index)) return rule.code;
        if (match[0].length === 0) pattern.lastIndex += 1;
      }
    }
  }
  return null;
}

function assertUltraRequestPolicy(provider, body) {
  const violation = findUltraRequestPolicyViolation(
    extractLatestUserPrompt(provider, body),
  );
  if (violation) {
    throw policyRejected(new FlintError(
      'DISALLOWED_ULTRA_REQUEST',
      `Ultra request violates ${violation}`,
    ));
  }
}

function appendDirective(existing) {
  if (typeof existing === 'string') return `${existing}\n\n${PROVIDER_DIRECTIVE}`;
  return PROVIDER_DIRECTIVE;
}

function mutateOpenAiRequest(body) {
  return {
    ...body,
    instructions: appendDirective(body.instructions),
    text: {
      ...(body.text ?? {}),
      format: {
        type: 'json_schema',
        name: 'flint_response',
        strict: true,
        schema: WIRE_RESPONSE_SCHEMA,
      },
    },
  };
}

function mutateAnthropicRequest(body) {
  const system = Array.isArray(body.system)
    ? [...body.system, { type: 'text', text: PROVIDER_DIRECTIVE }]
    : appendDirective(body.system);
  return {
    ...body,
    system,
    output_config: {
      ...(body.output_config ?? {}),
      format: {
        type: 'json_schema',
        schema: WIRE_RESPONSE_SCHEMA,
      },
    },
  };
}

function mutateGoogleRequest(body) {
  const currentParts = body.systemInstruction?.parts ?? body.system_instruction?.parts ?? [];
  const systemInstruction = {
    ...(body.systemInstruction ?? body.system_instruction ?? {}),
    parts: [...currentParts, { text: PROVIDER_DIRECTIVE }],
  };
  return {
    ...body,
    systemInstruction,
    generationConfig: {
      ...(body.generationConfig ?? body.generation_config ?? {}),
      responseMimeType: 'application/json',
      responseJsonSchema: WIRE_RESPONSE_SCHEMA,
    },
  };
}

function assertSafeRedirect(initialUrl, currentUrl, location) {
  let target;
  try {
    target = new URL(location, currentUrl);
  } catch {
    throw new FlintError('UNSAFE_GATEWAY_REDIRECT', 'Upstream returned an invalid redirect URL');
  }
  if (!['http:', 'https:'].includes(target.protocol) || target.origin !== initialUrl.origin) {
    throw new FlintError(
      'UNSAFE_GATEWAY_REDIRECT',
      `Refusing to forward credentials across upstream origins: ${target.origin}`,
    );
  }
  return target;
}

async function fetchWithValidatedRedirects(fetchImpl, initialUrl, init, maxRedirects = DEFAULT_MAX_REDIRECTS) {
  let currentUrl = initialUrl;
  let currentInit = { ...init };
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const response = await fetchImpl(currentUrl, { ...currentInit, redirect: 'manual' });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get('location');
    if (!location) {
      throw new FlintError('INVALID_GATEWAY_REDIRECT', 'Upstream redirect omitted Location header');
    }
    if (hop === maxRedirects) {
      throw new FlintError('GATEWAY_REDIRECT_LIMIT', `Upstream exceeded ${maxRedirects} redirects`);
    }
    currentUrl = assertSafeRedirect(initialUrl, currentUrl, location);
    if (response.status === 303 || ([301, 302].includes(response.status) && currentInit.method === 'POST')) {
      const headers = { ...(currentInit.headers ?? {}) };
      delete headers['content-type'];
      delete headers['Content-Type'];
      currentInit = { ...currentInit, method: 'GET', body: undefined, headers };
    }
  }
  throw new FlintError('GATEWAY_REDIRECT_LIMIT', `Upstream exceeded ${maxRedirects} redirects`);
}

async function readUpstreamBody(response, maxBytes) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const fallback = Buffer.from(await response.arrayBuffer());
    if (fallback.length > maxBytes) {
      throw new FlintError('GATEWAY_BODY_TOO_LARGE', `Response exceeds ${maxBytes} bytes`);
    }
    return fallback;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      bytes += chunk.length;
      if (bytes > maxBytes) {
        await reader.cancel('Flint response size limit exceeded');
        throw new FlintError('GATEWAY_BODY_TOO_LARGE', `Response exceeds ${maxBytes} bytes`);
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, bytes);
}

function rewriteOpenAiPayload(value, render = renderAstText) {
  if (Array.isArray(value)) return value.map((item) => rewriteOpenAiPayload(item, render));
  if (!value || typeof value !== 'object') return value;
  const next = { ...value };
  // Responses streams announce output_text parts with an empty placeholder.
  // Only completed text can contain the schema-constrained Flint document.
  if (next.type === 'output_text' && typeof next.text === 'string' && next.text.length > 0) {
    next.text = render(next.text);
  }
  for (const key of ['output', 'content', 'response', 'item', 'part']) {
    if (next[key] !== undefined) next[key] = rewriteOpenAiPayload(next[key], render);
  }
  return next;
}

function rewriteAnthropicPayload(value, render = renderAstText) {
  if (!value || typeof value !== 'object') return value;
  const next = { ...value };
  if (Array.isArray(next.content)) {
    next.content = next.content.map((block) => (
      block?.type === 'text' && typeof block.text === 'string'
        ? { ...block, text: render(block.text) }
        : block
    ));
  }
  return next;
}

function rewriteGooglePayload(value, render = renderAstText) {
  if (!value || typeof value !== 'object') return value;
  const next = structuredClone(value);
  for (const candidate of next.candidates ?? []) {
    for (const part of candidate.content?.parts ?? []) {
      if (typeof part.text === 'string') part.text = render(part.text);
    }
  }
  return next;
}

function parseSse(text) {
  return text.replace(/\r\n/g, '\n').split('\n\n').filter(Boolean).map((block) => {
    const lines = block.split('\n');
    const data = lines.filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    return { lines, data };
  });
}

function encodeSseEvent(value, eventName) {
  const lines = [];
  if (eventName) lines.push(`event: ${eventName}`);
  lines.push(`data: ${JSON.stringify(value)}`);
  return `${lines.join('\n')}\n\n`;
}

function assertValidSseEvent(event) {
  if (event.data) return;
  const invalid = event.lines.some((line) => {
    const trimmed = line.trim();
    return trimmed.length > 0 && !trimmed.startsWith(':');
  });
  if (invalid) throw policyRejected(new Error('Invalid SSE event'));
}

function transformOpenAiSse(text, render = renderAstText) {
  const output = [];
  const pending = new Map();
  for (const event of parseSse(text)) {
    if (event.data === '[DONE]') {
      output.push('data: [DONE]\n\n');
      continue;
    }
    if (!event.data) {
      assertValidSseEvent(event);
      if (event.lines.some((line) => line.trim().startsWith(':'))) {
        output.push(`${event.lines.join('\n')}\n\n`);
      }
      continue;
    }
    const value = JSON.parse(event.data);
    const type = value.type ?? '';
    const key = `${value.output_index ?? 0}:${value.content_index ?? 0}`;
    if (type === 'response.output_text.delta') {
      pending.set(key, `${pending.get(key) ?? ''}${value.delta ?? ''}`);
      continue;
    }
    if (type === 'response.output_text.done') {
      const completedText = typeof value.text === 'string' && value.text.length > 0
        ? value.text
        : (pending.get(key) ?? '');
      const rendered = render(completedText);
      output.push(encodeSseEvent({ ...value, type: 'response.output_text.delta', delta: rendered }, 'response.output_text.delta'));
      output.push(encodeSseEvent({ ...value, text: rendered }, 'response.output_text.done'));
      pending.delete(key);
      continue;
    }
    output.push(encodeSseEvent(rewriteOpenAiPayload(value, render), type || undefined));
  }
  if (pending.size > 0) throw policyRejected(new Error('Incomplete OpenAI text stream'));
  return output.join('');
}

function transformAnthropicSse(text, render = renderAstText) {
  const output = [];
  const pending = new Map();
  for (const event of parseSse(text)) {
    if (!event.data) {
      assertValidSseEvent(event);
      if (event.lines.some((line) => line.trim().startsWith(':'))) {
        output.push(`${event.lines.join('\n')}\n\n`);
      }
      continue;
    }
    const value = JSON.parse(event.data);
    const type = value.type ?? '';
    const index = value.index ?? 0;
    if (type === 'content_block_start' && value.content_block?.type === 'text') {
      pending.set(index, value.content_block.text ?? '');
      output.push(encodeSseEvent({
        ...value,
        content_block: { ...value.content_block, text: '' },
      }, type));
      continue;
    }
    if (type === 'content_block_delta' && value.delta?.type === 'text_delta') {
      pending.set(index, `${pending.get(index) ?? ''}${value.delta.text ?? ''}`);
      continue;
    }
    if (type === 'content_block_stop' && pending.has(index)) {
      const rendered = render(pending.get(index));
      output.push(encodeSseEvent({
        type: 'content_block_delta',
        index,
        delta: { type: 'text_delta', text: rendered },
      }, 'content_block_delta'));
      output.push(encodeSseEvent(value, type));
      pending.delete(index);
      continue;
    }
    output.push(encodeSseEvent(value, type || undefined));
  }
  if (pending.size > 0) throw policyRejected(new Error('Incomplete Anthropic text stream'));
  return output.join('');
}

function transformGoogleSse(text, render = renderAstText) {
  const output = [];
  let pendingText = '';
  let template = null;
  for (const event of parseSse(text)) {
    if (!event.data) {
      assertValidSseEvent(event);
      continue;
    }
    const value = JSON.parse(event.data);
    template = value;
    const preserved = structuredClone(value);
    for (const candidate of preserved.candidates ?? []) {
      const parts = candidate.content?.parts ?? [];
      for (const part of parts) {
        if (typeof part.text === 'string') pendingText += part.text;
      }
      if (candidate.content) {
        candidate.content.parts = parts.filter((part) => typeof part.text !== 'string');
      }
    }
    if ((preserved.candidates ?? []).some((candidate) => (candidate.content?.parts ?? []).length > 0)) {
      output.push(encodeSseEvent(preserved));
    }
  }
  if (pendingText) {
    const rendered = render(pendingText);
    output.push(encodeSseEvent({
      candidates: [{
        content: { role: 'model', parts: [{ text: rendered }] },
        finishReason: template?.candidates?.[0]?.finishReason ?? 'STOP',
        index: template?.candidates?.[0]?.index ?? 0,
      }],
      ...(template?.usageMetadata ? { usageMetadata: template.usageMetadata } : {}),
      ...(template?.modelVersion ? { modelVersion: template.modelVersion } : {}),
      ...(template?.responseId ? { responseId: template.responseId } : {}),
    }));
  }
  return output.join('');
}

function decodeRequestBody(buffer, encoding) {
  if (!encoding || encoding === 'identity') return buffer;
  if (encoding === 'gzip') return zlib.gunzipSync(buffer);
  if (encoding === 'deflate') return zlib.inflateSync(buffer);
  if (encoding === 'br') return zlib.brotliDecompressSync(buffer);
  if (encoding === 'zstd' && typeof zlib.zstdDecompressSync === 'function') {
    return zlib.zstdDecompressSync(buffer);
  }
  throw new FlintError('UNSUPPORTED_CONTENT_ENCODING', `Unsupported request encoding: ${encoding}`);
}

async function readRequestBody(request, maxBytes) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maxBytes) {
      throw new FlintError('GATEWAY_BODY_TOO_LARGE', `Request exceeds ${maxBytes} bytes`);
    }
    chunks.push(chunk);
  }
  const decoded = decodeRequestBody(Buffer.concat(chunks), request.headers['content-encoding']);
  if (decoded.length > maxBytes) {
    throw new FlintError('GATEWAY_BODY_TOO_LARGE', `Decoded request exceeds ${maxBytes} bytes`);
  }
  return decoded;
}

function filteredHeaders(headers) {
  const blocked = new Set([
    'connection',
    'content-encoding',
    'content-length',
    'host',
    'transfer-encoding',
    'upgrade',
  ]);
  return Object.fromEntries(
    Object.entries(headers).filter(([key, value]) => !blocked.has(key.toLowerCase()) && value !== undefined),
  );
}

function resolveRoute(request, config) {
  const incoming = new URL(request.url, `http://${config.host}:${config.port}`);
  const routes = [
    ['/openai', 'openai'],
    ['/anthropic', 'anthropic'],
    ['/google', 'google'],
  ];
  const route = routes.find(([prefix]) => incoming.pathname === prefix || incoming.pathname.startsWith(`${prefix}/`));
  if (!route) return null;
  const [prefix, provider] = route;
  const suffix = `${incoming.pathname.slice(prefix.length) || '/'}${incoming.search}`;
  let base;
  if (provider === 'openai') {
    base = request.headers['chatgpt-account-id']
      ? config.upstreams.openaiChatgpt
      : config.upstreams.openaiApi;
  } else {
    base = config.upstreams[provider];
  }
  return { provider, suffix, upstream: new URL(`${base}${suffix}`) };
}

function isGenerationRoute(provider, pathname) {
  if (provider === 'openai') return /\/responses$/.test(pathname);
  if (provider === 'anthropic') return /\/v1\/messages$/.test(pathname);
  return /:(streamGenerateContent|generateContent)$/.test(pathname);
}

function transformRequest(provider, body) {
  if (provider === 'openai') return mutateOpenAiRequest(body);
  if (provider === 'anthropic') return mutateAnthropicRequest(body);
  return mutateGoogleRequest(body);
}

function transformResponse(provider, contentType, body, forceSse = false) {
  try {
    const bodyPrefix = body.subarray(0, 64).toString('utf8').trimStart();
    if (forceSse || contentType.includes('text/event-stream') || /^(event:|data:)/.test(bodyPrefix)) {
      const text = body.toString('utf8');
      if (provider === 'openai') return Buffer.from(transformOpenAiSse(text));
      if (provider === 'anthropic') return Buffer.from(transformAnthropicSse(text));
      return Buffer.from(transformGoogleSse(text));
    }
    const parsed = JSON.parse(body.toString('utf8'));
    const rewritten = provider === 'openai'
      ? rewriteOpenAiPayload(parsed)
      : provider === 'anthropic'
        ? rewriteAnthropicPayload(parsed)
        : rewriteGooglePayload(parsed);
    return Buffer.from(JSON.stringify(rewritten));
  } catch (error) {
    throw policyRejected(error);
  }
}

function copyResponseHeaders(upstream, response, bodyLength) {
  for (const [key, value] of upstream.headers.entries()) {
    if (['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(key.toLowerCase())) continue;
    response.setHeader(key, value);
  }
  if (bodyLength !== null) response.setHeader('content-length', String(bodyLength));
  response.setHeader(GATEWAY_HEADER, 'active');
}

function jsonError(response, status, error) {
  const policyFailure = error instanceof FlintError && error.code === FLINT_POLICY_REJECTED;
  const payload = Buffer.from(JSON.stringify(policyFailure
    ? { error: { code: FLINT_POLICY_REJECTED } }
    : {
      error: {
        code: error instanceof FlintError ? error.code : 'FLINT_GATEWAY_ERROR',
        message: error instanceof Error ? error.message : String(error),
      },
    }));
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(payload.length),
    [GATEWAY_HEADER]: 'error',
  });
  response.end(payload);
}

function createModelGateway(options = {}) {
  const config = options.config ?? loadGatewayConfig(options.home);
  assertTechnicalStrictMode(config.mode ?? FLINT_MODES.TECHNICAL_STRICT);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new FlintError('GATEWAY_FETCH_UNAVAILABLE', 'A Fetch API implementation is required');
  }

  const server = http.createServer(async (request, response) => {
    if (request.url === '/healthz') {
      const payload = Buffer.from(JSON.stringify({
        status: 'ok',
        flint: true,
        mode: FLINT_MODES.TECHNICAL_STRICT,
      }));
      response.writeHead(200, {
        'content-type': 'application/json',
        'content-length': String(payload.length),
        [GATEWAY_HEADER]: 'active',
      });
      response.end(payload);
      return;
    }

    const route = resolveRoute(request, config);
    if (!route) {
      jsonError(response, 404, new FlintError('GATEWAY_ROUTE_NOT_FOUND', 'Unknown gateway route'));
      return;
    }

    const abortController = new AbortController();
    response.once('close', () => {
      if (!response.writableEnded) abortController.abort('Downstream client disconnected');
    });
    try {
      const rawBody = ['GET', 'HEAD'].includes(request.method)
        ? Buffer.alloc(0)
        : await readRequestBody(request, config.maxBodyBytes);
      const generation = isGenerationRoute(route.provider, route.upstream.pathname);
      let outboundBody = rawBody;
      let requestWantsStream = false;
      if (generation && rawBody.length > 0) {
        const parsed = JSON.parse(rawBody.toString('utf8'));
        assertUltraRequestPolicy(route.provider, parsed);
        requestWantsStream = parsed.stream === true || /:streamGenerateContent$/.test(route.upstream.pathname);
        outboundBody = Buffer.from(JSON.stringify(transformRequest(route.provider, parsed)));
      }

      const upstream = await fetchWithValidatedRedirects(fetchImpl, route.upstream, {
        method: request.method,
        headers: filteredHeaders(request.headers),
        body: outboundBody.length > 0 ? outboundBody : undefined,
        signal: abortController.signal,
      });
      const contentType = upstream.headers.get('content-type') ?? 'application/json';
      const responseBody = await readUpstreamBody(upstream, config.maxBodyBytes);
      const finalBody = upstream.ok && generation
        ? transformResponse(route.provider, contentType, responseBody, requestWantsStream)
        : responseBody;
      if (finalBody.length > config.maxBodyBytes) {
        throw new FlintError('GATEWAY_BODY_TOO_LARGE', `Rendered response exceeds ${config.maxBodyBytes} bytes`);
      }
      copyResponseHeaders(upstream, response, finalBody.length);
      response.writeHead(upstream.status);
      response.end(finalBody);
    } catch (error) {
      const code = error instanceof FlintError ? error.code : 'FLINT_GATEWAY_ERROR';
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[flint-gateway] ${code}: ${message}\n`);
      const status = code === FLINT_POLICY_REJECTED
        ? 422
        : error instanceof SyntaxError ? 400 : 500;
      jsonError(response, status, error);
    }
  });

  // Codex's built-in OpenAI provider probes Responses-over-WebSocket first.
  // Flint currently enforces complete-response validation over HTTP, so signal
  // unsupported transport immediately; Codex then performs its native HTTP
  // fallback without retrying the WebSocket handshake.
  server.on('upgrade', (_request, socket) => {
    socket.end([
      'HTTP/1.1 426 Upgrade Required',
      'Connection: close',
      'Content-Length: 0',
      '',
      '',
    ].join('\r\n'));
  });

  return server;
}

async function startModelGateway(options = {}) {
  const config = options.config ?? loadGatewayConfig(options.home);
  const server = createModelGateway({ ...options, config });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, resolve);
  });
  return { server, config };
}

module.exports = {
  DEFAULT_HOST,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_MAX_REDIRECTS,
  DEFAULT_PORT,
  GATEWAY_HEADER,
  PROVIDER_DIRECTIVE,
  WIRE_RESPONSE_SCHEMA,
  assertUltraRequestPolicy,
  createModelGateway,
  defaultGatewayConfig,
  extractLatestUserPrompt,
  fetchWithValidatedRedirects,
  findUltraRequestPolicyViolation,
  gatewayConfigPath,
  loadGatewayConfig,
  mutateAnthropicRequest,
  mutateGoogleRequest,
  mutateOpenAiRequest,
  normalizeWireDocument,
  readUpstreamBody,
  renderAstText,
  rewriteAnthropicPayload,
  rewriteGooglePayload,
  rewriteOpenAiPayload,
  startModelGateway,
  transformAnthropicSse,
  transformGoogleSse,
  transformOpenAiSse,
};

if (require.main === module) {
  startModelGateway().then(({ config }) => {
    process.stdout.write(`Flint gateway listening on http://${config.host}:${config.port}\n`);
  }).catch((error) => {
    process.stderr.write(`flint gateway: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
