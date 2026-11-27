'use strict';

/**
 * NetFix Speed & Route — real measurement engine.
 *
 * Everything on this page is measured against the same origin:
 *   6 × /api/ping (first one discarded), 3 × /api/down, one /api/up,
 *   plus one /api/probe and two client-side reachability checks.
 * There are no scenarios, presets or simulated values.
 */
(() => {
  const ARC_LEN = 524;
  const PING_COUNT = 6;
  const PING_TIMEOUT_MS = 2600;
  const DOWNLOAD_BYTES_PER_STREAM = 20_000_000;
  const DOWNLOAD_STREAMS = 3;
  const DOWNLOAD_TIMEOUT_MS = 45_000;
  const UPLOAD_BYTES = 10 * 1024 * 1024;
  const UPLOAD_TIMEOUT_MS = 60_000;
  const PROBE_TIMEOUT_MS = 12_000;

  const $ = (id) => document.getElementById(id);
  const goBtn = $('goBtn');
  const restartBtn = $('restartBtn');
  const copyBtn = $('copyBtn');
  const liveBox = $('liveBox');
  const livePhase = $('livePhase');
  const liveNum = $('liveNum');
  const arc = $('gaugeArc');
  const verdictText = $('verdictText');
  const valDl = $('valDl');
  const valUl = $('valUl');
  const valPing = $('valPing');
  const valJitter = $('valJitter');
  const metaProvider = $('metaProvider');
  const metaAsn = $('metaAsn');
  const metaIp = $('metaIp');
  const metaNode = $('metaNode');

  const state = {
    running: false,
    meta: null,
    report: '',
    probeHost: document.body.dataset.probeHost || location.hostname,
    routeLines: [],
    last: null,
  };

  arc.style.strokeDasharray = String(ARC_LEN);
  arc.style.strokeDashoffset = String(ARC_LEN);

  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

  function speedToProgress(mbps) {
    if (mbps <= 100) return (mbps / 100) * 0.33;
    if (mbps <= 250) return 0.33 + ((mbps - 100) / 150) * 0.17;
    return Math.min(1, 0.5 + ((mbps - 250) / 750) * 0.5);
  }

  function setGauge(mbps, isUpload = false) {
    const speed = clamp(Number.isFinite(mbps) ? mbps : 0, 0, 1000);
    arc.style.strokeDashoffset = String(ARC_LEN * (1 - speedToProgress(speed)));
    arc.classList.toggle('upload-mode', Boolean(isUpload));
    liveNum.textContent = speed.toFixed(1);
  }

  function setPhase(label, isUpload = false) {
    livePhase.textContent = label;
    livePhase.classList.toggle('ul', Boolean(isUpload));
  }

  function formatSpeed(value) {
    return Number.isFinite(value) ? value.toFixed(1) : '—';
  }

  function formatMs(value) {
    if (!Number.isFinite(value)) return '—';
    return value < 10 ? value.toFixed(1) : String(Math.round(value));
  }

  function setMetric(element, value, isError = false, errorText = 'Ошибка') {
    element.textContent = isError ? errorText : value;
    element.classList.toggle('error', isError);
  }

  function resetMetrics() {
    for (const element of [valDl, valUl, valPing, valJitter]) {
      element.textContent = '—';
      element.classList.remove('error');
    }
  }

  function setHop(index, status, text, title = '') {
    const pill = $(`hop-${index}`);
    const stat = $(`hop-stat-${index}`);
    pill.className = 'step-pill';
    if (status === 'ok') pill.classList.add('ok');
    if (status === 'err') pill.classList.add('err');
    stat.textContent = text;
    if (title) pill.title = title;
    else pill.removeAttribute('title');
  }

  function resetHops() {
    for (let index = 0; index < 4; index += 1) {
      setHop(index, 'waiting', 'Проверка...');
    }
  }

  function setVerdict(text) {
    verdictText.textContent = text;
  }

  function cacheBust() {
    return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  function timeoutController(ms) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    return {
      signal: controller.signal,
      controller,
      clear: () => clearTimeout(timer),
    };
  }

  function describeNetworkError(error, timeoutMs) {
    if (!error) return 'неизвестная ошибка';
    if (error.name === 'AbortError') return `таймаут ${timeoutMs} мс`;
    const message = error.message || '';
    if (
      error.name === 'TypeError' ||
      /failed to fetch|networkerror|load failed/i.test(message)
    ) {
      return 'сеть недоступна';
    }
    return message || 'сетевая ошибка';
  }

  /* ------------------------------------------------------------------ */
  /* Meta: real client / ASN / provider / node                          */
  /* ------------------------------------------------------------------ */

  function renderMeta(meta) {
    const client = (meta && meta.client) || {};
    const server = (meta && meta.server) || {};
    const provider =
      client.provider ||
      (client.asn ? 'не определён' : 'не определён');
    metaProvider.textContent = provider;
    metaProvider.title = client.country ? `Страна: ${client.country}` : '';
    metaAsn.textContent = client.asn || '—';
    metaIp.textContent = client.ip || '—';
    metaNode.textContent = server.name
      ? `${server.name} (${server.port || 443})`
      : 'узел недоступен';
    metaNode.title = server.ip
      ? `IP узла: ${server.ip}:${server.port || 443}`
      : '';
  }

  function renderMetaError() {
    metaProvider.textContent = 'недоступно';
    metaAsn.textContent = '—';
    metaIp.textContent = '—';
    metaNode.textContent = 'узел недоступен';
    metaNode.removeAttribute('title');
  }

  async function loadMeta() {
    const { signal, clear } = timeoutController(8000);
    try {
      const response = await fetch(`/api/meta?r=${cacheBust()}`, {
        cache: 'no-store',
        signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const meta = await response.json();
      state.meta = meta;
      renderMeta(meta);
      return meta;
    } catch {
      state.meta = null;
      renderMetaError();
      return null;
    } finally {
      clear();
    }
  }

  /* ------------------------------------------------------------------ */
  /* Client-side reachability checks                                    */
  /* ------------------------------------------------------------------ */

  async function clientGatewayCheck() {
    if (navigator.onLine === false) {
      return { ok: false, code: 'offline' };
    }
    const startedAt = performance.now();
    const { signal, clear } = timeoutController(PING_TIMEOUT_MS);
    try {
      const response = await fetch(
        `/api/ping?client=${cacheBust()}`,
        { method: 'GET', cache: 'no-store', signal },
      );
      if (response.status !== 204 && !response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      return { ok: true, ms: performance.now() - startedAt };
    } catch (error) {
      return {
        ok: false,
        code: error && error.name === 'AbortError' ? 'timeout' : 'network',
        message: describeNetworkError(error, PING_TIMEOUT_MS),
      };
    } finally {
      clear();
    }
  }

  async function clientHttpsCheck() {
    if (navigator.onLine === false) {
      return { ok: false, code: 'offline' };
    }
    const startedAt = performance.now();
    const { signal, clear } = timeoutController(PING_TIMEOUT_MS);
    try {
      const response = await fetch(`/favicon.svg?probe=${cacheBust()}`, {
        method: 'GET',
        cache: 'no-store',
        signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      await response.arrayBuffer();
      return { ok: true, ms: performance.now() - startedAt };
    } catch (error) {
      return {
        ok: false,
        code: error && error.name === 'AbortError' ? 'timeout' : 'network',
        message: describeNetworkError(error, PING_TIMEOUT_MS),
      };
    } finally {
      clear();
    }
  }

  async function fetchProbe(host) {
    const { signal, clear } = timeoutController(PROBE_TIMEOUT_MS);
    try {
      const response = await fetch(
        `/api/probe?host=${encodeURIComponent(host)}&r=${cacheBust()}`,
        { cache: 'no-store', signal },
      );
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        return {
          ok: false,
          requestError:
            (data && data.message) || `сервис вернул HTTP ${response.status}`,
        };
      }
      return data || { ok: false, requestError: 'пустой ответ сервиса' };
    } catch (error) {
      return {
        ok: false,
        requestError: describeNetworkError(error, PROBE_TIMEOUT_MS),
      };
    } finally {
      clear();
    }
  }

  /* ------------------------------------------------------------------ */
  /* Ping & jitter                                                       */
  /* ------------------------------------------------------------------ */

  function pingStats(samples) {
    if (!samples.length) return { ping: 0, jitter: 0 };
    const ping = Math.min(...samples);
    const differences = [];
    for (let index = 1; index < samples.length; index += 1) {
      differences.push(Math.abs(samples[index] - samples[index - 1]));
    }
    const jitter = differences.length
      ? differences.reduce((sum, value) => sum + value, 0) / differences.length
      : 0;
    return { ping, jitter };
  }

  async function measurePing(onProgress) {
    const samples = [];
    for (let index = 0; index < PING_COUNT; index += 1) {
      const startedAt = performance.now();
      const { signal, clear } = timeoutController(PING_TIMEOUT_MS);
      let response;
      try {
        response = await fetch(
          `/api/ping?seq=${index}&r=${cacheBust()}`,
          { method: 'GET', cache: 'no-store', signal },
        );
      } catch (error) {
        clear();
        if (!samples.length) {
          throw new Error(describeNetworkError(error, PING_TIMEOUT_MS));
        }
        break;
      }
      clear();
      if (response.status !== 204 && !response.ok) {
        if (!samples.length) throw new Error(`HTTP ${response.status}`);
        break;
      }
      samples.push(performance.now() - startedAt);
      if (index > 0) {
        const stats = pingStats(samples.slice(1));
        onProgress(stats);
      }
    }

    const valid = samples.slice(1);
    if (valid.length < 2) {
      throw new Error('сервер не ответил на серию ping-запросов');
    }
    return { ...pingStats(valid), samples };
  }

  /* ------------------------------------------------------------------ */
  /* Download                                                            */
  /* ------------------------------------------------------------------ */

  async function measureDownload(onProgress) {
    const controller = new AbortController();
    const killer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
    const startedAt = performance.now();
    let totalBytes = 0;
    let lastPaint = 0;
    let lastSampleAt = startedAt;
    let lastSampleBytes = 0;
    let smoothed = 0;

    const update = () => {
      const now = performance.now();
      if (now - lastPaint < 80) return;
      lastPaint = now;
      const seconds = (now - lastSampleAt) / 1000;
      if (seconds > 0.12) {
        const instant = ((totalBytes - lastSampleBytes) * 8) / 1e6 / seconds;
        smoothed = smoothed ? smoothed * 0.6 + instant * 0.4 : instant;
        lastSampleAt = now;
        lastSampleBytes = totalBytes;
      }
      onProgress(clamp(smoothed, 0, 1000));
    };

    const timer = setInterval(update, 80);
    const urls = Array.from(
      { length: DOWNLOAD_STREAMS },
      () =>
        `/api/down?bytes=${DOWNLOAD_BYTES_PER_STREAM}&r=${cacheBust()}`,
    );

    try {
      await Promise.all(
        urls.map(async (url) => {
          const response = await fetch(url, {
            cache: 'no-store',
            signal: controller.signal,
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          if (!response.body) throw new Error('потоковый ответ не поддерживается');
          const reader = response.body.getReader();
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              totalBytes += value.byteLength;
              update();
            }
          } finally {
            // Close the body stream explicitly; otherwise Chromium reports a
            // fully-read fetch stream as net::ERR_ABORTED in DevTools.
            await reader.cancel().catch(() => {});
          }
        }),
      );
    } catch (error) {
      controller.abort();
      throw error;
    } finally {
      clearInterval(timer);
      clearTimeout(killer);
    }

    const seconds = (performance.now() - startedAt) / 1000;
    if (totalBytes <= 0 || seconds <= 0) {
      throw new Error('получено 0 байт');
    }
    const mbps = (totalBytes * 8) / 1e6 / seconds;
    onProgress(clamp(mbps, 0, 1000));
    return { mbps, bytes: totalBytes, seconds };
  }

  /* ------------------------------------------------------------------ */
  /* Upload                                                              */
  /* ------------------------------------------------------------------ */

  function makeUploadBlob() {
    const chunk = new Uint8Array(64 * 1024);
    const parts = [];
    let remaining = UPLOAD_BYTES;
    while (remaining > 0) {
      const size = Math.min(chunk.length, remaining);
      if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
        window.crypto.getRandomValues(chunk);
      } else {
        for (let index = 0; index < chunk.length; index += 1) {
          chunk[index] = Math.floor(Math.random() * 256);
        }
      }
      parts.push(chunk.slice(0, size));
      remaining -= size;
    }
    return new Blob(parts, { type: 'application/octet-stream' });
  }

  function uploadBlob(blob, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const startedAt = performance.now();
      let lastPaint = 0;

      xhr.open('POST', `/api/up?r=${cacheBust()}`, true);
      xhr.timeout = UPLOAD_TIMEOUT_MS;

      xhr.upload.onprogress = (event) => {
        if (!event.lengthComputable) return;
        const now = performance.now();
        if (now - lastPaint < 80) return;
        lastPaint = now;
        const seconds = (now - startedAt) / 1000;
        if (seconds <= 0) return;
        onProgress(clamp((event.loaded * 8) / 1e6 / seconds, 0, 1000));
      };

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          const seconds = (performance.now() - startedAt) / 1000;
          if (seconds <= 0) {
            reject(new Error('не удалось измерить время загрузки'));
            return;
          }
          const mbps = (blob.size * 8) / 1e6 / seconds;
          onProgress(clamp(mbps, 0, 1000));
          resolve({ mbps, bytes: blob.size, seconds });
          return;
        }
        let message = `HTTP ${xhr.status}`;
        try {
          const body = JSON.parse(xhr.responseText);
          if (body && body.message) message = body.message;
        } catch {
          /* keep the HTTP status */
        }
        reject(new Error(message));
      };

      xhr.onerror = () => reject(new Error('сетевая ошибка при отправке'));
      xhr.ontimeout = () =>
        reject(new Error(`таймаут ${UPLOAD_TIMEOUT_MS / 1000} с`));
      xhr.onabort = () => reject(new Error('загрузка прервана'));

      xhr.send(blob);
    });
  }

  /* ------------------------------------------------------------------ */
  /* Route rendering & verdict                                           */
  /* ------------------------------------------------------------------ */

  function hopText(ok, value, failure) {
    return ok ? value : failure;
  }

  function renderRoute(last) {
    const { gateway, https, probe } = last;
    const lines = [];

    if (!gateway || !gateway.ok) {
      const failure =
        gateway && gateway.code === 'offline'
          ? 'Нет сети'
          : gateway && gateway.code === 'timeout'
            ? 'Таймаут 2600 мс'
            : 'Ошибка сети';
      setHop(0, 'err', failure);
      lines.push(`Шлюз — ${failure}`);
    } else {
      const text = `OK · ${formatMs(gateway.ms)} мс`;
      setHop(0, 'ok', text, 'Клиентский запрос /api/ping прошёл');
      lines.push(`Шлюз — ${text}`);
    }

    if (!probe || probe.requestError) {
      const failure = 'Сервис недоступен';
      setHop(1, 'err', failure, (probe && probe.requestError) || '');
      setHop(2, 'err', failure);
      setHop(3, 'err', failure);
      lines.push(`DNS — ${failure}`, `TCP :443 — ${failure}`, `TLS / HTTPS — ${failure}`);
      return { lines, failure: 'сервис диагностики недоступен' };
    }

    const dns = probe.dns || {};
    if (dns.ok) {
      const text = `OK · ${formatMs(dns.ms)} мс`;
      const addresses = (dns.addresses || [])
        .map((item) => item.address)
        .join(', ');
      setHop(1, 'ok', text, addresses ? `Адреса: ${addresses}` : '');
      lines.push(`DNS — ${text}${addresses ? ` (${addresses})` : ''}`);
    } else {
      const failure =
        dns.code === 'DNS_TIMEOUT'
          ? 'Таймаут 2600 мс'
          : dns.code === 'DNS_NXDOMAIN'
            ? 'NXDOMAIN'
            : dns.code === 'DNS_UNAVAILABLE'
              ? 'DNS недоступен'
              : 'Сбой DNS';
      setHop(1, 'err', failure, dns.code || '');
      lines.push(`DNS — ${failure}`);
    }

    const tcp = probe.tcp || {};
    if (!dns.ok) {
      setHop(2, 'err', 'Пропуск');
      lines.push('TCP :443 — пропуск (нет DNS)');
    } else if (tcp.ok) {
      const text = `OK · ${formatMs(tcp.ms)} мс`;
      setHop(2, 'ok', text, `Подключение к ${probe.host}:443`);
      lines.push(`TCP :443 — ${text}`);
    } else {
      const failure =
        tcp.code === 'TCP_TIMEOUT'
          ? 'Таймаут 2600 мс'
          : tcp.code === 'TCP_REFUSED'
            ? 'Порт закрыт'
            : tcp.code === 'TCP_RESET'
              ? 'Сброс TCP'
              : tcp.code === 'TCP_UNREACHABLE'
                ? 'Недоступен'
                : 'Ошибка TCP';
      setHop(2, 'err', failure, tcp.code || '');
      lines.push(`TCP :443 — ${failure}`);
    }

    const tlsResult = probe.tls || {};
    if (!tcp.ok) {
      setHop(3, 'err', 'Пропуск');
      lines.push('TLS / HTTPS — пропуск (нет TCP)');
    } else if (tlsResult.ok) {
      const status = `HTTP ${tlsResult.status}${tlsResult.statusText ? ` ${tlsResult.statusText}` : ''}`;
      const text = `${status} · ${formatMs(tlsResult.handshakeMs)} мс`;
      if (https && !https.ok) {
        const failure =
          https.code === 'timeout'
            ? 'Клиент: таймаут 2600 мс'
            : 'Клиент: ошибка HTTPS';
        setHop(3, 'err', failure, tlsResult.warning || '');
        lines.push(`TLS / HTTPS — ${failure}; серверная проверка: ${status}`);
      } else {
        setHop(3, 'ok', text, tlsResult.warning || `SNI: ${probe.host}`);
        lines.push(`TLS / HTTPS — ${text}${tlsResult.warning ? ` (${tlsResult.warning})` : ''}`);
      }
    } else {
      let failure = 'TLS-сбой';
      if (tlsResult.code === 'TLS_TIMEOUT') failure = 'Таймаут 2600 мс';
      else if (tlsResult.code === 'HTTP_TIMEOUT') failure = 'Нет HTTP-ответа';
      else if (String(tlsResult.code || '').startsWith('TLS_CERT_')) {
        failure = 'Ошибка сертификата';
      } else if (tlsResult.code === 'TLS_RESET') failure = 'TLS Reset';
      else if (String(tlsResult.code || '').startsWith('HTTP_')) {
        failure = 'Ошибка HTTP';
      }
      setHop(3, 'err', failure, tlsResult.code || '');
      lines.push(`TLS / HTTPS — ${failure}`);
    }

    return { lines };
  }

  function buildVerdict(last) {
    if (last.offline) {
      return 'Нет подключения к сети: браузер сообщает offline. Проверьте Wi-Fi или мобильный интернет и повторите замер.';
    }

    const issues = [];
    if (!last.gateway || !last.gateway.ok) {
      issues.push(
        last.gateway && last.gateway.code === 'offline'
          ? 'клиент offline'
          : last.gateway && last.gateway.code === 'timeout'
            ? 'клиент не получил ответ за 2600 мс'
            : 'клиент не смог связаться с узлом',
      );
    }
    if (!last.probe || last.probe.requestError) {
      issues.push('серверная диагностика маршрута недоступна');
    } else if (!last.probe.dns || !last.probe.dns.ok) {
      issues.push(`DNS не разрешает ${state.probeHost}`);
    } else if (!last.probe.tcp || !last.probe.tcp.ok) {
      issues.push('TCP-порт 443 недоступен');
    } else if (!last.probe.tls || !last.probe.tls.ok) {
      issues.push('TLS/HTTPS-соединение не установлено');
    } else if (last.https && !last.https.ok) {
      issues.push('HTTPS-запрос из браузера не прошёл');
    }
    if (last.pingError) issues.push(`ping не измерился (${last.pingError})`);
    if (last.downloadError) {
      issues.push(`скачивание не измерилось (${last.downloadError})`);
    }
    if (last.uploadError) {
      issues.push(`загрузка не измерилась (${last.uploadError})`);
    }

    if (issues.length) {
      return `Есть проблемы: ${issues.join('; ')}. Повторите замер через несколько секунд.`;
    }

    const down = last.download ? last.download.mbps : null;
    const up = last.upload ? last.upload.mbps : null;
    const ping = last.ping ? last.ping.ping : null;
    const jitter = last.ping ? last.ping.jitter : null;
    const speedNote =
      down !== null && down < 10
        ? ' Скорость скачивания ниже 10 Мбит/с — возможны ограничение тарифа или перегрузка канала.'
        : down !== null && down < 50
          ? ' Скорость скачивания умеренная — для видео и загрузок может не хватать запаса.'
          : '';

    return `Маршрут чистый: DNS, TCP :443 и TLS/HTTPS доступны. ↓ ${formatSpeed(down)} Мбит/с, ↑ ${formatSpeed(up)} Мбит/с, пинг ${formatMs(ping)} мс, джиттер ${formatMs(jitter)} мс.${speedNote}`;
  }

  function buildReport(last) {
    const now = new Date();
    const stamp = new Intl.DateTimeFormat('ru-RU', {
      dateStyle: 'medium',
      timeStyle: 'medium',
    }).format(now);
    const meta = state.meta;
    const client = (meta && meta.client) || {};
    const server = (meta && meta.server) || {};

    const clientLine = [
      client.ip || 'IP неизвестен',
      client.asn || null,
      client.provider || null,
      client.country || null,
    ]
      .filter(Boolean)
      .join(' · ');
    const nodeLine = server.name
      ? `${server.name}${server.ip ? ` (${server.ip}:${server.port || 443})` : ''}`
      : 'недоступен';

    const lines = [
      'NetFix Speed & Route — https://netfix.lurg.pro/',
      `Дата: ${stamp}`,
      `Клиент: ${clientLine}`,
      `Узел теста: ${nodeLine}`,
      `Скачивание: ${last.download ? `${formatSpeed(last.download.mbps)} Мбит/с` : 'не измерено'}`,
      `Загрузка: ${last.upload ? `${formatSpeed(last.upload.mbps)} Мбит/с` : 'не измерено'}`,
      `Пинг: ${last.ping ? `${formatMs(last.ping.ping)} мс (мин. из ${Math.max(1, last.ping.samples.length - 1)})` : 'не измерен'}`,
      `Джиттер: ${last.ping ? `${formatMs(last.ping.jitter)} мс` : 'не измерен'}`,
      'Маршрут:',
      ...(state.routeLines.length
        ? state.routeLines.map((line, index) => `  ${index + 1}. ${line}`)
        : ['  не проверен']),
      `Вердикт: ${last.verdict || 'замер не завершён'}`,
    ];
    return lines.join('\n');
  }

  /* ------------------------------------------------------------------ */
  /* Clipboard                                                           */
  /* ------------------------------------------------------------------ */

  let copyFeedbackTimer = null;

  function showCopyFeedback(ok) {
    clearTimeout(copyFeedbackTimer);
    copyBtn.classList.toggle('copied', ok);
    copyBtn.classList.toggle('copy-failed', !ok);
    copyBtn.textContent = ok ? 'Скопировано ✓' : 'Не удалось скопировать';
    copyFeedbackTimer = setTimeout(() => {
      copyBtn.textContent = 'Скопировать отчёт';
      copyBtn.classList.remove('copied', 'copy-failed');
    }, 2200);
  }

  async function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        /* fall through to the legacy path */
      }
    }
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.top = '-1000px';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const copied = document.execCommand('copy');
      area.remove();
      return copied;
    } catch {
      return false;
    }
  }

  async function copyReport() {
    if (!state.report) return;
    const ok = await copyText(state.report);
    showCopyFeedback(ok);
  }

  /* ------------------------------------------------------------------ */
  /* Main test                                                           */
  /* ------------------------------------------------------------------ */

  function resetUI() {
    goBtn.classList.add('hidden');
    liveBox.classList.add('active');
    restartBtn.hidden = true;
    copyBtn.disabled = true;
    copyBtn.textContent = 'Скопировать отчёт';
    copyBtn.classList.remove('copied', 'copy-failed');
    resetMetrics();
    resetHops();
    setPhase('PING');
    setGauge(0);
    setVerdict('Проверяем канал и маршрут реальными запросами…');
    state.report = '';
    state.routeLines = [];
  }

  function finishUI() {
    state.running = false;
    goBtn.classList.remove('hidden');
    liveBox.classList.remove('active');
    restartBtn.hidden = false;
    setGauge(0);
    copyBtn.disabled = !state.report;
  }

  function renderOffline(last) {
    last.offline = true;
    setHop(0, 'err', 'Нет сети');
    setHop(1, 'err', 'Нет сети');
    setHop(2, 'err', 'Нет сети');
    setHop(3, 'err', 'Нет сети');
    state.routeLines = [
      'Шлюз — нет сети',
      'DNS — проверка невозможна',
      'TCP :443 — проверка невозможна',
      'TLS / HTTPS — проверка невозможна',
    ];
    last.verdict = buildVerdict(last);
    setVerdict(last.verdict);
    state.report = buildReport(last);
    copyBtn.disabled = false;
  }

  async function runFullTest() {
    if (state.running) return;
    state.running = true;
    resetUI();

    const last = {
      ping: null,
      pingError: '',
      download: null,
      downloadError: '',
      upload: null,
      uploadError: '',
      gateway: null,
      https: null,
      probe: null,
      offline: false,
      verdict: '',
    };
    state.last = last;

    try {
      const metaPromise = state.meta
        ? Promise.resolve(state.meta)
        : loadMeta();

      if (navigator.onLine === false) {
        await metaPromise.catch(() => null);
        renderOffline(last);
        return;
      }

      const probePromise = fetchProbe(state.probeHost);
      const gatewayPromise = clientGatewayCheck();
      const httpsPromise = clientHttpsCheck();

      // Ping & jitter: six sequential requests, the first one is discarded.
      try {
        const ping = await measurePing((stats) => {
          setMetric(valPing, String(Math.round(stats.ping)));
          setMetric(valJitter, formatMs(stats.jitter));
        });
        last.ping = ping;
        setMetric(valPing, String(Math.round(ping.ping)));
        setMetric(valJitter, formatMs(ping.jitter));
      } catch (error) {
        const message = error && error.message ? error.message : 'ошибка';
        last.pingError = message;
        setMetric(valPing, '', true, 'Ошибка');
        setMetric(valJitter, '—');
      }

      // Download: 3 parallel streams of 20,000,000 bytes.
      try {
        setPhase('DOWNLOAD');
        setGauge(0, false);
        const download = await measureDownload((mbps) =>
          setGauge(mbps, false),
        );
        last.download = download;
        setMetric(valDl, formatSpeed(download.mbps));
        setGauge(download.mbps, false);
      } catch (error) {
        const message = describeNetworkError(error, DOWNLOAD_TIMEOUT_MS);
        last.downloadError = message;
        setMetric(valDl, '', true, 'Ошибка');
      }

      // Upload: real 10 MB random Blob, progress-driven white arc.
      try {
        setPhase('UPLOAD', true);
        setGauge(0, true);
        const blob = makeUploadBlob();
        const upload = await uploadBlob(blob, (mbps) => setGauge(mbps, true));
        last.upload = upload;
        setMetric(valUl, formatSpeed(upload.mbps));
        setGauge(upload.mbps, true);
      } catch (error) {
        const message = error && error.message ? error.message : 'ошибка';
        last.uploadError = message;
        setMetric(valUl, '', true, 'Ошибка');
      }

      const [probe, gateway, https] = await Promise.all([
        probePromise,
        gatewayPromise,
        httpsPromise,
      ]);
      last.probe = probe;
      last.gateway = gateway;
      last.https = https;

      await metaPromise.catch(() => null);

      const route = renderRoute(last);
      state.routeLines = route.lines;
      last.verdict = buildVerdict(last);
      setVerdict(last.verdict);
      state.report = buildReport(last);
      copyBtn.disabled = false;
    } catch (error) {
      const message = error && error.message ? error.message : 'неизвестная ошибка';
      last.verdict = `Замер прерван: ${message}. Кнопка GO снова доступна — попробуйте ещё раз.`;
      setVerdict(last.verdict);
      state.report = buildReport(last);
      copyBtn.disabled = false;
    } finally {
      finishUI();
    }
  }

  /* ------------------------------------------------------------------ */
  /* Init                                                                */
  /* ------------------------------------------------------------------ */

  goBtn.addEventListener('click', runFullTest);
  restartBtn.addEventListener('click', runFullTest);
  copyBtn.addEventListener('click', copyReport);

  window.addEventListener('offline', () => {
    if (!state.running) {
      setVerdict('Соединение с сетью потеряно. Проверьте Wi-Fi или мобильный интернет.');
    }
  });

  loadMeta();
})();
