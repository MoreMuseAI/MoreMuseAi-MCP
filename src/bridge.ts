import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { isJSONRPCErrorResponse, isJSONRPCRequest, isJSONRPCResultResponse, type RequestId } from '@modelcontextprotocol/sdk/types.js';
import { connection, remoteTransport, requestTimeoutMs } from './connection.js';

const disconnected = 'More Muse AI connection failed. If generation was submitted, look up its original request_id before trying again.';
const rejectedKey = 'More Muse AI rejected the API key. Check the configured key and reconnect.';

// SDK errors may contain response bodies; expose only fixed safe messages.
export function safeTransportError(error: unknown): string {
  if (error instanceof StreamableHTTPError && error.code === 401) return rejectedKey;
  return disconnected;
}

// Bridge transport and lifecycle only; the Go service owns tools, notifications and results.
export async function runBridge(config: ReturnType<typeof connection>) {
  const remote = remoteTransport(config);
  const local = new StdioServerTransport();
  const pending = new Map<RequestId, NodeJS.Timeout>();
  let initializeId: RequestId | undefined;
  let shutdown: Promise<unknown> | undefined;

  // Both transports can reenter shutdown; share one close operation.
  const close = () => {
    shutdown ??= Promise.resolve().then(async () => {
      process.stdin.off('end', stop);
      process.stdin.off('close', stop);
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      process.stdout.off('error', stop);
      for (const timer of pending.values()) clearTimeout(timer);
      pending.clear();
      await Promise.allSettled([remote.close(), local.close()]);
    });
    return shutdown;
  };

  // Closing does not send commands that change generation state.
  const stop = () => { void close(); };

  // Finish each request once so a late response cannot duplicate a timeout result.
  const finish = (id: RequestId) => {
    const timer = pending.get(id);
    if (!timer) return false;
    clearTimeout(timer);
    return pending.delete(id);
  };

  // A disconnect leaves the outcome unknown; recover using the original request identifier.
  const fail = (id: RequestId, message: string) => {
    if (!shutdown && finish(id)) {
      void local.send({ jsonrpc: '2.0', id, error: { code: -32000, message } }).catch(stop);
    }
  };

  // Forward requests and notifications; timers settle calls if SSE ends unexpectedly.
  local.onmessage = (message) => {
    if (shutdown) return;
    const id = isJSONRPCRequest(message) ? message.id : undefined;
    if (id !== undefined) {
      if (pending.has(id)) return;
      if (isJSONRPCRequest(message) && message.method === 'initialize') initializeId = id;
      pending.set(id, setTimeout(() => fail(id, disconnected), requestTimeoutMs));
    }
    void remote.send(message).catch((error: unknown) => {
      if (id !== undefined) fail(id, safeTransportError(error));
    });
  };

  // Preserve application results and use the negotiated version for subsequent HTTP requests.
  remote.onmessage = (message) => {
    if (shutdown) return;
    if (isJSONRPCResultResponse(message)) {
      if (!finish(message.id)) return;
      if (message.id === initializeId) {
        initializeId = undefined;
        if (typeof message.result.protocolVersion === 'string') remote.setProtocolVersion(message.result.protocolVersion);
      }
    }
    if (isJSONRPCErrorResponse(message)) {
      if (message.id === undefined || message.id === null || !finish(message.id)) return;
      // Preserve error codes while withholding raw proxy diagnostics.
      void local.send({ jsonrpc: '2.0', id: message.id, error: { code: message.error.code, message: disconnected } }).catch(stop);
      return;
    }
    void local.send(message).catch(stop);
  };

  // Report notification-stream errors on stderr without corrupting MCP output.
  remote.onerror = (error) => {
    if (!shutdown) process.stderr.write(`${safeTransportError(error)}\n`);
  };
  local.onclose = remote.onclose = local.onerror = stop;
  process.stdin.once('end', stop);
  process.stdin.once('close', stop);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  process.stdout.once('error', stop);
  try {
    await remote.start();
    if (!shutdown) await local.start();
    if (process.stdin.readableEnded || process.stdin.destroyed) await close();
  } catch (error) {
    await close();
    throw error;
  }
}
