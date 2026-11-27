'use strict';

/**
 * NetFix Speed & Route — real measurement API.
 *
 * Zero external runtime dependencies: only Node.js core modules.  The service
 * is designed to sit behind the Lurg nginx ingress on netfix.lurg.pro and is
 * never exposed directly to the internet.
 */

const http = require('node:http');
const net = require('node:net');
const tls = require('node:tls');
const dns = require('node:dns');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const NODE_NAME = process.env.NODE_NAME || 'lurg-edge-ru1';
const NODE_REGION = process.env.NODE_REGION || 'RU';
const NODE_PUBLIC_IP = process.env.NODE_PUBLIC_IP || '';
const NODE_PORT = Number(process.env.NODE_PORT || 443);

const STAGE_TIMEOUT_MS = 2600;
const DOWNLOAD_MIN_BYTES = 1_000_000;
const DOWNLOAD_MAX_BYTES = 50_000_000;
const DOWNLOAD_DEFAULT_BYTES = 20_000_000;
const UPLOAD_MAX_BYTES = 50_000_000;
const RANDOM_BLOCK = crypto.randomBytes(64 * 1024);

const NO_STORE =
  'no-store, no-cache, must-revalidate, max-age=0, private';
const COMMON_HEADERS = {
  'Cache-Control': NO_STORE,
  Pragma: 'no-cache',
  Expires: '0',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function withTimeout(promise, ms, code) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(Object.assign(new Error(code), { code }));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  if (res.headersSent) return;
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8');
  res.writeHead(statusCode, {
    ...COMMON_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    ...extraHeaders,
  });
  res.end(body);
}

function elapsed(startedAt) {
  return Math.max(0, Math.round(performance.now() - startedAt));
}

function normalizeIp(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let value = raw.trim();
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end > 0) value = value.slice(1, end);
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(value)) {
    value = value.slice(0, value.lastIndexOf(':'));
  }
  if (value.startsWith('::ffff:') && net.isIPv4(value.slice(7))) {
    value = value.slice(7);
  }
  return net.isIP(value) ? value : '';
}

function clientIpFromRequest(req) {
  // nginx always overwrites X-Real-IP with the actual peer address.  The
  // Cloudflare header is accepted afterwards for deployments behind CF, and
  // X-Forwarded-For is only a last-resort fallback because clients can spoof
  // its left-most entry when nginx is not in front.
  const candidates = [
    req.headers['x-real-ip'],
    req.headers['cf-connecting-ip'],
    String(req.headers['x-forwarded-for'] || '').split(',')[0],
    req.socket && req.socket.remoteAddress,
  ];
  for (const candidate of candidates) {
    const ip = normalizeIp(Array.isArray(candidate) ? candidate[0] : candidate);
    if (ip) return ip;
  }
  return '';
}

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  return (
    ((parts[0] << 24) >>> 0) +
    ((parts[1] << 16) >>> 0) +
    ((parts[2] << 8) >>> 0) +
    parts[3]
  ) >>> 0;
}

const BLOCKED_V4 = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
].map(([base, prefix]) => ({
  base: ipv4ToInt(base),
  mask: prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0,
}));

function isBlockedV4(ip) {
  const value = ipv4ToInt(ip);
  return BLOCKED_V4.some(({ base, mask }) => (value & mask) === (base & mask));
}

function ipv6ToBigInt(ip) {
  let address = ip.split('%')[0].toLowerCase();
  const embedded = address.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (embedded) {
    const octets = embedded[1].split('.').map(Number);
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    address = `${address.slice(0, -embedded[1].length)}${high}:${low}`;
  }
  const halves = address.split('::');
  if (halves.length > 2) throw new Error('invalid ipv6');
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = 8 - head.length - tail.length;
  if (fill < 0) throw new Error('invalid ipv6');
  const groups = [...head, ...Array(fill).fill('0'), ...tail];
  if (groups.length !== 8) throw new Error('invalid ipv6');
  return groups.reduce(
    (result, group) => (result << 16n) | BigInt(parseInt(group, 16)),
    0n,
  );
}

