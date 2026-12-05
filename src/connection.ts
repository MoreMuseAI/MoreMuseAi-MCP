import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const remoteEndpoint = 'https://www.moremuseai.com/api/mcp';
export const requestTimeoutMs = 60_000;

export class ConfigurationError extends Error {}

// Keep production fixed; local tests require an explicit loopback URL and separate credentials.
export function connection(devUrl: string | undefined, env: NodeJS.ProcessEnv = process.env) {
  if (devUrl !== undefined && !/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9][0-9]{0,4}\/api\/mcp$/.test(devUrl)) {
    throw new ConfigurationError('Use --dev-url with http://127.0.0.1:<port>/api/mcp or http://[::1]:<port>/api/mcp.');
  }
  let url: URL;
  try {
    url = new URL(devUrl ?? remoteEndpoint);
  } catch {
    throw new ConfigurationError('Invalid local MCP port.');
  }
  const keyName = devUrl === undefined ? 'MOREMUSE_API_KEY' : 'MOREMUSE_DEV_API_KEY';
  const key = env[keyName] ?? '';
  // Accept only Bearer-token characters to keep invalid values out of headers.
  if (key.length > 1024 || !/^[A-Za-z0-9._~+/-]+=*$/.test(key)) {
    throw new ConfigurationError(`Set ${keyName} to a valid More Muse AI API key.`);
  }
  return { url, key };
}

// Let the SDK handle protocol and streaming; add only credentials and request limits.
export function remoteTransport({ url, key }: ReturnType<typeof connection>) {
  return new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${key}` } },
    // Allow server notifications; leave reconnection to the host after a disconnect.
    reconnectionOptions: { initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1, maxRetries: 0 },
    // Reject all redirects because this connection has a fixed destination.
    fetch: (input, init) => {
      const signals = init?.signal ? [init.signal] : [];
      if (init?.method !== 'GET') signals.push(AbortSignal.timeout(requestTimeoutMs));
      return fetch(input, { ...init, redirect: 'error', signal: AbortSignal.any(signals) });
    },
  });
}
