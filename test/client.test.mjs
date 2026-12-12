import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connection } from '../dist/connection.js';
import { uploadReference } from '../dist/upload.js';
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

const uploadId = '11111111-1111-4111-8111-111111111111';
const referenceId = '22222222-2222-4222-8222-222222222222';
// One-pixel test images avoid any external fixtures.
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC', 'base64');
const jpeg = Buffer.from('/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AKpAB//Z', 'base64');
const webp = Buffer.from('UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAUAmJaQAA3AA/vz0AAA=', 'base64');
const digest = createHash('sha256').update(png).digest('hex');
const storageURL = `https://${'a'.repeat(32)}.r2.cloudflarestorage.com/temporary/file?X-Amz-Signature=${'b'.repeat(64)}`;
const putHeaders = { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'If-None-Match': '*', 'x-amz-meta-source-sha256': digest };
const reference = { reference_upload_id: referenceId, width: 1, height: 1 };

// Exercise the actual SDK against an isolated HTTP server. Never let tests contact real storage.
async function uploadFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'moremuse-reference-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'private-file.jpeg');
  await writeFile(path, png);
  const intent = {
    upload_id: uploadId, completed: false, upload_url: storageURL, headers: putHeaders,
    expires_at: Math.floor(Date.now() / 1000) + 120, max_bytes: 10485760,
  };
  const result = { ...reference, reference_expires_at: Math.floor(Date.now() / 1000) + 86400, extra: storageURL };
  const calls = [];
  const mock = await mockServer(t, (req, res, msg) => {
    if (handleInitialize(res, msg)) return;
    if (req.method === 'GET') return res.writeHead(405).end();
    if (msg?.method !== 'tools/call') return res.writeHead(202).end();
    calls.push(msg.params);
    const data = msg.params.name === 'prepare_reference_upload' ? intent : result;
    jsonResult(res, msg, { content: [{ type: 'text', text: 'private diagnostics' }], structuredContent: data });
  });
  const config = connection(mock.url, { MOREMUSE_DEV_API_KEY: fakeKey });
  const puts = [];
  const status = { code: 200 };
  const original = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, init) => {
    if (String(url) === mock.url) return original(url, init);
    puts.push({ url: String(url), init });
    return Promise.resolve(new Response('private response', { status: status.code }));
  });
  return { path, intent, result, calls, mock, config, puts, status };
}

