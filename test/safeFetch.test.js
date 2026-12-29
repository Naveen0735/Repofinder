import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import zlib from 'node:zlib';

import {
  isPrivateOrReservedIp,
  isBlockedHostname,
  validateSafeUrl,
  safeFetch,
  SafeFetchError,
} from '../lib/safeFetch.js';

function createMockRequestFn(responder) {
  return (options, callback) => {
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.destroy = () => {};
    req.end = () => {
      queueMicrotask(() => {
        const spec = responder(options);
        if (spec.error) {
          req.emit('error', spec.error);
          return;
        }
        const res = new PassThrough();
        res.statusCode = spec.status ?? 200;
        res.headers = spec.headers ?? { 'content-type': 'text/html; charset=utf-8' };
        callback(res);
        if (spec.chunks) {
          for (const chunk of spec.chunks) {
            res.write(chunk);
          }
          res.end();
        } else {
          res.end(spec.body ?? '');
        }
      });
    };
    return req;
  };
}

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

test('isPrivateOrReservedIp blocks private, loopback, metadata, and reserved IPs', () => {
  const blocked = [
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.10',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:10.0.0.5',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'fe80::1%eth0',
    'ff02::1',
    '64:ff9b::127.0.0.1',
    '2002:7f00:0001::',
    'not-an-ip',
  ];
  for (const ip of blocked) {
    assert.equal(isPrivateOrReservedIp(ip), true, `Expected ${ip} to be blocked`);
  }

  const allowed = [
    '93.184.216.34',
    '1.1.1.1',
    '8.8.8.8',
    '172.32.0.1',
    '2606:2800:220:1:248:1893:25c8:1946',
  ];
  for (const ip of allowed) {
    assert.equal(isPrivateOrReservedIp(ip), false, `Expected ${ip} to be allowed`);
  }
});

test('isBlockedHostname blocks local and internal hostnames', () => {
  assert.equal(isBlockedHostname('localhost'), true);
  assert.equal(isBlockedHostname('api.localhost'), true);
  assert.equal(isBlockedHostname('printer.local'), true);
  assert.equal(isBlockedHostname('metadata.google.internal'), true);
  assert.equal(isBlockedHostname('intranet'), true);
  assert.equal(isBlockedHostname('vite.dev'), false);
  assert.equal(isBlockedHostname('docs.example.co.uk'), false);
});

test('validateSafeUrl rejects unsafe protocols, credentials, and loopback hosts', () => {
  assert.throws(() => validateSafeUrl(''), { code: 'INVALID_URL' });
  assert.throws(() => validateSafeUrl('ftp://example.com'), { code: 'UNSUPPORTED_PROTOCOL' });
  assert.throws(() => validateSafeUrl('file:///etc/passwd'), { code: 'UNSUPPORTED_PROTOCOL' });
  assert.throws(() => validateSafeUrl('javascript:alert(1)'), { code: 'UNSUPPORTED_PROTOCOL' });
  assert.throws(() => validateSafeUrl('https://user:pass@example.com'), { code: 'CREDENTIALS_NOT_ALLOWED' });
  assert.throws(() => validateSafeUrl('http://localhost:3000'), { code: 'BLOCKED_ADDRESS' });
  assert.throws(() => validateSafeUrl('http://127.0.0.1/secret'), { code: 'BLOCKED_ADDRESS' });
  assert.throws(() => validateSafeUrl('http://169.254.169.254/latest/meta-data/'), { code: 'BLOCKED_ADDRESS' });
  assert.throws(() => validateSafeUrl('http://[::1]/'), { code: 'BLOCKED_ADDRESS' });

  const ok = validateSafeUrl('https://example.com/docs#section');
  assert.equal(ok.href, 'https://example.com/docs');
});

test('safeFetch blocks DNS responses containing any private IP', async () => {
  await assert.rejects(
    safeFetch('https://dual.example.com/', {
      lookupFn: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.5', family: 4 },
      ],
      requestFn: createMockRequestFn(() => ({ body: 'should not happen' })),
    }),
    (err) => err instanceof SafeFetchError && err.code === 'BLOCKED_ADDRESS'
  );
});

test('safeFetch pins DNS lookup for both single and all:true callers', async () => {
  let seenSingle = null;
  let seenAll = null;

  const result = await safeFetch('https://example.com/', {
    lookupFn: publicLookup,
    requestFn: createMockRequestFn((opts) => {
      opts.lookup('example.com', {}, (_err, address, family) => {
        seenSingle = { address, family };
      });
      opts.lookup('example.com', { all: true }, (_err, records) => {
        seenAll = records;
      });
      return { body: '<html><title>Hi</title></html>' };
    }),
  });

  assert.equal(result.status, 200);
  assert.deepEqual(seenSingle, { address: '93.184.216.34', family: 4 });
  assert.deepEqual(seenAll, [{ address: '93.184.216.34', family: 4 }]);
});

test('safeFetch follows safe redirects, invokes beforeRedirect, and blocks private redirects', async () => {
  const hops = [];
  const res = await safeFetch('https://example.com/start', {
    lookupFn: publicLookup,
    beforeRedirect: (nextUrl) => {
      hops.push(nextUrl.href);
    },
    requestFn: createMockRequestFn((opts) => {
      if (opts.path === '/start') {
        return { status: 302, headers: { location: '/final' } };
      }
      return { status: 200, headers: { 'content-type': 'text/html' }, body: '<h1>Done</h1>' };
    }),
  });

  assert.equal(res.url, 'https://example.com/final');
  assert.deepEqual(hops, ['https://example.com/final']);
  assert.deepEqual(res.redirectChain, ['https://example.com/start']);

  await assert.rejects(
    safeFetch('https://example.com/evil', {
      lookupFn: publicLookup,
      requestFn: createMockRequestFn(() => ({
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      })),
    }),
    { code: 'BLOCKED_ADDRESS' }
  );
});

test('safeFetch enforces maxBytes on plain and gzipped responses and enforces Content-Type', async () => {
  await assert.rejects(
    safeFetch('https://example.com/big', {
      lookupFn: publicLookup,
      maxBytes: 16,
      requestFn: createMockRequestFn(() => ({
        body: 'x'.repeat(64),
      })),
    }),
    { code: 'RESPONSE_TOO_LARGE' }
  );

  const hugeZip = zlib.gzipSync(Buffer.alloc(2048, 'a'));
  await assert.rejects(
    safeFetch('https://example.com/bomb', {
      lookupFn: publicLookup,
      maxBytes: 512,
      requestFn: createMockRequestFn(() => ({
        headers: { 'content-type': 'text/html', 'content-encoding': 'gzip' },
        chunks: [hugeZip],
      })),
    }),
    { code: 'RESPONSE_TOO_LARGE' }
  );

  const smallZip = zlib.gzipSync(Buffer.from('<title>Zipped</title>'));
  const okZip = await safeFetch('https://example.com/zip', {
    lookupFn: publicLookup,
    maxBytes: 1024,
    requestFn: createMockRequestFn(() => ({
      headers: { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip' },
      chunks: [smallZip],
    })),
  });
  assert.equal(okZip.body, '<title>Zipped</title>');

  await assert.rejects(
    safeFetch('https://example.com/file.pdf', {
      lookupFn: publicLookup,
      allowedContentTypes: ['text/html'],
      requestFn: createMockRequestFn(() => ({
        headers: { 'content-type': 'application/pdf' },
        body: '%PDF-1.7',
      })),
    }),
    { code: 'UNSUPPORTED_CONTENT_TYPE' }
  );
});
