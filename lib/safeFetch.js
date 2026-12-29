import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';

export const DEFAULT_USER_AGENT = 'RepoFinder/1.0 (+https://github.com)';
export const DEFAULT_TIMEOUT_MS = 8000;
export const DEFAULT_MAX_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_MAX_REDIRECTS = 5;

const BLOCKED_EXACT_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'kubernetes.default',
  'kubernetes.default.svc',
  'kubernetes.default.svc.cluster.local',
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.home.arpa',
  '.lan',
];

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

export class SafeFetchError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   * @param {number} [statusCode=400]
   */
  constructor(message, code, statusCode = 400) {
    super(message);
    this.name = 'SafeFetchError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

/**
 * Parses an IPv4 dotted-quad string into a 32-bit unsigned integer.
 * Returns null if invalid.
 * @param {string} ip
 * @returns {number | null}
 */
function ipv4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const num = Number(part);
    if (num < 0 || num > 255) return null;
    value = ((value << 8) | num) >>> 0;
  }
  return value;
}

/**
 * Checks whether a 32-bit unsigned IPv4 address falls inside a CIDR block.
 * @param {number} addr
 * @param {string} network
 * @param {number} prefixLen
 */
function inIpv4Cidr(addr, network, prefixLen) {
  const netInt = ipv4ToInt(network);
  if (netInt === null) return false;
  const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
  return (addr & mask) === (netInt & mask);
}

/** @type {Array<[string, number]>} */
const BLOCKED_IPV4_CIDRS = [
  ['0.0.0.0', 8],       // "This host on this network" / unspecified
  ['10.0.0.0', 8],      // RFC 1918 private
  ['100.64.0.0', 10],   // RFC 6598 carrier-grade NAT
  ['127.0.0.0', 8],     // Loopback
  ['169.254.0.0', 16],  // Link-local & cloud metadata
  ['172.16.0.0', 12],   // RFC 1918 private
  ['192.0.0.0', 24],    // IETF protocol assignments
  ['192.0.2.0', 24],    // TEST-NET-1
  ['192.88.99.0', 24],  // Deprecated 6to4 relay anycast
  ['192.168.0.0', 16],  // RFC 1918 private
  ['198.18.0.0', 15],   // Benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24],  // TEST-NET-3
  ['224.0.0.0', 4],     // Multicast
  ['240.0.0.0', 4],     // Reserved & broadcast
];

/**
 * Checks whether an IPv4 address string is private, loopback, link-local, or reserved.
 * @param {string} ip
 * @returns {boolean}
 */
function isBlockedIpv4(ip) {
  const addr = ipv4ToInt(ip);
  if (addr === null) return true;
  return BLOCKED_IPV4_CIDRS.some(([network, prefixLen]) => inIpv4Cidr(addr, network, prefixLen));
}

/**
 * Expands an IPv6 address into 8 16-bit unsigned integer groups.
 * Returns null if invalid.
 * @param {string} rawIp
 * @returns {number[] | null}
 */
function expandIpv6(rawIp) {
  if (rawIp.includes('%')) return null; // Reject zone identifiers
  let ip = rawIp.toLowerCase();

  // Handle trailing IPv4 dotted-quad (e.g. ::ffff:127.0.0.1)
  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const ipv4Part = ip.slice(lastColon + 1);
    const v4Int = ipv4ToInt(ipv4Part);
    if (v4Int === null) return null;
    const high = ((v4Int >>> 16) & 0xffff).toString(16);
    const low = (v4Int & 0xffff).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = ip.split('::');
  if (halves.length > 2) return null;

  const parseGroups = (part) => {
    if (!part) return [];
    const tokens = part.split(':');
    const nums = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      nums.push(parseInt(token, 16));
    }
    return nums;
  };

  const left = parseGroups(halves[0]);
  if (!left) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parseGroups(halves[1]);
  if (!right) return null;

  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;

  return [...left, ...new Array(missing).fill(0), ...right];
}

/**
 * Checks whether an IPv4 or IPv6 address is private, loopback, link-local,
 * multicast, unspecified, mapped-private, or otherwise unsafe to fetch.
 * @param {string} rawIp
 * @returns {boolean}
 */
