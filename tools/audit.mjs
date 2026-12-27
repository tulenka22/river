#!/usr/bin/env node
// Аудит вёрстки макетов через headless Chromium и CDP.
// Зависимостей нет: только встроенные модули Node и глобальные fetch/WebSocket.

import fs from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';

const CHROMIUM = '/usr/bin/chromium';
const DEFAULT_OUT = '/home/tushenks/riverword-redesign/screens';
const DEFAULT_WIDTHS = [360, 390, 768, 1024, 1440];
const DEFAULT_SHOTS = [1440, 390];
const VIEWPORT_HEIGHT = 900;
const MAX_SHOT_HEIGHT = 12000;
const SETTLE_MS = 400;
const ASSET_WAIT_MS = 10000;
const SHOT_TIMEOUT_MS = 90000;
const SCROLL_STEP_RATIO = 0.8;
const SCROLL_STEP_PAUSE_MS = 150;
const SCROLL_MAX_STEPS = 60;
const SCROLL_TO_TOP_EXPRESSION = "window.scrollTo({ top: 0, left: 0, behavior: 'instant' }); true";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round1 = (n) => Math.round(Number(n) * 10) / 10;

function usage() {
  return `Использование:
  node /home/tushenks/riverword-redesign/tools/audit.mjs <url|file> [опции]

Аргументы:
  <url|file>        http(s) URL или путь к локальному HTML-файлу

Опции:
  --name NAME       Имя для файлов {NAME}-{width}.png и {NAME}-report.json
                    (по умолчанию: имя HTML-файла без расширения или hostname)
  --out DIR         Папка для скриншотов и отчёта
                    (по умолчанию: ${DEFAULT_OUT})
  --widths LIST     Ширины для аудита через запятую
                    (по умолчанию: ${DEFAULT_WIDTHS.join(',')})
  --shots LIST      Ширины для полных скриншотов через запятую
                    (по умолчанию: ${DEFAULT_SHOTS.join(',')}; пусто — без скриншотов)
  --scroll          Перед скриншотами прокрутить страницу до низа, чтобы
                    загрузились lazy-изображения ниже первого экрана
  -h, --help        Показать эту справку

Код возврата: 0 — проблем не найдено, 1 — есть проблемы или ошибка запуска,
2 — неверные аргументы.`;
}

function sanitizeName(raw) {
  const name = String(raw).trim().replace(/[\\/]+/g, '-').replace(/\0/g, '');
  if (!name || name === '.' || name === '..') throw new Error('пустое или недопустимое имя');
  return name;
}

function parseWidthList(value, flag, { allowEmpty = false } = {}) {
  const parts = String(value).split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) {
    if (allowEmpty) return [];
    throw new Error(`${flag}: нужен непустой список ширин`);
  }
  const widths = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) throw new Error(`${flag}: «${part}» — не целое число`);
    const n = Number(part);
    if (!Number.isSafeInteger(n) || n < 1 || n > 20000) {
      throw new Error(`${flag}: ширина ${part} вне диапазона 1–20000`);
    }
    if (!widths.includes(n)) widths.push(n);
  }
  return widths;
}

function parseCli(argv) {
  const opts = {
    input: null,
    name: null,
    out: DEFAULT_OUT,
    widths: DEFAULT_WIDTHS.slice(),
    shots: DEFAULT_SHOTS.slice(),
    scroll: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      for (const rest of argv.slice(i + 1)) {
        if (opts.input !== null) throw new Error(`лишний аргумент: ${rest}`);
        opts.input = rest;
      }
      break;
    }
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    if (arg === '--scroll') {
      opts.scroll = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const flag = eq >= 0 ? arg.slice(0, eq) : arg;
      let value;
      if (eq >= 0) {
        value = arg.slice(eq + 1);
      } else {
        if (i + 1 >= argv.length) throw new Error(`флаг ${flag} требует значения`);
        value = argv[++i];
      }
      switch (flag) {
        case '--name':
          try {
            opts.name = sanitizeName(value);
          } catch (err) {
            throw new Error(`--name: ${err.message}`);
          }
          break;
        case '--out':
          if (!String(value).trim()) throw new Error('--out: пустой путь');
          opts.out = value;
          break;
        case '--widths':
          opts.widths = parseWidthList(value, '--widths');
          break;
        case '--shots':
          opts.shots = parseWidthList(value, '--shots', { allowEmpty: true });
          break;
        default:
          throw new Error(`неизвестный флаг: ${flag}`);
      }
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') throw new Error(`неизвестный флаг: ${arg}`);
    if (opts.input !== null) throw new Error(`лишний аргумент: ${arg}`);
    opts.input = arg;
  }

  if (opts.help) return opts;
  if (opts.input === null) throw new Error('не указан <url|file>');
  opts.out = path.resolve(opts.out);
  return opts;
}

function ensureLocalFile(absPath) {
  let stat;
  try {
    stat = fs.statSync(absPath);
  } catch {
    throw new Error(`файл не найден: ${absPath}`);
  }
  if (!stat.isFile()) throw new Error(`это не файл: ${absPath}`);
}

function resolveTarget(input, explicitName) {
  let targetUrl;
  let defaultName;

  if (/^https?:\/\//i.test(input)) {
    let parsed;
    try {
      parsed = new URL(input);
    } catch {
      throw new Error(`некорректный URL: ${input}`);
    }
    targetUrl = parsed.href;
    defaultName = parsed.hostname || 'page';
  } else if (/^file:\/\//i.test(input)) {
    let parsed;
    let filePath;
    try {
      parsed = new URL(input);
      filePath = fileURLToPath(parsed);
    } catch {
      throw new Error(`некорректный file URL: ${input}`);
    }
    ensureLocalFile(filePath);
    targetUrl = parsed.href;
    defaultName = path.parse(filePath).name || path.basename(filePath);
  } else {
    const absPath = path.resolve(input);
    ensureLocalFile(absPath);
    targetUrl = pathToFileURL(absPath).href;
    defaultName = path.parse(absPath).name || path.basename(absPath);
  }

  let name;
  try {
    name = sanitizeName(explicitName ?? defaultName ?? 'page');
  } catch (err) {
    throw new Error(`имя файла: ${err.message}`);
  }
  return { targetUrl, name };
}

