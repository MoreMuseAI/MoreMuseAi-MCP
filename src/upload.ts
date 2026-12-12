import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ConfigurationError, connection, remoteTransport, requestTimeoutMs } from './connection.js';

const maxBytes = 10 * 1024 * 1024;
const imageError = 'Choose one readable regular JPEG, PNG or WebP file up to 10 MiB.';
const uploadError = 'Reference upload failed. Check the connection, generation permission and image, then try again.';

// Inspect the bytes rather than trusting the file name. Go validates and normalizes the full image.
function imageType(bytes: Buffer) {
  if (bytes.length > 20 && bytes.readUIntBE(0, 3) === 0xffd8ff && bytes.includes(Buffer.from([0xff, 0xda])) &&
      bytes.readUInt16BE(bytes.length - 2) === 0xffd9) return 'image/jpeg';
  if (bytes.length > 45 && bytes.subarray(0, 16).toString('hex') === '89504e470d0a1a0a0000000d49484452' &&
      bytes.readUInt32BE(16) && bytes.readUInt32BE(20) && bytes.includes('IDAT') && bytes.subarray(-8).toString('hex') === '49454e44ae426082') return 'image/png';
  if (bytes.length > 20 && bytes.subarray(0, 4).toString() === 'RIFF' && bytes.readUInt32LE(4) === bytes.length - 8 &&
      bytes.subarray(8, 12).toString() === 'WEBP' && bytes.readUInt32LE(16) <= bytes.length - 20 &&
      ['VP8 ', 'VP8L', 'VP8X'].includes(bytes.subarray(12, 16).toString())) return 'image/webp';
  throw new ConfigurationError(imageError);
}

// Only the explicit CLI subcommand opens a local path. Limit reads even if the file changes after stat.
async function readReference(path: string) {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      const size = info.size;
      if (!info.isFile() || size < 1 || size > maxBytes) throw new ConfigurationError(imageError);
      const bytes = Buffer.alloc(size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const chunk = await file.read(bytes, offset, bytes.length - offset, null);
        if (!chunk.bytesRead) break;
        offset += chunk.bytesRead;
      }
      if (offset !== size) throw new ConfigurationError(imageError);
      return bytes.subarray(0, size);
    } finally {
      await file.close();
    }
  } catch {
    throw new ConfigurationError(imageError);
  }
}

// IDs are opaque and must be safe to include in the small public CLI result.
function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value) &&
    value !== '00000000-0000-0000-0000-000000000000';
}

// Never forward a server-supplied header bag or the MCP credential to storage.
function storageTarget(value: unknown) {
  if (typeof value !== 'string') throw new ConfigurationError(uploadError);
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash || url.pathname === '/' ||
      !/^[a-f0-9]{32}(?:\.eu|\.fedramp)?\.r2\.cloudflarestorage\.com$/.test(url.hostname) ||
      url.searchParams.getAll('X-Amz-Signature').length !== 1 || !/^[a-f0-9]{64}$/.test(url.searchParams.get('X-Amz-Signature') || '')) {
    throw new ConfigurationError(uploadError);
  }
  return url;
}

// Use structured tool data only. Error bodies may contain user input or signed URLs.
async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  const data = result.structuredContent;
  if (result.isError || !data || typeof data !== 'object' || Array.isArray(data)) throw new ConfigurationError(uploadError);
  return data as Record<string, unknown>;
}

// Prepare and complete over MCP. Only the signed conditional PUT carries image bytes.
export async function uploadReference(config: ReturnType<typeof connection>, path: string) {
  const bytes = await readReference(path);
  const contentType = imageType(bytes);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const client = new Client({ name: 'moremuse-mcp-upload', version: '0.1.0' });
  try {
    await client.connect(remoteTransport(config));
    const intent = await call(client, 'prepare_reference_upload', {
      request_id: randomUUID(), content_type: contentType, size: bytes.length, sha256,
    });
    if (!validId(intent.upload_id) || typeof intent.completed !== 'boolean' ||
        typeof intent.max_bytes !== 'number' || !Number.isSafeInteger(intent.max_bytes) || intent.max_bytes < bytes.length) {
      throw new ConfigurationError(uploadError);
    }
    let result = intent;
    if (!intent.completed) {
      const target = storageTarget(intent.upload_url);
      const headers = {
        'Content-Type': contentType, 'Cache-Control': 'no-store', 'If-None-Match': '*', 'x-amz-meta-source-sha256': sha256,
      };
      const supplied = intent.headers;
      if (typeof intent.expires_at !== 'number' || !Number.isSafeInteger(intent.expires_at) || intent.expires_at * 1000 <= Date.now() ||
          !supplied || typeof supplied !== 'object' || Object.keys(supplied).length !== 4 ||
          Object.entries(headers).some(([key, value]) => (supplied as Record<string, unknown>)[key] !== value)) {
        throw new ConfigurationError(uploadError);
      }
      const response = await fetch(target, {
        method: 'PUT', headers, body: bytes, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
      // A previous PUT may already have succeeded. Only completion can verify the stored object.
      if (!response.ok && response.status !== 412) throw new ConfigurationError(uploadError);
      result = await call(client, 'complete_reference_upload', { upload_id: intent.upload_id });
    }
    const { reference_upload_id, width, height, reference_expires_at } = result;
    if (!validId(reference_upload_id) || typeof width !== 'number' || typeof height !== 'number' ||
        !Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0 ||
        typeof reference_expires_at !== 'number' || !Number.isSafeInteger(reference_expires_at) || reference_expires_at * 1000 <= Date.now()) {
      throw new ConfigurationError(uploadError);
    }
    return { reference_upload_id, width, height };
  } catch {
    throw new ConfigurationError(uploadError);
  } finally {
    await client.close();
  }
}