export function isPrivateOrReservedIp(rawIp) {
  if (typeof rawIp !== 'string' || !rawIp.trim()) return true;
  const ip = rawIp.trim().replace(/^\[|\]$/g, '');

  const family = net.isIP(ip);
  if (family === 4) return isBlockedIpv4(ip);
  if (family !== 6) return true;

  const groups = expandIpv6(ip);
  if (!groups) return true;

  const allZeroExceptLast = groups.slice(0, 7).every((g) => g === 0);
  if (allZeroExceptLast && (groups[7] === 0 || groups[7] === 1)) {
    return true; // :: unspecified or ::1 loopback
  }

  // IPv4-mapped (::ffff:0:0/96) or IPv4-compatible (::/96)
  if (
    groups.slice(0, 5).every((g) => g === 0) &&
    (groups[5] === 0xffff || groups[5] === 0)
  ) {
    const v4 = `${(groups[6] >>> 8) & 0xff}.${groups[6] & 0xff}.${(groups[7] >>> 8) & 0xff}.${groups[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }

  // NAT64 well-known & local-use prefixes (64:ff9b::/96, 64:ff9b:1::/48)
  if (groups[0] === 0x0064 && groups[1] === 0xff9b) {
    return true;
  }

  // Discard prefix (100::/64)
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) {
    return true;
  }

  // Documentation prefix (2001:db8::/32)
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) {
    return true;
  }

  // 6to4 (2002::/16) and Teredo (2001::/32)
  if (groups[0] === 0x2002) return true;
  if (groups[0] === 0x2001 && groups[1] === 0x0000) return true;

  // Unique local addresses (fc00::/7)
  if ((groups[0] & 0xfe00) === 0xfc00) return true;

  // Link-local (fe80::/10)
  if ((groups[0] & 0xffc0) === 0xfe80) return true;

  // Site-local deprecated (fec0::/10)
  if ((groups[0] & 0xffc0) === 0xfec0) return true;

  // Multicast (ff00::/8)
  if ((groups[0] & 0xff00) === 0xff00) return true;

  return false;
}

/**
 * Checks whether a hostname refers to a local or internal host.
 * @param {string} rawHostname
 * @returns {boolean}
 */
export function isBlockedHostname(rawHostname) {
  const host = String(rawHostname || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');

  if (!host) return true;
  if (BLOCKED_EXACT_HOSTNAMES.has(host)) return true;
  if (BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  if (/[\s\0]/.test(host)) return true;
  // Block single-label internal hostnames (unless it's a numeric IP, checked separately)
  if (!host.includes('.') && !host.includes(':')) return true;

  return false;
}

/**
 * Validates and normalizes a user-supplied URL to a safe http(s) URL object.
 * @param {string} input
 * @returns {URL}
 */
export function validateSafeUrl(input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new SafeFetchError('Please provide a website URL.', 'INVALID_URL', 400);
  }
  if (input.trim().length > 2048) {
    throw new SafeFetchError('URL is too long (maximum 2048 characters).', 'URL_TOO_LONG', 400);
  }

  let parsed;
  try {
    parsed = new URL(input.trim());
  } catch {
    throw new SafeFetchError('Invalid URL format. Include http:// or https://.', 'INVALID_URL', 400);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SafeFetchError('Only http:// and https:// URLs are supported.', 'UNSUPPORTED_PROTOCOL', 400);
  }

  if (parsed.username || parsed.password) {
    throw new SafeFetchError('URLs with embedded credentials are not allowed.', 'CREDENTIALS_NOT_ALLOWED', 400);
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new SafeFetchError('Fetching private, loopback, or reserved IP addresses is blocked.', 'BLOCKED_ADDRESS', 403);
    }
  } else if (isBlockedHostname(host)) {
    throw new SafeFetchError('Fetching local or internal hostnames is blocked.', 'BLOCKED_ADDRESS', 403);
  }

  // Strip URL fragment before fetching
  parsed.hash = '';
  return parsed;
}

/**
 * Resolves a hostname and ensures every resolved IP is public and routable.
 * @param {string} hostname
 * @param {typeof dns.lookup} [lookupFn]
 * @returns {Promise<{ address: string, family: number }>}
 */
async function resolveAndValidateHost(hostname, lookupFn = dns.lookup) {
  const bare = hostname.replace(/^\[|\]$/g, '');
  const literalFamily = net.isIP(bare);
  if (literalFamily) {
    if (isPrivateOrReservedIp(bare)) {
      throw new SafeFetchError('Fetching private, loopback, or reserved IP addresses is blocked.', 'BLOCKED_ADDRESS', 403);
    }
    return { address: bare, family: literalFamily };
  }

  if (isBlockedHostname(bare)) {
    throw new SafeFetchError('Fetching local or internal hostnames is blocked.', 'BLOCKED_ADDRESS', 403);
  }

  let records;
  try {
    records = await lookupFn(bare, { all: true, verbatim: true });
  } catch {
    throw new SafeFetchError(`Could not resolve hostname "${bare}".`, 'DNS_ERROR', 502);
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new SafeFetchError(`No DNS records found for "${bare}".`, 'DNS_ERROR', 502);
  }

  for (const record of records) {
    if (!record || typeof record.address !== 'string' || isPrivateOrReservedIp(record.address)) {
      throw new SafeFetchError('Resolved address is private, loopback, or reserved and was blocked.', 'BLOCKED_ADDRESS', 403);
    }
  }

  return {
    address: records[0].address,
    family: records[0].family || net.isIP(records[0].address) || 4,
  };
}

/**
 * Creates a DNS lookup function pinned to a single pre-validated IP address
 * to prevent DNS rebinding (TOCTOU) attacks.
 * @param {{ address: string, family: number }} pinned
 */
function createPinnedLookup(pinned) {
  return (_hostname, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    const opts = typeof options === 'object' && options !== null ? options : {};
    if (opts.all) {
      cb(null, [{ address: pinned.address, family: pinned.family }]);
    } else {
      cb(null, pinned.address, pinned.family);
    }
  };
}

/**
 * Checks whether a response Content-Type header matches one of the allowed prefixes.
 * @param {string} contentTypeHeader
 * @param {string[] | undefined} allowedContentTypes
 */
function isAllowedContentType(contentTypeHeader, allowedContentTypes) {
  if (!allowedContentTypes || allowedContentTypes.length === 0) return true;
  if (!contentTypeHeader) return true; // Some servers omit Content-Type on robots.txt
  const mime = contentTypeHeader.split(';')[0].trim().toLowerCase();
  return allowedContentTypes.some((allowed) => mime === allowed.toLowerCase());
}

/**
 * Reads a response stream with optional decompression and strict byte caps on
 * both raw (compressed) and decoded bytes.
 * @param {import('node:http').IncomingMessage} res
 * @param {number} maxBytes
 * @param {AbortSignal} signal
 * @returns {Promise<Buffer>}
 */
function readBodyWithCap(res, maxBytes, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let rawBytes = 0;
    let decodedBytes = 0;
    /** @type {Buffer[]} */
    const chunks = [];

    const encoding = String(res.headers['content-encoding'] || '').trim().toLowerCase();
    /** @type {NodeJS.ReadableStream} */
    let stream = res;
    /** @type {import('node:stream').Transform | null} */
    let decoder = null;

    const finishError = (err) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      res.destroy();
      if (decoder) decoder.destroy();
      reject(err);
    };

    const onAbort = () => {
      finishError(new SafeFetchError('Request timed out.', 'TIMEOUT', 504));
    };

    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });

    if (encoding === 'gzip' || encoding === 'x-gzip') {
      decoder = zlib.createGunzip();
    } else if (encoding === 'deflate') {
      decoder = zlib.createInflate();
    } else if (encoding === 'br') {
      decoder = zlib.createBrotliDecompress();
    }

    res.on('data', (chunk) => {
      rawBytes += chunk.length;
      if (rawBytes > maxBytes) {
        finishError(new SafeFetchError('Website response exceeded the maximum allowed size.', 'RESPONSE_TOO_LARGE', 413));
      }
    });

    res.on('error', () => {
      finishError(new SafeFetchError('Failed while reading response from website.', 'FETCH_ERROR', 502));
    });

    if (decoder) {
      decoder.on('error', () => {
        finishError(new SafeFetchError('Failed to decompress website response.', 'DECODE_ERROR', 502));
      });
      res.pipe(decoder);
      stream = decoder;
    }

    stream.on('data', (chunk) => {
      decodedBytes += chunk.length;
      if (decodedBytes > maxBytes) {
        finishError(new SafeFetchError('Decoded website response exceeded the maximum allowed size.', 'RESPONSE_TOO_LARGE', 413));
        return;
      }
      chunks.push(chunk);
    });

    stream.on('end', () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(Buffer.concat(chunks));
    });
  });
}

/**
 * Performs a single SSRF-protected HTTP/HTTPS GET request.
 * @param {URL} targetUrl
 * @param {object} options
 */
async function performSingleRequest(targetUrl, options) {
  const {
    timeoutMs,
    maxBytes,
    headers,
    allowedContentTypes,
    lookupFn,
    requestFn,
    signal,
  } = options;

  const pinned = await resolveAndValidateHost(targetUrl.hostname, lookupFn);
  const isHttps = targetUrl.protocol === 'https:';
  const libRequest = requestFn || (isHttps ? https.request : http.request);

  return new Promise((resolve, reject) => {
    let settled = false;
    const rejectOnce = (err) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      reject(err);
    };

    const port = targetUrl.port ? Number(targetUrl.port) : isHttps ? 443 : 80;
    const requestOptions = {
      protocol: targetUrl.protocol,
      hostname: targetUrl.hostname,
      port,
      path: `${targetUrl.pathname || '/'}${targetUrl.search || ''}`,
      method: 'GET',
      headers,
      lookup: createPinnedLookup(pinned),
      timeout: timeoutMs,
      ...(isHttps ? { servername: targetUrl.hostname.replace(/^\[|\]$/g, '') } : {}),
    };

    const req = libRequest(requestOptions, async (res) => {
      const status = res.statusCode || 0;
      const location = res.headers.location;
      const contentType = String(res.headers['content-type'] || '');

      if (REDIRECT_STATUS_CODES.has(status) && location) {
        res.resume();
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve({
          status,
          headers: res.headers,
          body: '',
          url: targetUrl.href,
          redirectLocation: String(location),
        });
        return;
      }

      if (status >= 200 && status < 300 && !isAllowedContentType(contentType, allowedContentTypes)) {
        res.destroy();
        rejectOnce(
          new SafeFetchError(
            `Unsupported content type "${contentType.split(';')[0].trim() || 'unknown'}".`,
            'UNSUPPORTED_CONTENT_TYPE',
            415
          )
        );
        return;
      }

      const contentLength = Number(res.headers['content-length']);
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        res.destroy();
        rejectOnce(
          new SafeFetchError('Website response exceeded the maximum allowed size.', 'RESPONSE_TOO_LARGE', 413)
        );
        return;
      }

      try {
        const buffer = await readBodyWithCap(res, maxBytes, signal);
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve({
          status,
          headers: res.headers,
          body: buffer.toString('utf8'),
          url: targetUrl.href,
          redirectLocation: null,
        });
      } catch (err) {
        rejectOnce(err);
      }
    });

    const onAbort = () => {
      req.destroy();
      rejectOnce(new SafeFetchError('Request timed out.', 'TIMEOUT', 504));
    };

    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });

    req.on('timeout', () => {
      req.destroy();
      rejectOnce(new SafeFetchError('Request timed out.', 'TIMEOUT', 504));
    });

    req.on('error', () => {
      rejectOnce(new SafeFetchError('Could not connect to the target website.', 'FETCH_ERROR', 502));
    });

    req.end();
  });
}

/**
 * Fetches a public web resource safely with SSRF protection, DNS pinning,
 * manual redirect re-validation, strict timeouts, and byte size caps.
 *
 * @param {string} rawUrl
 * @param {object} [options]
 * @param {number} [options.timeoutMs=8000]
 * @param {number} [options.maxBytes=1048576]
 * @param {number} [options.maxRedirects=5]
 * @param {string} [options.userAgent]
 * @param {string} [options.accept]
 * @param {string[]} [options.allowedContentTypes]
 * @param {boolean} [options.allowNonOk=false]
 * @param {(nextUrl: URL, fromUrl: URL) => Promise<void> | void} [options.beforeRedirect]
 * @param {typeof dns.lookup} [options.lookupFn]
 * @param {Function} [options.requestFn]
 * @returns {Promise<{ url: string, status: number, headers: Record<string, string | string[] | undefined>, body: string, redirectChain: string[] }>}
 */
export async function safeFetch(rawUrl, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
  const accept = options.accept ?? 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5';
  const allowNonOk = Boolean(options.allowNonOk);

  let currentUrl = validateSafeUrl(rawUrl);
  const redirectChain = [];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const result = await performSingleRequest(currentUrl, {
        timeoutMs,
        maxBytes,
        headers: {
          'User-Agent': userAgent,
          Accept: accept,
          'Accept-Encoding': 'gzip, deflate, br',
        },
        allowedContentTypes: options.allowedContentTypes,
        lookupFn: options.lookupFn,
        requestFn: options.requestFn,
        signal: controller.signal,
      });

      if (result.redirectLocation) {
        if (hop >= maxRedirects) {
          throw new SafeFetchError('Too many redirects.', 'TOO_MANY_REDIRECTS', 502);
        }
        let nextUrl;
        try {
          nextUrl = new URL(result.redirectLocation, currentUrl);
        } catch {
          throw new SafeFetchError('Website returned an invalid redirect location.', 'INVALID_REDIRECT', 502);
        }
        const validatedNext = validateSafeUrl(nextUrl.href);
        if (typeof options.beforeRedirect === 'function') {
          await options.beforeRedirect(validatedNext, currentUrl);
        }
        redirectChain.push(currentUrl.href);
        currentUrl = validatedNext;
        continue;
      }

      if (!allowNonOk && (result.status < 200 || result.status >= 300)) {
        throw new SafeFetchError(
          `Target website returned HTTP ${result.status}.`,
          'UPSTREAM_HTTP_ERROR',
          502
        );
      }

      return {
        url: result.url,
        status: result.status,
        headers: result.headers,
        body: result.body,
        redirectChain,
      };
    }

    throw new SafeFetchError('Too many redirects.', 'TOO_MANY_REDIRECTS', 502);
  } finally {
    clearTimeout(timer);
  }
}