const V6_FULL_MASK = (1n << 128n) - 1n;
const BLOCKED_V6 = [
  ['::', 96], // unspecified, loopback, IPv4-compatible
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
  ['2001::', 32], // Teredo
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4
  ['64:ff9b::', 96], // NAT64
].map(([base, prefix]) => ({
  base: ipv6ToBigInt(base),
  mask:
    prefix === 0
      ? 0n
      : V6_FULL_MASK ^ ((1n << BigInt(128 - prefix)) - 1n),
}));

function isBlockedV6(ip) {
  let value;
  try {
    value = ipv6ToBigInt(ip);
  } catch {
    return true;
  }
  // IPv4-mapped addresses must be judged by their embedded IPv4 part.
  if ((value >> 32n) === 0xffffn) {
    const v4 = `${Number((value >> 24n) & 0xffn)}.${Number(
      (value >> 16n) & 0xffn,
    )}.${Number((value >> 8n) & 0xffn)}.${Number(value & 0xffn)}`;
    return isBlockedV4(v4);
  }
  return BLOCKED_V6.some(
    ({ base, mask }) => (value & mask) === (base & mask),
  );
}

/**
 * Returns true when the address must not be contacted by /api/probe.
 * Everything that is not a globally routable unicast address is blocked,
 * including all RFC1918/loopback/link-local/documentation/multicast ranges.
 */
function isBlockedIp(ip) {
  ip = normalizeIp(ip);
  if (!ip) return true;
  if (net.isIPv4(ip)) return isBlockedV4(ip);
  if (net.isIPv6(ip)) return isBlockedV6(ip);
  return true;
}

function validateProbeHost(raw) {
  if (typeof raw !== 'string') return { error: 'host обязателен' };
  let host = raw.trim().toLowerCase();
  if (!host || host.length > 253) {
    return { error: 'Некорректная длина имени хоста' };
  }
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  if (net.isIPv4(host)) return { host };
  // Hostnames only: no scheme, credentials, path, port or wildcards.
  if (
    !/^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(
      host,
    )
  ) {
    return {
      error:
        'Ожидается доменное имя без схемы, порта и пути (например example.com)',
    };
  }
  const blockedSuffixes = [
    'localhost',
    '.localhost',
    '.local',
    '.internal',
    '.home',
    '.lan',
    '.arpa',
    '.test',
    '.invalid',
  ];
  if (blockedSuffixes.some((suffix) => host === suffix || host.endsWith(suffix))) {
    return { error: 'Служебные и локальные домены запрещены' };
  }
  return { host };
}

function mapDnsError(error) {
  if (!error) return 'DNS_ERROR';
  if (error.code === 'DNS_TIMEOUT') return 'DNS_TIMEOUT';
  if (error.code === 'ENOTFOUND' || error.code === 'ENODATA') {
    return 'DNS_NXDOMAIN';
  }
  if (error.code === 'EAI_AGAIN') return 'DNS_UNAVAILABLE';
  return 'DNS_ERROR';
}

function mapTcpError(error) {
  if (!error) return 'TCP_ERROR';
  if (error.code === 'TCP_TIMEOUT') return 'TCP_TIMEOUT';
  if (error.code === 'ECONNREFUSED') return 'TCP_REFUSED';
  if (error.code === 'EHOSTUNREACH' || error.code === 'ENETUNREACH') {
    return 'TCP_UNREACHABLE';
  }
  if (error.code === 'ECONNRESET') return 'TCP_RESET';
  return 'TCP_ERROR';
}

function mapTlsError(error) {
  if (!error) return 'TLS_ERROR';
  const code = String(error.code || '');
  if (code === 'TLS_TIMEOUT') return 'TLS_TIMEOUT';
  if (
    code === 'CERT_HAS_EXPIRED' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    code === 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'
  ) {
    return `TLS_CERT_${code}`;
  }
  if (code === 'ECONNRESET' || code === 'EPIPE') return 'TLS_RESET';
  return 'TLS_ERROR';
}

/* ------------------------------------------------------------------ */
/* ASN / provider lookup (Team Cymru DNS, cached)                      */
/* ------------------------------------------------------------------ */

const asnCache = new Map();
const ASN_TTL_OK = 6 * 60 * 60 * 1000;
const ASN_TTL_FAIL = 60 * 1000;