// ---------------------------------------------------------------------------
// Минимальный CDP-клиент поверх глобального WebSocket
// ---------------------------------------------------------------------------

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
    this.onceWaiters = new Set();
    this.closed = false;
    this._onMessage = (event) => this._handleMessage(event);
    this._onClose = () => this._handleClose();
    ws.addEventListener('message', this._onMessage);
    ws.addEventListener('close', this._onClose);
  }

  _handleMessage(event) {
    let message;
    try {
      const raw = typeof event.data === 'string'
        ? event.data
        : Buffer.from(event.data).toString('utf8');
      message = JSON.parse(raw);
    } catch {
      return;
    }

    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        const err = new Error(`${pending.method}: ${message.error.message || JSON.stringify(message.error)}`);
        err.code = message.error.code;
        pending.reject(err);
      } else {
        pending.resolve(message.result ?? {});
      }
      return;
    }

    if (message.method) {
      const list = this.handlers.get(message.method);
      if (!list) return;
      for (const fn of [...list]) {
        try {
          fn(message.params ?? {});
        } catch {
          // Ошибка обработчика события не должна ронять аудит.
        }
      }
    }
  }

  _handleClose() {
    this.closed = true;
    const err = new Error('CDP-соединение закрыто');
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pending.clear();
    for (const fail of [...this.onceWaiters]) {
      try { fail(err); } catch { /* ignore */ }
    }
    this.onceWaiters.clear();
  }

  send(method, params = {}, timeoutMs = 15000) {
    if (this.closed) return Promise.reject(new Error('CDP-соединение закрыто'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP timeout: ${method} (${timeoutMs} мс)`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  on(method, fn) {
    let list = this.handlers.get(method);
    if (!list) {
      list = [];
      this.handlers.set(method, list);
    }
    list.push(fn);
    return () => {
      const current = this.handlers.get(method);
      if (!current) return;
      const index = current.indexOf(fn);
      if (index >= 0) current.splice(index, 1);
      if (current.length === 0) this.handlers.delete(method);
    };
  }

  once(method, timeoutMs = 15000) {
    if (this.closed) return Promise.reject(new Error('CDP-соединение закрыто'));
    return new Promise((resolve, reject) => {
      let settled = false;
      let off = () => {};
      let timer = null;
      const fail = (err) => finish(err);
      const finish = (err, params) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        off();
        this.onceWaiters.delete(fail);
        if (err) reject(err);
        else resolve(params);
      };
      timer = setTimeout(() => finish(new Error(`CDP timeout ожидания ${method} (${timeoutMs} мс)`)), timeoutMs);
      off = this.on(method, (params) => finish(null, params));
      this.onceWaiters.add(fail);
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.ws.close(); } catch { /* ignore */ }
    const err = new Error('CDP-соединение закрыто');
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pending.clear();
    for (const fail of [...this.onceWaiters]) {
      try { fail(err); } catch { /* ignore */ }
    }
    this.onceWaiters.clear();
  }
}

function connectWebSocket(url, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let ws;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      reject(new Error(`WebSocket: ${err.message}`));
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error(`WebSocket timeout подключения к ${url} (${timeoutMs} мс)`));
    }, timeoutMs);

    ws.addEventListener('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ws);
    }, { once: true });

    ws.addEventListener('error', (event) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const detail = event?.message || event?.error?.message || 'ошибка соединения';
      reject(new Error(`WebSocket не подключился к ${url}: ${detail}`));
    }, { once: true });
  });
}

async function fetchJson(url, timeoutMs = 2500) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} для ${url}`);
  return await response.json();
}

function waitForSpawn(child) {
  return new Promise((resolve, reject) => {
    let settled = false;
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      resolve();
    });
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      reject(new Error(`не удалось запустить ${CHROMIUM}: ${err.message}`));
    });
  });
}

function attachStderrCollector(child) {
  const stderr = { text: '' };
  if (child.stderr) {
    child.stderr.on('data', (chunk) => {
      stderr.text = (stderr.text + String(chunk)).slice(-8000);
    });
    child.stderr.on('error', () => {});
  }
  child.on('error', (err) => {
    stderr.text = (stderr.text + `\n[error] ${err.message}`).slice(-8000);
  });
  return stderr;
}

function stderrSuffix(stderr) {
  const text = stderr.text.trim();
  return text ? ` stderr: ${text.slice(-2500)}` : '';
}

