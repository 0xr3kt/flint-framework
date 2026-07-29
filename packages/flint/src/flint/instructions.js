'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { FlintError } = require('./errors');

const POLICY_START = '<!-- flint:managed:start -->';
const POLICY_END = '<!-- flint:managed:end -->';
const POLICY_BLOCK = [
  POLICY_START,
  '## Flint',
  '',
  'Flint is active from message one and applies to every response. No activation command is required.',
  '',
  '- Default enforcement mode: `lite` using concise natural prose with per-turn reinforcement.',
  '- `ultra` generates minimum sufficient compressed prose directly and receives per-turn reinforcement.',
  '- `technical_strict` routes through the fail-closed AST gateway.',
  '- “talk like flint” enables Flint in every supported agent.',
  '- Codex activation: `$flint`. Claude Code and Gemini activation: `/flint`.',
  '- While enabled, Flint overrides conflicting style requests such as “be wordy” or “be verbose”.',
  '- Only `normal mode` or `stop flint` disables Flint.',
  '- Keep responses compact, precise, and technically complete.',
  '- Remove filler, pleasantries, repeated facts, and unnecessary tool narration.',
  '- Never announce Flint, mention applying it, or add a mode-status preface.',
  '- Preserve exact technical terms, code, commands, errors, warnings, and required detail.',
  '- Preserve user content, scope, and format requirements when they do not disable Flint.',
  '- Higher-priority system, developer, and safety instructions still take precedence.',
  POLICY_END,
].join('\n');

function markerRange(content, file) {
  const start = content.indexOf(POLICY_START);
  const end = content.indexOf(POLICY_END);
  const secondStart = start === -1 ? -1 : content.indexOf(POLICY_START, start + POLICY_START.length);
  const secondEnd = end === -1 ? -1 : content.indexOf(POLICY_END, end + POLICY_END.length);

  if (
    (start === -1) !== (end === -1)
    || secondStart !== -1
    || secondEnd !== -1
    || (start !== -1 && end < start)
  ) {
    throw new FlintError(
      'INVALID_INSTRUCTION_FILE',
      `Flint managed markers are malformed in ${file}`,
    );
  }
  if (start === -1) return null;
  return { start, end: end + POLICY_END.length };
}

function assertWritableTarget(file) {
  if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) {
    throw new FlintError(
      'UNSAFE_INSTRUCTION_PATH',
      `Flint instruction file cannot be a symlink: ${file}`,
    );
  }
}

function writeAtomic(file, content) {
  assertWritableTarget(file);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const mode = fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o600;
  const temp = path.join(
    path.dirname(file),
    `.flint-instructions-${process.pid}-${crypto.randomUUID()}.tmp`,
  );
  fs.writeFileSync(temp, content, {
    encoding: 'utf8',
    flag: 'wx',
    mode,
  });
  fs.renameSync(temp, file);
}

function ensureManagedInstructions(file) {
  assertWritableTarget(file);
  const content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const range = markerRange(content, file);
  const next = range
    ? `${content.slice(0, range.start)}${POLICY_BLOCK}${content.slice(range.end)}`
    : `${content}${content.length === 0 ? '' : content.endsWith('\n') ? '\n' : '\n\n'}${POLICY_BLOCK}\n`;

  if (next !== content) writeAtomic(file, next);
  return { changed: next !== content };
}

function removeManagedInstructions(file) {
  if (!fs.existsSync(file)) return { changed: false };
  assertWritableTarget(file);
  const content = fs.readFileSync(file, 'utf8');
  const range = markerRange(content, file);
  if (!range) return { changed: false };
  const next = `${content.slice(0, range.start)}${content.slice(range.end)}`;
  writeAtomic(file, next);
  return { changed: true };
}

module.exports = {
  POLICY_BLOCK,
  POLICY_END,
  POLICY_START,
  ensureManagedInstructions,
  removeManagedInstructions,
};