function reverseIpForDns(ip) {
  if (net.isIPv4(ip)) return ip.split('.').reverse().join('.');
  const expanded = ipv6ToBigInt(ip).toString(16).padStart(32, '0');
  return `${expanded.split('').reverse().join('.')}.ip6.arpa`;
}

function firstTxtValue(records) {
  if (!Array.isArray(records)) return '';
  return records
    .map((chunks) => (Array.isArray(chunks) ? chunks.join('') : String(chunks)))
    .find(Boolean) || '';
}

async function lookupAsn(ip) {
  if (!ip || isBlockedIp(ip)) return { asn: '', provider: '', country: '' };
  const cached = asnCache.get(ip);
  if (cached && cached.expires > Date.now()) return cached.value;

  let value = { asn: '', provider: '', country: '' };
  try {
    const zone = `${reverseIpForDns(ip)}.origin.asn.cymru.com`;
    // Docker's embedded DNS can be slow on the very first TXT lookup after a
    // cold start.  One quick retry keeps /api/meta populated for the first
    // visitor instead of caching an empty provider for a whole minute.
    let records;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        records = await withTimeout(
          dns.promises.resolveTxt(zone),
          2500,
          'ASN_TIMEOUT',
        );
        break;
      } catch (error) {
        if (attempt === 1) throw error;
      }
    }
    const txt = firstTxtValue(records);
    // "15169 | 8.8.8.0/24 | US | arin | 1992-12-01"
    const [asnRaw, prefixRaw, countryRaw] = txt
      .split('|')
      .map((part) => part.trim());
    const asn = (asnRaw.match(/\d+/) || [])[0] || '';
    value = {
      asn: asn ? `AS${asn}` : '',
      provider: '',
      country: countryRaw || '',
      prefix: prefixRaw || '',
    };
    if (asn) {
      try {
        const orgTxt = firstTxtValue(
          await withTimeout(
            dns.promises.resolveTxt(`AS${asn}.asn.cymru.com`),
            2000,
            'ASN_ORG_TIMEOUT',
          ),
        );
        // "15169 | US | arin | 2000-03-30 | GOOGLE, US"
        const parts = orgTxt.split('|').map((part) => part.trim());
        value.provider = parts[4] || '';
        if (!value.country && parts[1]) value.country = parts[1];
      } catch {
        /* ASN is still useful without the organisation name. */
      }
    }
  } catch {
    /* GeoIP is explicitly optional; meta must still respond quickly. */
  }

  asnCache.set(ip, {
    value,
    expires:
      Date.now() +
      (value.asn && value.provider ? ASN_TTL_OK : ASN_TTL_FAIL),
  });
  if (asnCache.size > 5000) {
    const oldest = asnCache.keys().next().value;
    asnCache.delete(oldest);
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* Probe stages                                                        */
/* ------------------------------------------------------------------ */

function tcpConnect(ip, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const startedAt = performance.now();
    const socket = net.connect({ host: ip, port });
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        socket.destroy();
        reject(error);
      } else {
        resolve({ socket, ms: elapsed(startedAt) });
      }
    };
    const timer = setTimeout(
      () => finish(Object.assign(new Error('TCP_TIMEOUT'), { code: 'TCP_TIMEOUT' })),
      timeoutMs,
    );
    socket.once('connect', () => finish(null));
    socket.once('error', (error) => finish(error));
  });
}