async function waitForDevTools(profileDir, child, stderr, timeoutMs = 20000) {
  const file = path.join(profileDir, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  let lastProblem = 'файл ещё не создан';

  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Chromium завершился до старта CDP (exit=${child.exitCode}, signal=${child.signalCode}).${stderrSuffix(stderr)}`);
    }
    try {
      const raw = fs.readFileSync(file, 'utf8').trim();
      const lines = raw.split(/\r?\n/);
      const port = Number(lines[0]);
      const browserPath = (lines[1] || '').trim();
      if (Number.isInteger(port) && port > 0 && port <= 65535 && browserPath) {
        return { port, browserPath };
      }
      lastProblem = `неожиданное содержимое DevToolsActivePort: ${JSON.stringify(raw.slice(0, 120))}`;
    } catch (err) {
      lastProblem = err.code || err.message;
    }
    await sleep(100);
  }
  throw new Error(`Chromium не создал DevToolsActivePort за ${timeoutMs} мс (${lastProblem}).${stderrSuffix(stderr)}`);
}

function toLocalWsUrl(rawUrl, port, targetId) {
  const candidate = rawUrl || `ws://127.0.0.1:${port}/devtools/page/${targetId}`;
  try {
    const parsed = new URL(candidate);
    parsed.hostname = '127.0.0.1';
    if (!parsed.port) parsed.port = String(port);
    return parsed.href;
  } catch {
    return candidate;
  }
}

async function createPageViaBrowser(port, browserPath) {
  const wsUrl = `ws://127.0.0.1:${port}${browserPath}`;
  const ws = await connectWebSocket(wsUrl, 3000);
  const browserCdp = new CDP(ws);
  try {
    await browserCdp.send('Target.createTarget', { url: 'about:blank' }, 3000);
  } finally {
    browserCdp.close();
  }
}

async function findPageTarget(port, browserPath, child, timeoutMs = 10000) {
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  let createdViaBrowser = false;

  while (Date.now() < deadline) {
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      throw new Error('Chromium завершился до подключения по CDP');
    }
    try {
      const targets = await fetchJson(`${base}/json/list`, 2000);
      if (Array.isArray(targets)) {
        const page = targets.find((t) => t && t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) return page;
        const pageWithoutWs = targets.find((t) => t && t.type === 'page' && t.id);
        if (pageWithoutWs) {
          return { ...pageWithoutWs, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${pageWithoutWs.id}` };
        }
      }
    } catch (err) {
      lastError = err;
    }

    if (!createdViaBrowser) {
      createdViaBrowser = true;
      try {
        await createPageViaBrowser(port, browserPath);
      } catch (err) {
        lastError = err;
      }
    }
    await sleep(100);
  }

  throw new Error(`не удалось получить page target по CDP: ${lastError ? lastError.message : 'нет доступных страниц'}`);
}

// ---------------------------------------------------------------------------
// Код, выполняемый внутри страницы
// ---------------------------------------------------------------------------

function pageAudit() {
  const round = (n) => Math.round(Number(n) * 10) / 10;
  const cssEscape = (value) => {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(String(value));
    return String(value).replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
  };
  const selectorOf = (el) => {
    let selector = (el.tagName || '').toLowerCase();
    if (el.id) selector += `#${cssEscape(el.id)}`;
    if (el.classList && el.classList.length) {
      for (const cls of el.classList) selector += `.${cssEscape(cls)}`;
    }
    return selector;
  };

  const CLIPPING_OVERFLOW_X = new Set(['auto', 'scroll', 'hidden', 'clip']);
  const SCROLLABLE_OVERFLOW_X = new Set(['auto', 'scroll']);

  const root = document.documentElement;
  const body = document.body;
  const clientWidth = root.clientWidth;
  const innerWidth = window.innerWidth;
  const all = Array.from(document.querySelectorAll('*'));

  const overflowXCache = new Map();
  const getOverflowX = (el) => {
    if (!el) return '';
    let value = overflowXCache.get(el);
    if (value === undefined) {
      value = getComputedStyle(el).overflowX;
      overflowXCache.set(el, value);
    }
    return value;
  };

  const htmlOverflowX = getOverflowX(root);
  const bodyOverflowX = getOverflowX(body);
  const rootClipsX = htmlOverflowX === 'hidden' || htmlOverflowX === 'clip' ||
    bodyOverflowX === 'hidden' || bodyOverflowX === 'clip';

  // Предок (кроме html и body) с overflow-x auto/scroll/hidden/clip обрезает
  // или скроллит потомка — такой потомок не считается выходом за вьюпорт.
  const isInsideNonRootClip = (el) => {
    let parent = el.parentElement;
    while (parent && parent !== body && parent !== root) {
      if (CLIPPING_OVERFLOW_X.has(getOverflowX(parent))) return true;
      parent = parent.parentElement;
    }
    return false;
  };

  const overflow = [];
  let overflowTotal = 0;
  const hiddenClipped = [];
  const fixedElements = [];
  const scrollContainers = [];

  for (const el of all) {
    const style = getComputedStyle(el);
    overflowXCache.set(el, style.overflowX);
    const isFixed = style.position === 'fixed';

    if (SCROLLABLE_OVERFLOW_X.has(style.overflowX)) {
      scrollContainers.push({
        selector: selectorOf(el),
        clientWidth: el.clientWidth,
        scrollWidth: el.scrollWidth,
      });
    }

    if (isFixed && style.display !== 'none') {
      const fixedRect = el.getBoundingClientRect();
      fixedElements.push({
        selector: selectorOf(el),
        top: round(fixedRect.top),
        height: round(fixedRect.height),
        bottom: round(fixedRect.bottom),
        zIndex: style.zIndex,
      });
    }

    // Видимость по ТЗ: offsetParent !== null или position: fixed.
    if (!(el.offsetParent !== null || isFixed)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.right > clientWidth + 1 || rect.left < -1) {
      // Сам скролл-контейнер здесь ещё проверяется: его собственный overflow-x
      // не исключает элемент, исключают только контейнеры-предки.
      if (isInsideNonRootClip(el)) continue;

      const item = {
        selector: selectorOf(el),
        left: round(rect.left),
        right: round(rect.right),
        width: round(rect.width),
      };
      overflowTotal += 1;
      if (overflow.length < 8) overflow.push(item);
      if (rootClipsX) hiddenClipped.push(item);
    }
  }

  const images = Array.from(document.images);
  const missingAlt = images.filter((img) => !img.hasAttribute('alt')).length;
  const emptyAlt = images.filter((img) => img.hasAttribute('alt') && img.getAttribute('alt').trim() === '').length;
  const brokenItems = [];
  for (const img of images) {
    if (img.complete && img.naturalWidth === 0) {
      brokenItems.push({ selector: selectorOf(img), src: (img.getAttribute('src') || '').slice(0, 300) });
    }
  }

  const deadAnchors = [];
  for (const anchor of document.querySelectorAll('a[href]')) {
    const rawHref = anchor.getAttribute('href') || '';
    const href = rawHref.trim();
    if (!href.startsWith('#')) continue;
    let fragment = href.slice(1);
    try {
      fragment = decodeURIComponent(fragment);
    } catch {
      // Оставляем фрагмент как есть.
    }
    const targetExists = fragment !== '' && (
      document.getElementById(fragment) !== null ||
      document.getElementsByName(fragment).length > 0
    );
    if (!targetExists) {
      deadAnchors.push({
        selector: selectorOf(anchor),
        href: rawHref,
        text: (anchor.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80),
      });
    }
  }

  const idCounts = new Map();
  for (const el of document.querySelectorAll('[id]')) {
    const id = el.id;
    if (!id) continue;
    idCounts.set(id, (idCounts.get(id) || 0) + 1);
  }
  const duplicateIds = [];
  for (const [id, count] of idCounts) {
    if (count > 1) duplicateIds.push({ id, count });
  }

  const externalResources = [];
  for (const el of document.querySelectorAll('img[src], script[src], link[href]')) {
    const tag = el.tagName.toLowerCase();
    const attr = tag === 'link' ? el.getAttribute('href') : el.getAttribute('src');
    if (!attr) continue;
    let absolute;
    try {
      absolute = new URL(attr, document.baseURI);
    } catch {
      continue;
    }
    if (absolute.protocol !== 'http:' && absolute.protocol !== 'https:') continue;
    const host = absolute.hostname.toLowerCase();
    const allowedFontHost = host === 'fonts.googleapis.com' ||
      host === 'fonts.gstatic.com' ||
      host.endsWith('.fonts.googleapis.com') ||
      host.endsWith('.fonts.gstatic.com');
    if (allowedFontHost) continue;
    externalResources.push({ tag, url: absolute.href });
  }

  return {
    innerWidth,
    clientWidth,
    scrollWidth: root.scrollWidth,
    scrollHeight: root.scrollHeight,
    overflowTotal,
    overflow,
    hiddenClipped,
    scrollContainers,
    images: {
      total: images.length,
      missingAlt,
      emptyAlt,
      broken: brokenItems.length,
      brokenItems,
    },
    deadAnchors,
    duplicateIds,
    h1: document.querySelectorAll('h1').length,
    h2: document.querySelectorAll('h2').length,
    title: document.title,
    lang: root.getAttribute('lang') || '',
    hasMetaDescription: Boolean(document.querySelector('meta[name="description" i]')),
    externalResourcesCount: externalResources.length,
    externalResources,
    fixedElements,
  };
}

async function pageWaitForAssets() {
  const images = Array.from(document.images);
  const imagePromises = images.map((img) => {
    if (img.complete) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => resolve();
      img.addEventListener('load', done, { once: true });
      img.addEventListener('error', done, { once: true });
    });
  });
  const fontsPromise = (document.fonts && document.fonts.ready)
    ? Promise.resolve(document.fonts.ready).catch(() => {})
    : Promise.resolve();

  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve('timeout'), 10000);
  });
  const allReady = Promise.all([...imagePromises, fontsPromise]).then(() => 'ready');
  const status = await Promise.race([allReady, timeoutPromise]);
  if (timer) clearTimeout(timer);
  return {
    status,
    pendingImages: images.filter((img) => !img.complete).length,
    fontsStatus: document.fonts ? document.fonts.status : 'unsupported',
  };
}

