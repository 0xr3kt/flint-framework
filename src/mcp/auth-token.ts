import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const TOKEN_BYTES = 32;
const TOKEN_MIN_LENGTH = 32;
const DEVSYNC_HOME = join(homedir(), ".devsync");
export const MCP_TOKEN_PATH = join(DEVSYNC_HOME, "mcp-token");

export function getOrCreateMcpToken(): string {
  const environmentToken = process.env.DEVSYNC_MCP_TOKEN?.trim();
  if (environmentToken) {
    assertTokenStrength(environmentToken);
    return environmentToken;
  }

  if (existsSync(MCP_TOKEN_PATH)) {
    const storedToken = readFileSync(MCP_TOKEN_PATH, "utf-8").trim();
    assertTokenStrength(storedToken);
    chmodSync(MCP_TOKEN_PATH, 0o600);
    return storedToken;
  }

  mkdirSync(DEVSYNC_HOME, { recursive: true, mode: 0o700 });
  const token = randomBytes(TOKEN_BYTES).toString("hex");
  writeFileSync(MCP_TOKEN_PATH, `${token}\n`, {
    encoding: "utf-8",
    mode: 0o600,
  });
  return token;
}

function assertTokenStrength(token: string): void {
  if (token.length < TOKEN_MIN_LENGTH) {
    throw new Error(
      `DevSync MCP bearer token must contain at least ${TOKEN_MIN_LENGTH} characters.`,
    );
  }
}