function tlsAndHttpCheck(socket, host, timeoutMs) {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    let settled = false;
    let handshakeMs = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        tlsSocket.destroy();
      } catch {
        /* already closed */
      }
      try {
        socket.destroy();
      } catch {
        /* already closed */
      }
      resolve({ ...result, ms: elapsed(startedAt) });
    };

    const timer = setTimeout(
      () =>
        finish({
          ok: false,
          handshakeMs,
          code: handshakeMs === null ? 'TLS_TIMEOUT' : 'HTTP_TIMEOUT',
          message:
            handshakeMs === null
              ? 'TLS-рукопожатие не завершилось за 2600 мс'
              : 'Сервер не вернул HTTP-статус за 2600 мс',
        }),
      timeoutMs,
    );

    let tlsSocket;
    try {
      tlsSocket = tls.connect({
        socket,
        servername: net.isIP(host) ? undefined : host,
        rejectUnauthorized: true,
        ALPNProtocols: ['http/1.1'],
      });
    } catch (error) {
      finish({
        ok: false,
        handshakeMs: null,
        code: mapTlsError(error),
        message: 'Не удалось начать TLS-рукопожатие',
      });
      return;
    }

    tlsSocket.once('secureConnect', () => {
      if (settled) return;
      handshakeMs = elapsed(startedAt);
      let received = '';
      tlsSocket.setEncoding('latin1');
      tlsSocket.on('data', (chunk) => {
        if (settled) return;
        received += chunk;
        const lineEnd = received.indexOf('\r\n');
        if (lineEnd !== -1) {
          const statusLine = received.slice(0, lineEnd);
          const match = /^HTTP\/1\.[01]\s+(\d{3})(?:\s+(.*))?$/.exec(
            statusLine,
          );
          if (!match) {
            finish({
              ok: false,
              handshakeMs,
              code: 'HTTP_INVALID_RESPONSE',
              message: 'Получен некорректный HTTP-ответ',
            });
            return;
          }
          const status = Number(match[1]);
          finish({
            ok: true,
            handshakeMs,
            httpMs: elapsed(startedAt),
            status,
            statusText: (match[2] || '').trim(),
            warning: status >= 500 ? 'Сервер вернул 5xx' : null,
          });
        } else if (received.length > 65536) {
          finish({
            ok: false,
            handshakeMs,
            code: 'HTTP_INVALID_RESPONSE',
            message: 'Заголовки HTTP-ответа превысили 64 КБ',
          });
        }
      });
      tlsSocket.once('error', (error) => {
        finish({
          ok: false,
          handshakeMs,
          code: handshakeMs === null ? mapTlsError(error) : 'HTTP_RESET',
          message:
            handshakeMs === null
              ? 'TLS-рукопожатие прервано'
              : 'Соединение закрыто до получения HTTP-статуса',
        });
      });
      tlsSocket.write(
        `HEAD / HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: NetFix-Probe/1.0 (+https://netfix.lurg.pro)\r\nAccept: */*\r\nConnection: close\r\n\r\n`,
      );
    });

    tlsSocket.once('error', (error) => {
      finish({
        ok: false,
        handshakeMs,
        code: mapTlsError(error),
        message:
          handshakeMs === null
            ? 'TLS-рукопожатие не установлено (возможна фильтрация или проблема сертификата)'
            : 'Ошибка TLS после рукопожатия',
      });
    });
  });
}

async function probeHost(host) {
  const startedAt = performance.now();
  const result = {
    ok: false,
    host,
    ip: '',
    checkedAt: new Date().toISOString(),
    totalMs: 0,
    dns: { ok: false, ms: 0, addresses: [] },
    tcp: { ok: false, ms: 0 },
    tls: { ok: false, ms: 0 },
  };

  const dnsStartedAt = performance.now();
  let addresses;
  try {
    addresses = await withTimeout(
      dns.promises.lookup(host, { all: true, verbatim: true }),
      STAGE_TIMEOUT_MS,
      'DNS_TIMEOUT',
    );
    result.dns.ms = elapsed(dnsStartedAt);
  } catch (error) {
    result.dns = {
      ok: false,
      ms: elapsed(dnsStartedAt),
      addresses: [],
      code: mapDnsError(error),
    };
    result.totalMs = elapsed(startedAt);
    return result;
  }

  if (!addresses.length) {
    result.dns = {
      ok: false,
      ms: elapsed(dnsStartedAt),
      addresses: [],
      code: 'DNS_EMPTY',
    };
    result.totalMs = elapsed(startedAt);
    return result;
  }

  const blockedAddress = addresses.find(({ address }) => isBlockedIp(address));
  if (blockedAddress) {
    const error = new Error('SSRF_BLOCKED');
    error.code = 'SSRF_BLOCKED';
    error.blockedAddress = blockedAddress.address;
    throw error;
  }

  const chosen =
    addresses.find(({ family }) => family === 4) || addresses[0];
  result.ip = chosen.address;
  result.dns = {
    ok: true,
    ms: result.dns.ms,
    addresses: addresses.map(({ address, family }) => ({ address, family })),
  };

  let socket;
  try {
    const tcp = await tcpConnect(chosen.address, 443, STAGE_TIMEOUT_MS);
    socket = tcp.socket;
    result.tcp = { ok: true, ms: tcp.ms };
  } catch (error) {
    result.tcp = {
      ok: false,
      ms: elapsed(startedAt) - result.dns.ms,
      code: mapTcpError(error),
    };
    result.totalMs = elapsed(startedAt);
    return result;
  }

  try {
    const tlsResult = await tlsAndHttpCheck(socket, host, STAGE_TIMEOUT_MS);
    result.tls = tlsResult;
    result.ok = Boolean(tlsResult.ok);
  } catch (error) {
    result.tls = {
      ok: false,
      ms: 0,
      code: 'TLS_ERROR',
      message: 'Не удалось проверить TLS',
    };
  }

  result.totalMs = elapsed(startedAt);
  return result;
}