// ---------------------------------------------------------------------------
// Сбор консоли, исключений и сетевых ошибок
// ---------------------------------------------------------------------------

function createLogCollector() {
  return {
    events: [],
    errorSamples: [],
    errorCount: 0,
    warningCount: 0,
    infoCount: 0,
    truncated: false,
    maxEvents: 500,
    maxErrorSamples: 30,
  };
}

function cleanText(value, max = 3000) {
  const text = String(value ?? '').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function remoteArgToString(arg) {
  if (!arg || typeof arg !== 'object') return String(arg);
  if ('value' in arg) {
    if (arg.value === null) return 'null';
    if (typeof arg.value === 'object') {
      try {
        const json = JSON.stringify(arg.value);
        if (json !== undefined) return json;
      } catch {
        // Ниже fallback на description.
      }
      return arg.description || String(arg.value);
    }
    return String(arg.value);
  }
  if (arg.unserializableValue !== undefined) return String(arg.unserializableValue);
  if (arg.description !== undefined) return String(arg.description);
  return arg.type || 'unknown';
}

function recordEvent(collector, event) {
  if (event.severity === 'error') {
    collector.errorCount += 1;
    if (collector.errorSamples.length < collector.maxErrorSamples) collector.errorSamples.push(event);
  } else if (event.severity === 'warning') {
    collector.warningCount += 1;
  } else {
    collector.infoCount += 1;
  }
  if (collector.events.length < collector.maxEvents) collector.events.push(event);
  else collector.truncated = true;
}

function attachLogCollectors(cdp, collector) {
  cdp.on('Runtime.consoleAPICalled', (params) => {
    const type = String(params.type || 'log');
    let severity = 'info';
    if (type === 'error' || type === 'assert') severity = 'error';
    else if (type === 'warning') severity = 'warning';
    const args = Array.isArray(params.args) ? params.args : [];
    const frame = Array.isArray(params.stackTrace?.callFrames) ? params.stackTrace.callFrames[0] : null;
    recordEvent(collector, {
      kind: 'console',
      severity,
      type,
      text: cleanText(args.map(remoteArgToString).join(' ')),
      url: frame?.url || '',
      line: frame ? frame.lineNumber + 1 : null,
    });
  });

  cdp.on('Runtime.exceptionThrown', (params) => {
    const details = params.exceptionDetails || {};
    const exception = details.exception || {};
    const frame = Array.isArray(details.stackTrace?.callFrames) ? details.stackTrace.callFrames[0] : null;
    const text = exception.description || details.text || 'Неизвестное исключение';
    recordEvent(collector, {
      kind: 'exception',
      severity: 'error',
      text: cleanText(text),
      url: details.url || frame?.url || '',
      line: details.lineNumber != null ? details.lineNumber + 1 : (frame ? frame.lineNumber + 1 : null),
      column: details.columnNumber != null ? details.columnNumber + 1 : null,
    });
  });

  cdp.on('Log.entryAdded', (params) => {
    const entry = params.entry || {};
    const level = String(entry.level || 'info').toLowerCase();
    if (level !== 'error' && level !== 'warning') return;

    // Браузер сам запрашивает /favicon.ico на http(s)-страницах. Его 404 — шум,
    // а не проблема макета: показываем событие, но не считаем его ошибкой.
    let autoFavicon = false;
    if (entry.source === 'network' && entry.url) {
      try {
        autoFavicon = new URL(entry.url).pathname === '/favicon.ico';
      } catch {
        autoFavicon = false;
      }
    }

    recordEvent(collector, {
      kind: 'log',
      severity: autoFavicon ? 'info' : (level === 'error' ? 'error' : 'warning'),
      source: entry.source || '',
      level: autoFavicon ? 'ignored-favicon' : level,
      autoFavicon,
      text: cleanText(entry.text || ''),
      url: entry.url || '',
      line: entry.lineNumber != null ? entry.lineNumber + 1 : null,
    });
  });
}

function eventTag(event) {
  if (event.kind === 'console') return `console.${event.type}`;
  if (event.kind === 'exception') return 'exception';
  if (event.kind === 'log') {
    if (event.autoFavicon) return `log.${event.source || 'network'}.favicon (не считается ошибкой)`;
    return `log.${event.source || 'browser'}.${event.level}`;
  }
  return event.kind || 'event';
}

// ---------------------------------------------------------------------------
// Действия со страницей
// ---------------------------------------------------------------------------

async function evaluateValue(cdp, expression, { awaitPromise = false, timeoutMs = 15000 } = {}) {
  const response = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise,
    userGesture: true,
  }, timeoutMs);
  if (response.exceptionDetails) {
    const details = response.exceptionDetails;
    const message = details.exception?.description || details.text || 'исключение при выполнении выражения';
    throw new Error(`Ошибка JS на странице: ${message}`);
  }
  return response.result?.value;
}

