import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

// Exercise Codex OAuth on loopback; the mock deliberately rejects token issuance.
const scopes = ['mcp:discover', 'mcp:generate', 'mcp:publish'];
let registration;
let exchange;
const discovered = new Set();
const server = createServer(async (request, response) => {
  const path = new URL(request.url, origin).pathname;
  discovered.add(path);
  let body = '';
  for await (const chunk of request) body += chunk;
  // Return mock protocol data without logging raw requests.
  const json = (status, value) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
  switch (path) {
    case '/api/mcp':
      return response.writeHead(401, { 'www-authenticate': `Bearer resource_metadata="${origin}${resourceMetadata}"` }).end();
    case resourceMetadata:
      return json(200, { resource, authorization_servers: [origin], scopes_supported: scopes });
    case '/.well-known/oauth-authorization-server':
      return json(200, {
        issuer: origin,
        authorization_endpoint: origin + '/authorize',
        token_endpoint: origin + '/token',
        registration_endpoint: origin + '/register',
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        scopes_supported: scopes,
        authorization_response_iss_parameter_supported: true,
      });
    case '/register':
      registration = JSON.parse(body);
      return json(201, { ...registration, client_id: 'probe-client' });
    case '/token':
      exchange = { body: new URLSearchParams(body), authenticated: Boolean(request.headers.authorization) };
      return json(400, { error: 'invalid_grant', error_description: 'test stops at token exchange' });
    default:
      return response.writeHead(404).end();
  }
});

await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const origin = `http://127.0.0.1:${port}`;
const resource = origin + '/api/mcp';
const resourceMetadata = '/.well-known/oauth-protected-resource/api/mcp';
const name = `moremuse-oauth-test-${port}`;
const child = spawn('codex', [
  '-c', `mcp_servers.${name}.url=${JSON.stringify(resource)}`,
  'mcp', 'login', name, '--no-browser',
], { stdio: ['pipe', 'pipe', 'pipe'] });

let output = '';
let authorize;
child.stdout.setEncoding('utf8').on('data', (part) => {
  if (authorize) return;
  output += part;
  const url = output.split(/\s+/).find((value) => value.startsWith(`${origin}/authorize?`));
  // Wait for the full line because pipes can split the authorization URL.
  if (!url || !output.includes(url + '\n')) return;
  authorize = new URL(url);
  const callback = new URL(authorize.searchParams.get('redirect_uri'));
  callback.searchParams.set('code', 'probe-only');
  callback.searchParams.set('state', authorize.searchParams.get('state'));
  callback.searchParams.set('iss', origin);
  child.stdin.end(callback.href + '\n');
});
child.stderr.resume();
const timer = setTimeout(() => child.kill('SIGTERM'), 15_000);
try {
  const code = await new Promise((resolve, reject) => child.once('error', reject).once('close', resolve));
  assert.equal(code, 1, 'Expected Codex to report the simulated token rejection');
  assert.ok(discovered.has('/api/mcp') && discovered.has(resourceMetadata) && discovered.has('/.well-known/oauth-authorization-server'));
  assert.ok(registration && authorize && exchange, 'Codex did not complete the OAuth discovery and authorization-code exchange');
  assert.equal(registration.token_endpoint_auth_method, 'none');
  assert.ok(registration.grant_types.includes('authorization_code') && registration.grant_types.includes('refresh_token'));
  const redirectURI = authorize.searchParams.get('redirect_uri');
  assert.ok(registration.redirect_uris.includes(redirectURI));
  const redirect = new URL(redirectURI);
  assert.ok(['127.0.0.1', '[::1]', 'localhost'].includes(redirect.hostname));
  assert.equal(redirect.pathname, '/callback');
  assert.equal(authorize.searchParams.get('resource'), resource);
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  assert.deepEqual(registration.scope.split(' ').sort(), [...scopes].sort());
  assert.deepEqual(authorize.searchParams.get('scope').split(' ').sort(), [...scopes].sort());
  const { body, authenticated } = exchange;
  assert.equal(body.get('grant_type'), 'authorization_code');
  assert.equal(body.get('resource'), resource);
  assert.equal(body.get('client_id'), 'probe-client');
  assert.equal(body.get('redirect_uri'), redirectURI);
  assert.ok(!body.has('client_secret') && !authenticated);
  const expectedChallenge = createHash('sha256').update(body.get('code_verifier')).digest('base64url');
  assert.ok(expectedChallenge === authorize.searchParams.get('code_challenge'), 'PKCE verifier did not match the challenge');
  console.log('Codex OAuth discovery, public-client registration, resource binding and S256 token request passed.');
} finally {
  clearTimeout(timer);
  server.closeAllConnections();
  server.close();
}
