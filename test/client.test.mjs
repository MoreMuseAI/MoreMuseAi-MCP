import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const fakeKey = 'synthetic-moremuse-dev-key';
const protocolVersion = '2025-03-26';
const modelsTool = { name: 'list_models', inputSchema: { type: 'object', properties: {} } };

// Use a loopback protocol mock with synthetic request data.
async function mockServer(t, handle) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const data of req) body += data;
    const msg = body ? JSON.parse(body) : undefined;
    requests.push({ method: req.method, url: req.url, headers: req.headers, msg });
    handle(req, res, msg);
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: `http://127.0.0.1:${server.address().port}/api/mcp`, requests };
}

// Exercise the built CLI over pipes with isolated credentials and host configuration.
function cliProcess(t, args, env = {}) {
  const child = spawn(process.execPath, [cli, ...args], { env: { MOREMUSE_DEV_API_KEY: fakeKey, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  return { child, closed: once(child, 'close'), stderr: () => stderr };
}

// Capture output and exit status for a single CLI invocation.
async function runCli(t, args, env) {
  const process = cliProcess(t, args, env);
  let stdout = '';
  process.child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  process.child.stdin.end();
  const [code] = await process.closed;
  return { code, stdout, stderr: process.stderr() };
}

// Write MCP requests and read JSON-RPC responses.
function mcpPipe(child) {
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return {
    send: (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`),
    read: async () => {
      const line = await lines.next();
      assert.equal(line.done, false);
      return JSON.parse(line.value);
    },
  };
}

// Share initialization data; each scenario handles the remaining calls.
function handleInitialize(res, msg) {
  if (msg?.method !== 'initialize') return false;
  jsonResult(res, msg, { protocolVersion, serverInfo: { name: 'More Muse AI test', version: '1' }, capabilities: { tools: { listChanged: true } } });
  return true;
}

// Send a JSON-encoded MCP result.
function jsonResult(res, message, result) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
}

// Default native clients to OAuth while preserving explicit key and stdio options.
test('Codex, Claude and Cursor use native OAuth unless API key mode is selected', { timeout: 8000 }, async (t) => {
  const env = { MOREMUSE_API_KEY: 'must-not-appear' };
  for (const host of ['codex', 'claude', 'cursor']) {
    const native = await runCli(t, ['config', host], env);
    assert.equal(native.code, 0, native.stderr);
    assert.match(native.stdout, /https:\/\/www\.moremuseai\.com\/api\/mcp/);
    assert.doesNotMatch(native.stdout, /must-not-appear|MOREMUSE_API_KEY|Authorization|command/);
    const fallback = await runCli(t, ['config', host, '--api-key'], env);
    assert.equal(fallback.code, 0, fallback.stderr);
    assert.match(fallback.stdout, /MOREMUSE_API_KEY/);
    assert.doesNotMatch(fallback.stdout, /must-not-appear/);
  }
  const gemini = await runCli(t, ['config', 'gemini'], env);
  assert.equal(gemini.code, 0);
  assert.deepEqual(JSON.parse(gemini.stdout).mcpServers.moremuse.env, { MOREMUSE_API_KEY: '${MOREMUSE_API_KEY}' });
});

test('direct HTTP templates preserve native transport and secure credential references', { timeout: 8000 }, async (t) => {
  const endpoint = 'https://www.moremuseai.com/api/mcp';
  for (const [host, transport] of [['claude', { type: 'http' }], ['cursor', {}]]) {
    const native = JSON.parse((await runCli(t, ['config', host])).stdout);
    assert.deepEqual(native, { mcpServers: { moremuse: { ...transport, url: endpoint } } });
    const fallback = JSON.parse((await runCli(t, ['config', host, '--api-key'])).stdout);
    const key = host === 'claude' ? '${MOREMUSE_API_KEY}' : '${env:MOREMUSE_API_KEY}';
    assert.deepEqual(fallback, { mcpServers: { moremuse: { ...transport, url: endpoint, headers: { Authorization: `Bearer ${key}` } } } });
  }
  const codex = await runCli(t, ['config', 'codex', '--api-key']);
  assert.equal(codex.stdout, `[mcp_servers.moremuse]\nurl = "${endpoint}"\nbearer_token_env_var = "MOREMUSE_API_KEY"\n`);
  const vscode = JSON.parse((await runCli(t, ['config', 'vscode'])).stdout);
  assert.deepEqual(vscode.inputs, [{ id: 'moremuse-api-key', type: 'promptString', description: 'More Muse AI API key', password: true }]);
  assert.deepEqual(vscode.servers, { moremuse: { type: 'http', url: endpoint, headers: { Authorization: 'Bearer ${input:moremuse-api-key}' } } });
});

// Reject non-loopback test destinations and missing production credentials.
test('API key checks reject non-loopback development destinations and missing credentials', { timeout: 8000 }, async (t) => {
  const env = { MOREMUSE_API_KEY: 'must-not-appear' };
  const invalid = await runCli(t, ['--dev-url', 'http://127.0.0.1:8081@other.example/api/mcp'], env);
  assert.equal(invalid.code, 1);
  assert.equal(invalid.stdout, '');
  assert.match(invalid.stderr, /Use --dev-url/);
  const missing = await runCli(t, ['check']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /Set MOREMUSE_API_KEY/);
});

test('direct check authenticates and only discovers tools', { timeout: 8000 }, async (t) => {
  const mock = await mockServer(t, (req, res, msg) => {
    if (handleInitialize(res, msg)) return;
    if (req.method === 'GET') return res.writeHead(405).end();
    if (msg.method === 'tools/list') return jsonResult(res, msg, { tools: [modelsTool] });
    return res.writeHead(202).end();
  });
  const result = await runCli(t, ['check', '--dev-url', mock.url]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { tools: ['list_models'] });
  assert.ok(mock.requests.every(({ headers }) => headers.authorization === `Bearer ${fakeKey}`));
  assert.deepEqual(mock.requests.filter(({ method }) => method === 'POST').map(({ msg }) => msg.method), ['initialize', 'notifications/initialized', 'tools/list']);
});

test('bridge forwards discovery, notifications, and structured results, then exits on EOF', { timeout: 8000 }, async (t) => {
  const mock = await mockServer(t, async (req, res, msg) => {
    if (handleInitialize(res, msg)) return;
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n');
      return;
    }
    if (msg.method === 'notifications/initialized') return res.writeHead(202).end();
    if (msg.method === 'tools/list') return jsonResult(res, msg, { tools: [modelsTool] });
    if (msg.method === 'tools/call') {
      const result = { content: [{ type: 'text', text: 'Models' }], structuredContent: { models: [{ id: 'fake-model' }] } };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`);
    }
  });
  const process = cliProcess(t, ['--dev-url', mock.url]);
  const mcp = mcpPipe(process.child);
  mcp.send({ id: 'hello', method: 'initialize', params: { protocolVersion, clientInfo: { name: 'test', version: '1' }, capabilities: {} } });
  assert.equal((await mcp.read()).result.protocolVersion, protocolVersion);
  mcp.send({ method: 'notifications/initialized' });
  assert.equal((await mcp.read()).method, 'notifications/tools/list_changed');
  mcp.send({ id: 'tools', method: 'tools/list' });
  assert.deepEqual((await mcp.read()).result.tools, [modelsTool]);
  mcp.send({ id: 42, method: 'tools/call', params: { name: 'list_models', arguments: {} } });
  assert.deepEqual((await mcp.read()).result.structuredContent.models, [{ id: 'fake-model' }]);
  assert.ok(mock.requests.every(({ url, headers }) => url === '/api/mcp' && headers.authorization === `Bearer ${fakeKey}`));
  assert.ok(mock.requests.slice(1).every(({ headers }) => headers['mcp-protocol-version'] === protocolVersion));
  process.child.stdin.end();
  assert.deepEqual(await process.closed, [0, null]);
  assert.equal(process.stderr(), '');
});