async function setViewport(cdp, width) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height: VIEWPORT_HEIGHT,
    deviceScaleFactor: 1,
    mobile: width <= 600,
  }, 10000);
}

async function openPage(cdp, targetUrl) {
  await cdp.send('Page.enable', {}, 10000);
  await cdp.send('Runtime.enable', {}, 10000);
  await cdp.send('Log.enable', {}, 10000);

  // Диалоги (alert/confirm/prompt) не должны блокировать загрузку и аудит.
  cdp.on('Page.javascriptDialogOpening', () => {
    cdp.send('Page.handleJavaScriptDialog', { accept: true }, 5000).catch(() => {});
  });

  const loadPromise = cdp.once('Page.loadEventFired', 30000);
  let navigation;
  try {
    navigation = await cdp.send('Page.navigate', { url: targetUrl }, 20000);
  } catch (err) {
    loadPromise.catch(() => {});
    throw err;
  }
  if (navigation.errorText) {
    loadPromise.catch(() => {});
    throw new Error(`не удалось открыть ${targetUrl}: ${navigation.errorText}`);
  }
  try {
    await loadPromise;
  } catch (err) {
    throw new Error(`страница не завершила загрузку: ${err.message}`);
  }
}

async function resetScrollAndSettle(cdp, timeoutMs = 5000) {
  await evaluateValue(cdp, SCROLL_TO_TOP_EXPRESSION, { timeoutMs });
  await sleep(SETTLE_MS);
}

function remainingTimeout(deadline, cap) {
  const left = deadline - Date.now();
  if (left <= 0) throw new Error(`превышен общий таймаут на ширину ${SHOT_TIMEOUT_MS / 1000} с`);
  return Math.max(1, Math.min(cap, left));
}

const READ_SCROLL_STATE_EXPRESSION = `(() => {
  const root = document.documentElement;
  const innerHeight = window.innerHeight || root.clientHeight || ${VIEWPORT_HEIGHT};
  return {
    y: window.scrollY || 0,
    innerHeight,
    scrollHeight: root.scrollHeight,
  };
})()`;

async function scrollThroughPage(cdp, budget) {
  let state = await evaluateValue(cdp, READ_SCROLL_STATE_EXPRESSION, { timeoutMs: budget(5000) });
  let y = Number(state?.y) || 0;
  const viewportHeight = Math.max(1, Number(state?.innerHeight) || VIEWPORT_HEIGHT);
  const baseStep = Math.max(1, Math.round(viewportHeight * SCROLL_STEP_RATIO));
  let steps = 0;
  let lastStepPx = 0;

  while (steps < SCROLL_MAX_STEPS) {
    const innerHeight = Math.max(1, Number(state?.innerHeight) || viewportHeight);
    const maxScroll = Math.max(0, Number(state?.scrollHeight) - innerHeight);
    if (y >= maxScroll - 1) break;

    const remainingSteps = SCROLL_MAX_STEPS - steps;
    // Обычно шаг = 0.8 высоты вьюпорта. Для очень длинных страниц увеличиваем
    // шаг, чтобы уложиться в лимит шагов и всё равно дойти до низа.
    const stepPx = Math.max(baseStep, Math.ceil((maxScroll - y) / remainingSteps));
    const targetY = Math.min(y + stepPx, maxScroll);

    await evaluateValue(cdp, `window.scrollTo({ top: ${targetY}, left: 0, behavior: 'instant' }); true`, {
      timeoutMs: budget(5000),
    });
    steps += 1;
    lastStepPx = stepPx;
    await sleep(SCROLL_STEP_PAUSE_MS);
    state = await evaluateValue(cdp, READ_SCROLL_STATE_EXPRESSION, { timeoutMs: budget(5000) });
    y = Number(state?.y) || 0;
  }

  const innerHeight = Math.max(1, Number(state?.innerHeight) || viewportHeight);
  const maxScroll = Math.max(0, Number(state?.scrollHeight) - innerHeight);
  return {
    steps,
    stepPx: baseStep,
    maxStepPx: lastStepPx,
    pauseMs: SCROLL_STEP_PAUSE_MS,
    stepLimit: SCROLL_MAX_STEPS,
    finalY: y,
    maxScroll,
    scrollHeight: Number(state?.scrollHeight) || 0,
    viewportHeight,
    reachedBottom: y >= maxScroll - 1,
  };
}

