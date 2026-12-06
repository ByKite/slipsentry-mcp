#!/usr/bin/env node
// Local stdio Model Context Protocol (MCP) server for Claude Desktop, Cursor, and autonomous Solana agents.

import readline from 'node:readline';
import { handleJsonRpcMessage } from '../lib/mcp.mjs';

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`,
    );
    return;
  }

  try {
    const response = await handleJsonRpcMessage(parsed);
    if (response !== null) {
      process.stdout.write(`${JSON.stringify(response)}\n`);
    }
  } catch (err) {
    process.stderr.write(`[slipsentry-mcp] error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.stdout.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: parsed?.id ?? null,
        error: { code: -32603, message: 'Internal server error' },
      })}\n`,
    );
  }
});

process.stderr.write('[slipsentry-mcp] stdio MCP server ready (JSON-RPC 2.0)\n');