/* ------------------------------------------------------------------ */
/* Request handlers                                                    */
/* ------------------------------------------------------------------ */

function handlePing(req, res) {
  res.writeHead(204, COMMON_HEADERS);
  res.end();
}

function handleMeta(req, res) {
  void (async () => {
    const clientIp = clientIpFromRequest(req);
    const asnInfo = clientIp ? await lookupAsn(clientIp) : {};
    const country =
      asnInfo.country || String(req.headers['cf-ipcountry'] || '') || '';
    sendJson(res, 200, {
      client: {
        ip: clientIp || null,
        asn: asnInfo.asn || null,
        provider: asnInfo.provider || null,
        country: country || null,
        prefix: asnInfo.prefix || null,
      },
      server: {
        name: NODE_NAME,
        region: NODE_REGION,
        ip: NODE_PUBLIC_IP || null,
        port: NODE_PORT,
      },
      protocol:
        String(req.headers['x-forwarded-proto'] || '').trim() ||
        (req.socket.encrypted ? 'https' : 'http'),
      checkedAt: new Date().toISOString(),
    });
  })().catch(() => {
    sendJson(res, 500, { error: 'meta_failed' });
  });
}

function handleDownload(req, res, url) {
  const raw = url.searchParams.get('bytes');
  let bytes = raw === null ? DOWNLOAD_DEFAULT_BYTES : Number(raw);
  if (!Number.isFinite(bytes) || !Number.isInteger(bytes)) {
    sendJson(res, 400, {
      error: 'invalid_bytes',
      message: 'bytes должен быть целым числом',
    });
    return;
  }
  if (bytes < DOWNLOAD_MIN_BYTES || bytes > DOWNLOAD_MAX_BYTES) {
    sendJson(res, 400, {
      error: 'bytes_out_of_range',
      message: `bytes должен быть в диапазоне ${DOWNLOAD_MIN_BYTES}..${DOWNLOAD_MAX_BYTES}`,
    });
    return;
  }

  res.writeHead(200, {
    ...COMMON_HEADERS,
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(bytes),
    'X-Accel-Buffering': 'no',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  let remaining = bytes;
  let closed = false;
  res.on('close', () => {
    closed = true;
  });

  const pump = () => {
    if (closed) return;
    while (remaining > 0) {
      const size = Math.min(remaining, RANDOM_BLOCK.length);
      remaining -= size;
      const canContinue = res.write(RANDOM_BLOCK.subarray(0, size));
      if (!canContinue) {
        res.once('drain', pump);
        return;
      }
    }
    res.end();
  };
  pump();
}

function handleUpload(req, res) {
  const declared = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(declared) && declared > UPLOAD_MAX_BYTES) {
    sendJson(res, 413, {
      error: 'payload_too_large',
      message: `Максимальный размер загрузки — ${UPLOAD_MAX_BYTES} байт`,
      maxBytes: UPLOAD_MAX_BYTES,
    });
    req.resume();
    return;
  }

  const startedAt = performance.now();
  let received = 0;
  let rejected = false;

  req.on('data', (chunk) => {
    received += chunk.length;
    if (received > UPLOAD_MAX_BYTES && !rejected) {
      rejected = true;
      sendJson(res, 413, {
        error: 'payload_too_large',
        message: `Максимальный размер загрузки — ${UPLOAD_MAX_BYTES} байт`,
        maxBytes: UPLOAD_MAX_BYTES,
      });
      req.destroy();
    }
  });
  req.on('end', () => {
    if (rejected) return;
    sendJson(res, 200, {
      ok: true,
      receivedBytes: received,
      serverMs: elapsed(startedAt),
    });
  });
  req.on('error', () => {
    if (rejected) return;
    rejected = true;
    sendJson(res, 400, { error: 'upload_aborted' });
  });
}

async function handleProbe(req, res, url) {
  const validation = validateProbeHost(url.searchParams.get('host') || '');
  if (validation.error) {
    sendJson(res, 400, {
      ok: false,
      error: 'invalid_host',
      message: validation.error,
    });
    return;
  }
  try {
    const result = await probeHost(validation.host);
    sendJson(res, 200, result);
  } catch (error) {
    if (error.code === 'SSRF_BLOCKED') {
      sendJson(res, 400, {
        ok: false,
        error: 'blocked_host',
        message:
          'Домен резолвится в приватный или служебный адрес — проверка запрещена',
      });
      return;
    }
    sendJson(res, 502, {
      ok: false,
      error: 'probe_failed',
      message: 'Внутренняя ошибка проверки маршрута',
    });
  }
}

/* ------------------------------------------------------------------ */
/* HTTP server                                                         */
/* ------------------------------------------------------------------ */

const server = http.createServer((req, res) => {
  const startedAt = performance.now();
  const url = new URL(req.url || '/', 'http://netfix.local');
  const path = url.pathname;
  const method = req.method || 'GET';

  res.on('finish', () => {
    if (path.startsWith('/api/')) {
      console.log(
        JSON.stringify({
          t: new Date().toISOString(),
          method,
          path,
          status: res.statusCode,
          ms: elapsed(startedAt),
          ip: clientIpFromRequest(req),
        }),
      );
    }
  });

  try {
    if (path === '/api/health') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'method_not_allowed' });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        service: 'netfix-speed-api',
        node: NODE_NAME,
        uptimeSec: Math.round(process.uptime()),
      });
      return;
    }

    if (path === '/api/meta') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'method_not_allowed' });
        return;
      }
      if (method === 'HEAD') {
        res.writeHead(200, {
          ...COMMON_HEADERS,
          'Content-Type': 'application/json; charset=utf-8',
        });
        res.end();
        return;
      }
      handleMeta(req, res);
      return;
    }

    if (path === '/api/ping') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'method_not_allowed' });
        return;
      }
      handlePing(req, res);
      return;
    }

    if (path === '/api/down') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'method_not_allowed' });
        return;
      }
      handleDownload(req, res, url);
      return;
    }

    if (path === '/api/up') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'method_not_allowed' });
        return;
      }
      handleUpload(req, res);
      return;
    }

    if (path === '/api/probe') {
      if (method !== 'GET') {
        sendJson(res, 405, { error: 'method_not_allowed' });
        return;
      }
      handleProbe(req, res, url).catch(() => {
        sendJson(res, 502, { ok: false, error: 'probe_failed' });
      });
      return;
    }

    if (path === '/api' || path === '/api/') {
      sendJson(res, 200, {
        service: 'netfix-speed-api',
        endpoints: ['/api/meta', '/api/ping', '/api/down', '/api/up', '/api/probe'],
      });
      return;
    }

    sendJson(res, 404, { error: 'not_found' });
  } catch {
    sendJson(res, 500, { error: 'internal_error' });
  }
});

server.requestTimeout = 120_000;
server.headersTimeout = 30_000;
server.keepAliveTimeout = 65_000;
server.timeout = 0;

server.on('clientError', (error, socket) => {
  if (socket.writable) {
    socket.end('HTTP/1.1 400 Bad Request\r\nCache-Control: no-store\r\n\r\n');
  }
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(
      `netfix-speed-api listening on ${HOST}:${PORT} as ${NODE_NAME}`,
    );
  });

  const shutdown = (signal) => {
    console.log(`received ${signal}, shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = {
  server,
  probeHost,
  isBlockedIp,
  validateProbeHost,
  normalizeIp,
};