async function captureScreenshot(cdp, width, filePath, { scroll = false } = {}) {
  const deadline = Date.now() + SHOT_TIMEOUT_MS;
  const budget = (cap) => remainingTimeout(deadline, cap);

  await setViewport(cdp, width);
  await resetScrollAndSettle(cdp, budget(5000));

  // С --scroll сначала проходим страницу сверху вниз, чтобы сработали
  // lazy-загрузка и IntersectionObserver, затем ждём картинки и шрифты.
  let lazyScroll = null;
  if (scroll) {
    lazyScroll = await scrollThroughPage(cdp, budget);
  }

  const assets = await evaluateValue(cdp, `(${pageWaitForAssets.toString()})()`, {
    awaitPromise: true,
    timeoutMs: budget(ASSET_WAIT_MS + 2000),
  });

  if (scroll) {
    await evaluateValue(cdp, SCROLL_TO_TOP_EXPRESSION, { timeoutMs: budget(5000) });
    await sleep(300);
  }

  const metrics = await cdp.send('Page.getLayoutMetrics', {}, budget(10000));
  const size = metrics.cssContentSize || metrics.contentSize || {};
  const contentWidth = Math.max(1, Math.ceil(Number(size.width) || width));
  const contentHeight = Math.max(1, Math.ceil(Number(size.height) || VIEWPORT_HEIGHT));
  const clipWidth = contentWidth;
  const clipHeight = Math.min(contentHeight, MAX_SHOT_HEIGHT);

  const response = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: true,
    fromSurface: true,
    clip: { x: 0, y: 0, width: clipWidth, height: clipHeight, scale: 1 },
  }, budget(30000));

  if (!response || typeof response.data !== 'string' || response.data.length === 0) {
    throw new Error('Page.captureScreenshot не вернул данные PNG');
  }
  const buffer = Buffer.from(response.data, 'base64');
  if (buffer.length === 0) throw new Error('Page.captureScreenshot вернул пустой PNG');
  fs.writeFileSync(filePath, buffer);

  const result = {
    path: filePath,
    bytes: buffer.length,
    contentWidth,
    contentHeight,
    clipWidth,
    clipHeight,
    heightCapped: contentHeight > MAX_SHOT_HEIGHT,
    assetsStatus: assets?.status || 'unknown',
    pendingImages: assets?.pendingImages ?? null,
    fontsStatus: assets?.fontsStatus || 'unknown',
  };
  if (lazyScroll) result.lazyScroll = lazyScroll;
  return result;
}

// ---------------------------------------------------------------------------
// Проверки и отчёт
// ---------------------------------------------------------------------------

function formatList(items, max = 4) {
  if (items.length <= max) return items.join('; ');
  return `${items.slice(0, max).join('; ')}; … ещё ${items.length - max}`;
}

function oneLine(value, max = 200) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function auditOverflowPx(audit) {
  // В обычном режиме clientWidth == innerWidth. В мобильной эмуляции Chromium
  // может расширить layout viewport (innerWidth), поэтому учитываем обе ширины.
  const byInner = audit.scrollWidth - audit.innerWidth;
  const byClient = audit.scrollWidth - (audit.clientWidth ?? audit.innerWidth);
  return Math.max(0, byInner, byClient);
}

function buildAuditIssues(audit) {
  const issues = [];
  const width = audit.width;
  const overflowPx = auditOverflowPx(audit);

  if (overflowPx > 1 || audit.overflowTotal > 0) {
    const delta = overflowPx > 1 ? ` (+${round1(overflowPx)} px)` : '';
    const clientPart = audit.clientWidth !== audit.innerWidth ? `, clientWidth=${audit.clientWidth}` : '';
    issues.push(`[${width}px] горизонтальное переполнение: scrollWidth=${audit.scrollWidth}, innerWidth=${audit.innerWidth}${clientPart}${delta}, элементов за вьюпортом: ${audit.overflowTotal}`);
  }
  if (Array.isArray(audit.hiddenClipped) && audit.hiddenClipped.length > 0) {
    const items = formatList(audit.hiddenClipped.map((item) => `${item.selector} (left=${item.left}, right=${item.right})`), 5);
    issues.push(`[${width}px] контент обрезан overflow-x:hidden у body/html: ${audit.hiddenClipped.length} эл. — ${items}`);
  }
  if (audit.images.missingAlt > 0) {
    issues.push(`[${width}px] img без атрибута alt: ${audit.images.missingAlt}`);
  }
  if (audit.images.broken > 0) {
    issues.push(`[${width}px] img не загрузились: ${audit.images.broken}`);
  }
  if (audit.deadAnchors.length > 0) {
    const hrefs = formatList(audit.deadAnchors.map((item) => item.href), 5);
    issues.push(`[${width}px] ссылки "#..." без цели: ${audit.deadAnchors.length} (${hrefs})`);
  }
  if (audit.duplicateIds.length > 0) {
    const ids = formatList(audit.duplicateIds.map((item) => `${item.id}×${item.count}`), 8);
    issues.push(`[${width}px] дубли id: ${ids}`);
  }
  if (audit.h1 !== 1) {
    issues.push(`[${width}px] h1=${audit.h1} (должен быть ровно 1)`);
  }
  return issues;
}

