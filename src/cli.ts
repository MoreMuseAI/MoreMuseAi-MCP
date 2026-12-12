#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { uploadReference } from './upload.js';
import { runBridge, safeTransportError } from './bridge.js';
import { ConfigurationError, connection, remoteTransport } from './connection.js';

const usage = `More Muse AI MCP client

  moremuse-mcp [--dev-url URL]                  Run the optional stdio bridge
  moremuse-mcp check [--dev-url URL]            Check credentials and list available tools
  moremuse-mcp upload-reference <file> [--dev-url URL]
                                              Upload one image for the same API key
  moremuse-mcp config <client> [--api-key|--stdio]
                                              Print configuration without modifying files

Supported clients: codex, claude, cursor, vscode, gemini.
Codex, Claude and Cursor use browser authorization by default.
Use MOREMUSE_API_KEY for More Muse AI and MOREMUSE_DEV_API_KEY for explicit local testing.
`;

const clients = new Set(['codex', 'claude', 'cursor', 'vscode', 'gemini']);

// Print mergeable settings; use host OAuth by default and credential references for fallback.
async function printConfig(name: string, mode: string | undefined) {
  if (!clients.has(name)) throw new ConfigurationError('Choose codex, claude, cursor, vscode, or gemini.');
  if (name === 'gemini' && mode === '--api-key') {
    throw new ConfigurationError('Use config gemini --stdio for API key authentication.');
  }
  // Keep the tested Gemini stdio setup and VS Code secure credential input.
  if (mode !== '--stdio' && name !== 'gemini') {
    const extension = name === 'codex' ? 'toml' : 'json';
    const directory = mode === '--api-key' && name !== 'vscode' ? 'clients/api-key' : 'clients';
    process.stdout.write(await readFile(new URL(`../${directory}/${name}.${extension}`, import.meta.url), 'utf8'));
    return;
  }
  const args = [fileURLToPath(import.meta.url)];
  if (name === 'codex') {
    process.stdout.write(`[mcp_servers.moremuse]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify(args)}\nenv_vars = ["MOREMUSE_API_KEY"]\n`);
    return;
  }
  const keyReference = name === 'cursor' || name === 'vscode' ? '${env:MOREMUSE_API_KEY}' : '${MOREMUSE_API_KEY}';
  const entry = { type: name === 'gemini' ? undefined : 'stdio', command: process.execPath, args, env: { MOREMUSE_API_KEY: keyReference } };
  const rootKey = name === 'vscode' ? 'servers' : 'mcpServers';
  process.stdout.write(`${JSON.stringify({ [rootKey]: { moremuse: entry } }, null, 2)}\n`);
}

// Check the direct SDK connection by listing tools without submitting generation.
async function check(config: ReturnType<typeof connection>) {
  const client = new Client({ name: 'moremuse-mcp-check', version: '0.1.0' });
  try {
    await client.connect(remoteTransport(config));
    const result = await client.listTools();
    process.stdout.write(`${JSON.stringify({ tools: result.tools.map(({ name }) => name) }, null, 2)}\n`);
  } finally {
    await client.close();
  }
}

// Run stdio by default; help, configuration and check modes explicitly own stdout.
async function main(args: string[]) {
  if (args[0] === '--help' || args[0] === '-h') {
    process.stdout.write(usage);
    return;
  }
  if (args[0] === 'config') {
    if (args.length < 2 || args.length > 3 || (args.length === 3 && args[2] !== '--stdio' && args[2] !== '--api-key')) {
      throw new ConfigurationError('Usage: moremuse-mcp config <client> [--api-key|--stdio]');
    }
    await printConfig(args[1], args[2]);
    return;
  }
  // File access belongs only to an explicit user command, never to the stdio tool surface.
  if (args[0] === 'upload-reference') {
    if (!args[1] || args[1].startsWith('--') || !(args.length === 2 || (args.length === 4 && args[2] === '--dev-url'))) {
      throw new ConfigurationError('Usage: moremuse-mcp upload-reference <file> [--dev-url URL]');
    }
    const reference = await uploadReference(connection(args[3]), args[1]);
    process.stdout.write(`${JSON.stringify(reference)}\n`);
    return;
  }
  const checking = args[0] === 'check';
  const options = checking ? args.slice(1) : args;
  if (options.length > 0 && !(options.length === 2 && options[0] === '--dev-url')) {
    throw new ConfigurationError('Unknown options. Run moremuse-mcp --help.');
  }
  const config = connection(options[1]);
  if (checking) await check(config);
  else await runBridge(config);
}

void main(process.argv.slice(2)).catch((error: unknown) => {
  const message = error instanceof ConfigurationError ? error.message : safeTransportError(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