test('uploads a user-chosen reference with a single conditional PUT and no MCP credentials in storage', { timeout: 8000 }, async t => {
  const { path, calls, config, puts, status, mock } = await uploadFixture(t);
  for (const code of [200, 412]) {
    status.code = code;
    assert.deepEqual(await uploadReference(config, path), reference);
    const [prepare, complete] = calls.splice(0);
    assert.equal(prepare.name, 'prepare_reference_upload');
    const id = prepare.arguments.request_id;
    assert.match(id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    assert.deepEqual(prepare.arguments, { request_id: id, content_type: 'image/png', sha256: digest, size: png.length });
    assert.deepEqual(complete, { name: 'complete_reference_upload', arguments: { upload_id: uploadId } });
    assert.equal(puts.length, 1);
    const { url, init } = puts.shift();
    assert.equal(url, storageURL);
    assert.equal(init.method, 'PUT');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    assert.deepEqual(init.headers, putHeaders);
    assert.deepEqual(init.body, png);
    assert.ok(mock.requests.every(({ headers }) => headers.authorization === `Bearer ${fakeKey}`));
  }
});

test('detects JPEG and WebP content from the original bytes and binds the same digest to storage', async t => {
  const { path, calls, config, puts, intent } = await uploadFixture(t);
  for (const [type, bytes] of [['image/jpeg', jpeg], ['image/webp', webp]]) {
    await writeFile(path, bytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    intent.headers = { ...putHeaders, 'Content-Type': type, 'x-amz-meta-source-sha256': sha256 };
    assert.deepEqual(await uploadReference(config, path), reference);
    const [prepare] = calls.splice(0);
    assert.equal(prepare.arguments.content_type, type);
    assert.equal(prepare.arguments.sha256, sha256);
    const { init } = puts.shift();
    assert.deepEqual(init.headers, intent.headers);
    assert.deepEqual(init.body, bytes);
  }
});

test('CLI prints only a completed reference ID and dimensions, never a path, credential or capability', { timeout: 8000 }, async t => {
  const { path, mock, calls, intent, result } = await uploadFixture(t);
  Object.assign(intent, result, { completed: true });
  delete intent.upload_url;
  delete intent.headers;
  const run = await runCli(t, ['upload-reference', path, '--dev-url', mock.url]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stderr, '');
  assert.deepEqual(JSON.parse(run.stdout), reference);
  assert.deepEqual(calls.map(call => call.name), ['prepare_reference_upload']);
  assert.ok(!JSON.stringify(calls).includes(path));
  intent.reference_upload_id = storageURL;
  const failed = await runCli(t, ['upload-reference', path, '--dev-url', mock.url]);
  assert.equal(failed.code, 1);
  assert.equal(failed.stdout, '');
  assert.match(failed.stderr, /^Reference upload failed\./);
  for (const sensitive of [fakeKey, path, storageURL, 'private diagnostics']) assert.ok(!failed.stderr.includes(sensitive));
});

test('rejects unsigned, redirected, expired or overbroad upload capabilities before completion', { timeout: 10000 }, async t => {
  const { path, config, intent, puts, calls, status } = await uploadFixture(t);
  const original = { ...intent };
  for (const override of [
    { upload_url: storageURL.replace('https:', 'http:') },
    { upload_url: storageURL.replace('.com/', '.com.example.org/') },
    { upload_url: storageURL.replace('https://', 'https://user@') },
    { upload_url: storageURL.replace('.com/', '.com:8443/') },
    { upload_url: storageURL.split('?')[0] },
    { upload_url: storageURL + '#fragment' },
    { headers: { ...putHeaders, Authorization: 'forbidden' } },
    { headers: { ...putHeaders, 'If-None-Match': 'bad' } },
    { headers: { ...putHeaders, 'x-amz-meta-source-sha256': 'bad' } },
    { max_bytes: png.length - 1 }, { expires_at: 1 }, { upload_id: 'bad-id' },
  ]) {
    Object.assign(intent, original, override);
    await assert.rejects(uploadReference(config, path), /Reference upload failed/);
  }
  assert.equal(puts.length, 0);
  Object.assign(intent, original);
  status.code = 307;
  await assert.rejects(uploadReference(config, path), /Reference upload failed/);
  assert.equal(puts.length, 1);
  assert.ok(calls.every(({ name }) => name === 'prepare_reference_upload'));
});

test('rejects invalid, symbolic, oversized or missing local files before any MCP network access', { timeout: 8000 }, async t => {
  const { path, config, mock, puts } = await uploadFixture(t);
  await symlink(path, path + '.link');
  await assert.rejects(uploadReference(config, path + '.link'), /regular JPEG/);
  for (const bytes of [Buffer.from('not an image'), jpeg.subarray(0, -1), webp.subarray(0, -1), png.subarray(0, -1), Buffer.alloc(0)]) {
    await writeFile(path, bytes);
    await assert.rejects(uploadReference(config, path), /regular JPEG/);
  }
  await truncate(path, 10 * 1024 * 1024 + 1);
  await assert.rejects(uploadReference(config, path), /regular JPEG/);
  const missing = await runCli(t, ['upload-reference', path + '.missing', '--dev-url', mock.url]);
  assert.equal(missing.code, 1);
  assert.equal(missing.stdout, '');
  assert.ok(!missing.stderr.includes(path));
  assert.equal(mock.requests.length, 0);
  assert.equal(puts.length, 0);
});
