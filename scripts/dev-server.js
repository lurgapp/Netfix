'use strict';

/**
 * Small local preview server: serves ./site and proxies /api/* to the Node API.
 * Usage:
 *   npm run dev:api   # API on 8080
 *   npm run dev       # this server on http://127.0.0.1:8081
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', 'site');
const PORT = Number(process.env.DEV_PORT || 8081);
const HOST = process.env.DEV_HOST || '127.0.0.1';
const API_PORT = Number(process.env.API_PORT || 8080);
const API_HOST = process.env.API_HOST || '127.0.0.1';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'text/xml; charset=utf-8',
  '.apk': 'application/vnd.android.package-archive',
  '.pem': 'application/x-pem-file',
};

function proxyApi(req, res) {
  const upstream = http.request(
    {
      host: API_HOST,
      port: API_PORT,
      path: req.url,
      method: req.method,
      headers: { ...req.headers, host: `${API_HOST}:${API_PORT}` },
    },
    (response) => {
      res.writeHead(response.statusCode || 502, response.headers);
      response.pipe(res);
    },
  );
  upstream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
    }
    res.end(JSON.stringify({ error: 'api_unreachable' }));
  });
  req.pipe(upstream);
}

function resolveStatic(urlPath) {
  let pathname;
  try {
    pathname = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (pathname === '/') pathname = '/index.html';
  else if (pathname === '/about') pathname = '/about/index.html';
  else if (pathname.endsWith('/')) pathname += 'index.html';

  const file = path.resolve(ROOT, `.${pathname}`);
  if (file !== ROOT && !file.startsWith(`${ROOT}${path.sep}`)) return null;
  try {
    if (fs.statSync(file).isDirectory()) return null;
    if (!fs.statSync(file).isFile()) return null;
  } catch {
    return null;
  }
  return file;
}

const server = http.createServer((req, res) => {
  if ((req.url || '').startsWith('/api/')) {
    proxyApi(req, res);
    return;
  }

  const file = resolveStatic((req.url || '/').split('?')[0]);
  if (!file) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }

  const stat = fs.statSync(file);
  res.writeHead(200, {
    'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': 'no-store',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(file).pipe(res);
});

server.listen(PORT, HOST, () => {
  console.log(`NetFix preview: http://${HOST}:${PORT}/ (API → ${API_HOST}:${API_PORT})`);
});