test('bridge rejects redirects, preserves fixed credential, and never resubmits interrupted jobs', { timeout: 8000 }, async (t) => {
  const mock = await mockServer(t, (req, res, msg) => {
    if (handleInitialize(res, msg)) return;
    if (msg.method === 'tools/list') {
      return res.writeHead(307, { location: '/redirect-destination' }).end();
    }
    if (msg.params.name === 'generate_image') return req.socket.destroy();
    return res.writeHead(401, { 'www-authenticate': 'Bearer resource_metadata="http://127.0.0.1/unexpected-oauth"' }).end(fakeKey);
  });
  const process = cliProcess(t, ['--dev-url', mock.url]);
  const mcp = mcpPipe(process.child);
  mcp.send({ id: 1, method: 'initialize', params: { protocolVersion, clientInfo: { name: 'test', version: '1' }, capabilities: {} } });
  await mcp.read();
  mcp.send({ id: 2, method: 'tools/list' });
  assert.match((await mcp.read()).error.message, /connection failed/);
  mcp.send({ id: 3, method: 'tools/call', params: { name: 'generate_image', arguments: { request_id: 'original' } } });
  assert.match((await mcp.read()).error.message, /original request_id/);
  mcp.send({ id: 4, method: 'tools/call', params: { name: 'get_generation', arguments: { request_id: 'original' } } });
  const failure = (await mcp.read()).error;
  assert.match(failure.message, /rejected the API key/);
  assert.ok(!JSON.stringify(failure).includes(fakeKey));
  assert.ok(mock.requests.every(({ url, headers }) => url === '/api/mcp' && headers.authorization === `Bearer ${fakeKey}`));
  assert.deepEqual(mock.requests.map(({ msg }) => msg.params?.name ?? msg.method), ['initialize', 'tools/list', 'generate_image', 'get_generation']);
  process.child.kill('SIGTERM');
  assert.deepEqual(await process.closed, [0, null]);
  assert.match(process.stderr(), /More Muse AI connection failed/);
  assert.doesNotMatch(process.stderr(), new RegExp(`${fakeKey}|unexpected-oauth|redirect-destination`));
});
