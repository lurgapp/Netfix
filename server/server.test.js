'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {
  server,
  isBlockedIp,
  validateProbeHost,
  normalizeIp,
} = require('./server');

let baseUrl;

before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

test('SSRF guard blocks private, loopback, link-local and IPv6 ranges', () => {
  for (const ip of [
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    'fc00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    'not-an-ip',
  ]) {
    assert.equal(isBlockedIp(ip), true, `${ip} must be blocked`);
  }
  for (const ip of ['8.8.8.8', '89.125.56.225', '2606:4700:4700::1111']) {
    assert.equal(isBlockedIp(ip), false, `${ip} must be public`);
  }
});

test('host validation rejects schemes, ports, local names and bad input', () => {
  assert.equal(validateProbeHost('netfix.lurg.pro').host, 'netfix.lurg.pro');
  assert.equal(validateProbeHost('Example.COM').host, 'example.com');
  assert.equal(validateProbeHost('1.1.1.1').host, '1.1.1.1');
  for (const value of [
    'http://example.com',
    'example.com:443',
    'example.com/path',
    'localhost',
    'router.local',
    '*.example.com',
    '',
  ]) {
    assert.ok(validateProbeHost(value).error, `${value} must be rejected`);
  }
});

test('normalizeIp handles proxy formats and IPv4-mapped addresses', () => {
  assert.equal(normalizeIp('127.0.0.1'), '127.0.0.1');
  assert.equal(normalizeIp('::ffff:127.0.0.1'), '127.0.0.1');
  assert.equal(normalizeIp('[2001:db8::1]'), '2001:db8::1');
  assert.equal(normalizeIp('8.8.8.8:1234'), '8.8.8.8');
});

test('GET /api/meta returns real request data and node identity', async () => {
  const response = await fetch(`${baseUrl}/api/meta`, {
    headers: { 'X-Real-IP': '10.1.2.3' },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  const body = await response.json();
  assert.equal(body.client.ip, '10.1.2.3');
  assert.equal(body.server.name, 'lurg-edge-ru1');
  assert.equal(body.server.port, 443);
  assert.ok(body.checkedAt);
});

test('GET and HEAD /api/ping return 204 with no body', async () => {
  for (const method of ['GET', 'HEAD']) {
    const response = await fetch(`${baseUrl}/api/ping`, { method });
    assert.equal(response.status, 204);
    assert.equal((await response.arrayBuffer()).byteLength, 0);
    assert.match(response.headers.get('cache-control'), /no-store/);
  }
});

test('GET /api/down streams the requested size without caching', async () => {
  const response = await fetch(`${baseUrl}/api/down?bytes=1000000`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/octet-stream');
  assert.equal(response.headers.get('content-length'), '1000000');
  assert.match(response.headers.get('cache-control'), /no-store/);
  const body = await response.arrayBuffer();
  assert.equal(body.byteLength, 1_000_000);
});

test('GET /api/down rejects sizes outside 1..50 MB', async () => {
  for (const bytes of ['999999', '50000001', 'abc', '1.5']) {
    const response = await fetch(`${baseUrl}/api/down?bytes=${bytes}`);
    assert.equal(response.status, 400, `bytes=${bytes}`);
  }
});

test('POST /api/up consumes the body and reports real byte count', async () => {
  const payload = new Uint8Array(2_000_000);
  const response = await fetch(`${baseUrl}/api/up`, {
    method: 'POST',
    body: payload,
    headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.receivedBytes, 2_000_000);
});

test('POST /api/up rejects a declared body over 50 MB', async () => {
  const status = await new Promise((resolve, reject) => {
    const request = http.request(
      `${baseUrl}/api/up`,
      {
        method: 'POST',
        headers: { 'Content-Length': String(50_000_001) },
      },
      (response) => {
        response.resume();
        response.on('end', () => resolve(response.statusCode));
      },
    );
    request.on('error', reject);
    request.end();
  });
  assert.equal(status, 413);
});

test('/api/probe rejects private targets and malformed hosts', async () => {
  for (const host of ['127.0.0.1', 'localhost', 'http://example.com', '10.0.0.1']) {
    const response = await fetch(
      `${baseUrl}/api/probe?host=${encodeURIComponent(host)}`,
    );
    assert.equal(response.status, 400, host);
    const body = await response.json();
    assert.equal(body.ok, false);
  }
});