function printAudit(audit) {
  const overflowPx = auditOverflowPx(audit);
  let overflowState = 'переполнения нет';
  if (overflowPx > 1) {
    overflowState = `переполнение +${round1(overflowPx)} px, элементов за вьюпортом: ${audit.overflowTotal}`;
  } else if (audit.overflowTotal > 0) {
    overflowState = `элементов за вьюпортом: ${audit.overflowTotal}`;
  }

  const widthsPart = audit.clientWidth !== audit.innerWidth
    ? `innerWidth=${audit.innerWidth}, clientWidth=${audit.clientWidth}`
    : `innerWidth=${audit.innerWidth}`;
  console.log(`[${audit.width}px] ${widthsPart}, scrollWidth=${audit.scrollWidth} (${overflowState}), scrollHeight=${audit.scrollHeight}`);
  if (audit.overflow.length > 0) {
    const shown = audit.overflow.map((item) => `${item.selector} (left=${item.left}, right=${item.right})`);
    const tail = audit.overflowTotal > audit.overflow.length ? `; … ещё ${audit.overflowTotal - audit.overflow.length}` : '';
    console.log(`  overflow: ${shown.join('; ')}${tail}`);
  }
  const hiddenClipped = Array.isArray(audit.hiddenClipped) ? audit.hiddenClipped : [];
  if (hiddenClipped.length > 0) {
    const shown = hiddenClipped.map((item) => `${item.selector} (left=${item.left}, right=${item.right})`);
    console.log(`  hiddenClipped: ${hiddenClipped.length} — ${formatList(shown, 4)}`);
  }
  const containers = Array.isArray(audit.scrollContainers) ? audit.scrollContainers : [];
  const containersText = containers.length > 0
    ? `${containers.length} — ${formatList(containers.map((item) => `${item.selector} (client=${item.clientWidth}, scroll=${item.scrollWidth})`), 4)}`
    : '0';
  console.log(`  scrollContainers: ${containersText}`);
  console.log(`  img: всего ${audit.images.total}, без alt ${audit.images.missingAlt}, пустой alt ${audit.images.emptyAlt}, не загрузились ${audit.images.broken}`);
  if (audit.images.brokenItems.length > 0) {
    console.log(`  broken: ${formatList(audit.images.brokenItems.map((item) => `${item.selector} [${item.src}]`), 3)}`);
  }

  const anchorsPart = audit.deadAnchors.length > 0
    ? `${audit.deadAnchors.length} (${formatList(audit.deadAnchors.map((item) => `${item.href}${item.text ? ` «${oneLine(item.text, 30)}»` : ''}`), 3)})`
    : '0';
  const idsPart = audit.duplicateIds.length > 0
    ? formatList(audit.duplicateIds.map((item) => `${item.id}×${item.count}`), 5)
    : 'нет';
  console.log(`  якоря без цели: ${anchorsPart}; дубли id: ${idsPart}; h1=${audit.h1}, h2=${audit.h2}`);

  console.log(`  meta: title=${audit.title ? `«${oneLine(audit.title, 90)}»` : '—'}; lang=${audit.lang || '—'}; description=${audit.hasMetaDescription ? 'да' : 'нет'}`);

  const externalCount = audit.externalResourcesCount ?? audit.externalResources.length;
  const external = externalCount > 0
    ? `${externalCount} — ${formatList(audit.externalResources.map((item) => `${item.tag}:${item.url}`), 4)}`
    : '0';
  console.log(`  внешние ресурсы: ${external}`);

  const fixed = audit.fixedElements.length > 0
    ? formatList(audit.fixedElements.map((item) => `${item.selector} (top=${item.top}, h=${item.height})`), 5)
    : 'нет';
  console.log(`  fixed: ${fixed}`);
}

function printSummary({ report, reportPath, screenshots, screenshotErrors, collector, issues, exitCode }) {
  console.log('');
  if (screenshots.length > 0 || screenshotErrors.length > 0) {
    console.log('Скриншоты:');
    for (const shot of screenshots) {
      const size = shot.clipWidth && shot.clipHeight ? `${shot.clipWidth}×${shot.clipHeight} px` : 'размер неизвестен';
      const capped = shot.heightCapped ? `, обрезано с ${shot.contentHeight} px` : '';
      const kb = shot.bytes >= 1024 * 1024
        ? `${(shot.bytes / (1024 * 1024)).toFixed(2)} МБ`
        : `${Math.max(1, Math.round(shot.bytes / 1024))} КБ`;
      const lazy = shot.lazyScroll
        ? `, lazy-scroll: ${shot.lazyScroll.steps} шагов${shot.lazyScroll.reachedBottom ? '' : ' (низ не достигнут)'}`
        : '';
      console.log(`  ${shot.path} — ${size}${capped}, ${kb}${shot.assetsStatus !== 'ready' ? `, ожидание ресурсов: ${shot.assetsStatus}` : ''}${lazy}`);
    }
    for (const err of screenshotErrors) console.log(`  ОШИБКА: ${err}`);
  } else {
    console.log('Скриншоты: не запрошены.');
  }

  console.log('');
  if (collector.events.length === 0) {
    console.log(`Консоль/исключения: ошибок ${collector.errorCount}, предупреждений ${collector.warningCount}, прочих ${collector.infoCount}`);
  } else {
    console.log(`Консоль/исключения: ошибок ${collector.errorCount}, предупреждений ${collector.warningCount}, прочих ${collector.infoCount}${collector.truncated ? ` (в отчёте первые ${collector.maxEvents})` : ''}`);
    const maxPrint = 40;
    for (const event of collector.events.slice(0, maxPrint)) {
      const location = event.url ? ` (${event.url}${event.line ? `:${event.line}` : ''})` : (event.line ? ` (строка ${event.line})` : '');
      console.log(`  [${eventTag(event)}] ${oneLine(event.text, 400)}${location}`);
    }
    if (collector.events.length > maxPrint) {
      console.log(`  … ещё ${collector.events.length - maxPrint} событий (см. consoleEvents в отчёте)`);
    }
  }

  console.log('');
  console.log(`Отчёт: ${reportPath}`);
  console.log(`Итог: ${issues.length === 0 ? 'проблем не найдено' : `проблем ${issues.length}`} → exit ${exitCode}`);
}

// ---------------------------------------------------------------------------
// Запуск и очистка
// ---------------------------------------------------------------------------

let exitCode = 0;

let cli;
try {
  cli = parseCli(process.argv.slice(2));
} catch (err) {
  console.error(`Ошибка аргументов: ${err.message}\n`);
  console.error(usage());
  process.exit(2);
}

if (cli.help) {
  console.log(usage());
  process.exit(0);
}

let child = null;
let profileDir = null;
let cdp = null;
let browserCleaned = false;
const signalHandlers = new Map();

function killBrowserSync() {
  if (!child || browserCleaned) return;
  browserCleaned = true;
  try { child.kill('SIGKILL'); } catch { /* ignore */ }
  if (child.pid) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* ignore */ }
  }
}

function installSignalHandlers() {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    const handler = () => {
      killBrowserSync();
      try { cdp?.close(); } catch { /* ignore */ }
      if (profileDir) {
        try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      process.exit(code);
    };
    signalHandlers.set(signal, handler);
    process.on(signal, handler);
  }
  process.on('exit', killBrowserSync);
}

function removeSignalHandlers() {
  for (const [signal, handler] of signalHandlers) process.off(signal, handler);
  signalHandlers.clear();
  process.off('exit', killBrowserSync);
}

async function cleanupBrowser() {
  removeSignalHandlers();
  if (cdp) {
    try { cdp.close(); } catch { /* ignore */ }
    cdp = null;
  }
  if (child) {
    const proc = child;
    const pid = proc.pid;
    if (!browserCleaned) {
      browserCleaned = true;
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      if (pid) {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
      }
    }
    if (pid && proc.exitCode === null && proc.signalCode === null) {
      await Promise.race([
        new Promise((resolve) => proc.once('exit', resolve)),
        sleep(2000),
      ]);
    }
    // Добиваем оставшиеся дочерние процессы группы, если они пережили браузер.
    if (pid) {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
    }
    child = null;
  }
  if (profileDir) {
    try {
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (err) {
      console.error(`Не удалось удалить временный профиль ${profileDir}: ${err.message}`);
    }
    profileDir = null;
  }
}

try {
  const { targetUrl, name } = resolveTarget(cli.input, cli.name);
  const outDir = cli.out;
  fs.mkdirSync(outDir, { recursive: true });

  profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'riverword-audit-'));
  child = spawn(CHROMIUM, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ], {
    detached: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  });

  const stderr = attachStderrCollector(child);
  installSignalHandlers();
  await waitForSpawn(child);

  const { port, browserPath } = await waitForDevTools(profileDir, child, stderr, 20000);
  const pageTarget = await findPageTarget(port, browserPath, child, 10000);
  const wsUrl = toLocalWsUrl(pageTarget.webSocketDebuggerUrl, port, pageTarget.id);
  const ws = await connectWebSocket(wsUrl, 10000);
  cdp = new CDP(ws);

  const collector = createLogCollector();
  attachLogCollectors(cdp, collector);
  await openPage(cdp, targetUrl);

  const audits = [];
  for (const width of cli.widths) {
    await setViewport(cdp, width);
    await resetScrollAndSettle(cdp);
    const audit = await evaluateValue(cdp, `(${pageAudit.toString()})()`, { timeoutMs: 15000 });
    if (!audit || typeof audit !== 'object') {
      throw new Error(`аудит для ширины ${width}px не вернул данные`);
    }
    audits.push({ width, ...audit, overflowPx: auditOverflowPx(audit) });
  }

  const screenshots = [];
  const screenshotErrors = [];
  for (const width of cli.shots) {
    const filePath = path.join(outDir, `${name}-${width}.png`);
    try {
      const shot = await captureScreenshot(cdp, width, filePath, { scroll: cli.scroll });
      screenshots.push({ width, ...shot });
    } catch (err) {
      screenshotErrors.push(`скриншот ${width}px: ${err.message}`);
    }
  }

  const issues = [];
  for (const audit of audits) issues.push(...buildAuditIssues(audit));
  for (const event of collector.errorSamples) {
    const location = event.url ? ` (${event.url}${event.line ? `:${event.line}` : ''})` : '';
    issues.push(`консоль/страница: [${eventTag(event)}] ${oneLine(event.text, 300)}${location}`);
  }
  if (collector.errorCount > collector.errorSamples.length) {
    issues.push(`консоль/страница: ещё ${collector.errorCount - collector.errorSamples.length} ошибок (см. consoleEvents в отчёте)`);
  }
  for (const err of screenshotErrors) issues.push(err);

  const report = {
    tool: 'audit.mjs',
    name,
    input: cli.input,
    url: targetUrl,
    generatedAt: new Date().toISOString(),
    options: {
      widths: cli.widths,
      shots: cli.shots,
      out: outDir,
      viewportHeight: VIEWPORT_HEIGHT,
      maxScreenshotHeight: MAX_SHOT_HEIGHT,
      scroll: cli.scroll,
    },
    audits,
    screenshots,
    screenshotErrors,
    consoleEvents: collector.events,
    consoleSummary: {
      errors: collector.errorCount,
      warnings: collector.warningCount,
      info: collector.infoCount,
      truncated: collector.truncated,
    },
    issues,
    ok: issues.length === 0,
  };

  const reportPath = path.join(outDir, `${name}-report.json`);
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);

  console.log(`Аудит: ${targetUrl}`);
  console.log(`Имя: ${name} | ширины: ${cli.widths.join(', ')} | скриншоты: ${cli.shots.length ? cli.shots.join(', ') : 'нет'}${cli.scroll ? ' | --scroll' : ''}`);
  console.log('');
  for (const audit of audits) {
    printAudit(audit);
    console.log('');
  }

  exitCode = issues.length === 0 ? 0 : 1;
  printSummary({ report, reportPath, screenshots, screenshotErrors, collector, issues, exitCode });
} catch (err) {
  console.error(`Ошибка: ${err.message}`);
  exitCode = 1;
} finally {
  await cleanupBrowser();
}

process.exit(exitCode);
