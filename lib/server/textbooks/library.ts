/**
 * Server side of the China-Textbook-New library integration.
 *
 * The checkout lives outside the repository (default: a `China-Textbook-New`
 * sibling of this project; override with `OPENMAIC_TEXTBOOK_LIBRARY`). It is a
 * blob-less, sparse clone holding only the catalog and READMEs — when a
 * textbook is picked the whole PDF is downloaded from GitHub once (a volume
 * stored as `.partN` pieces is fetched whole from the library's release, or
 * the pieces are joined back together), checked against the catalog's SHA-256
 * and kept next to the catalog, where a later pick finds it as a local file.
 * Nothing here is bundled into the build.
 */
import 'server-only';

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ProxyAgent } from 'undici';

import { MATERIAL_DOCUMENT_UPLOAD_LIMIT } from '@/lib/server/materials/upload-limits';
import {
  findTextbook,
  isValidBookPath,
  listTextbookListings,
  parseTextbookCatalog,
  textbookReleaseUrl,
  textbookState,
  type TextbookCatalog,
  type TextbookCatalogBook,
  type TextbookListing,
} from '@/lib/textbooks/catalog';

const DEFAULT_REPO = 'https://github.com/NBrangerF/China-Textbook-New';
/**
 * The GitHub Contents API with the raw media type: it serves PDFs up to 100 MB
 * and, unlike raw.githubusercontent.com, is reachable on networks where only
 * api.github.com gets through.
 */
const DEFAULT_CONTENT_API = 'https://api.github.com/repos/NBrangerF/China-Textbook-New/contents';
/** raw.githubusercontent.com, tried first: no API quota, but not reachable everywhere. */
const DEFAULT_RAW_BASE = 'https://raw.githubusercontent.com/NBrangerF/China-Textbook-New/main';
const USER_AGENT = 'openmaic-textbook-library';

/** Parallel range download: piece size, connections, attempts per piece. */
const RANGE_CHUNK_BYTES = 4 * 1024 * 1024;
const RANGE_CONCURRENCY = 6;
const RANGE_ATTEMPTS = 3;
const CHUNK_TIMEOUT_MS = 120_000;
/** A single-stream fallback carries the whole PDF in one request. */
const STREAM_TIMEOUT_MS = 600_000;

/** The China-Textbook-New checkout: `OPENMAIC_TEXTBOOK_LIBRARY`, else a sibling folder. */
export function textbookLibraryRoot(): string {
  const configured = process.env.OPENMAIC_TEXTBOOK_LIBRARY?.trim();
  return resolve(configured || resolve(process.cwd(), '..', 'China-Textbook-New'));
}

function contentApiBase(): string {
  return (process.env.OPENMAIC_TEXTBOOK_CONTENT_API?.trim() || DEFAULT_CONTENT_API).replace(
    /\/+$/,
    '',
  );
}

/** Where raw files are read from, or `null` when the content API is a custom one we cannot map. */
function rawBase(): string | null {
  const configured = process.env.OPENMAIC_TEXTBOOK_RAW_BASE?.trim();
  if (configured) return configured.replace(/\/+$/, '');
  const contents = contentApiBase();
  if (contents === DEFAULT_CONTENT_API) return DEFAULT_RAW_BASE;
  const match = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/contents$/.exec(contents);
  return match ? `https://raw.githubusercontent.com/${match[1]}/${match[2]}/main` : null;
}

function githubToken(): string | null {
  return (
    process.env.OPENMAIC_TEXTBOOK_GITHUB_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim() || null
  );
}

let proxyResolved: string | null | undefined;
let proxyAgent: ProxyAgent | null = null;

/**
 * The proxy textbook downloads go through: `OPENMAIC_TEXTBOOK_PROXY`, else the
 * usual `HTTPS_PROXY`/`HTTP_PROXY`, else (on Windows) the system proxy of
 * Internet Settings, which Node's fetch does not read on its own. `none` turns
 * it off. `null`: go direct.
 */
function textbookProxy(): string | null {
  if (proxyResolved !== undefined) return proxyResolved;
  const fromEnv = [
    process.env.OPENMAIC_TEXTBOOK_PROXY,
    process.env.HTTPS_PROXY,
    process.env.https_proxy,
    process.env.HTTP_PROXY,
    process.env.http_proxy,
  ]
    .map((value) => value?.trim())
    .find(Boolean);
  if (fromEnv) {
    proxyResolved = fromEnv.toLowerCase() === 'none' ? null : fromEnv;
    return proxyResolved;
  }
  proxyResolved = process.platform === 'win32' ? windowsSystemProxy() : null;
  return proxyResolved;
}

function windowsSystemProxy(): string | null {
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', timeout: 3000, windowsHide: true },
    );
    if (!/ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(out)) return null;
    const server = /ProxyServer\s+REG_SZ\s+(\S+)/i.exec(out)?.[1];
    if (!server) return null;
    // "host:port", or per-scheme "http=host:port;https=host:port".
    const hostPort = server.includes('=')
      ? (server
          .split(';')
          .map((entry) => entry.split('='))
          .find(([scheme]) => scheme?.toLowerCase() === 'https')?.[1] ??
        server
          .split(';')
          .map((entry) => entry.split('='))
          .find(([scheme]) => scheme?.toLowerCase() === 'http')?.[1])
      : server;
    if (!hostPort) return null;
    return /^[a-z]+:\/\//i.test(hostPort) ? hostPort : `http://${hostPort}`;
  } catch {
    return null;
  }
}

function textbookDispatcher() {
  const proxy = textbookProxy();
  if (!proxy) return undefined;
  proxyAgent ??= new ProxyAgent(proxy);
  return proxyAgent;
}

export interface TextbookLibraryStatus {
  configured: boolean;
  snapshotDate: string | null;
}

interface CatalogCache {
  mtimeMs: number;
  size: number;
  catalog: TextbookCatalog;
}

let catalogCache: CatalogCache | null = null;

/** The parsed `catalog.json`, re-read when the file changes. `null` when the library is not there. */
export function readTextbookCatalog(): TextbookCatalog | null {
  const file = resolve(textbookLibraryRoot(), 'catalog.json');
  let stat;
  try {
    stat = statSync(file);
  } catch {
    return null;
  }
  if (catalogCache && catalogCache.mtimeMs === stat.mtimeMs && catalogCache.size === stat.size) {
    return catalogCache.catalog;
  }
  try {
    const catalog = parseTextbookCatalog(JSON.parse(readFileSync(file, 'utf8')));
    catalogCache = { mtimeMs: stat.mtimeMs, size: stat.size, catalog };
    return catalog;
  } catch {
    return null;
  }
}

export function textbookLibraryStatus(): TextbookLibraryStatus {
  const catalog = readTextbookCatalog();
  return { configured: catalog !== null, snapshotDate: catalog?.snapshotDate ?? null };
}

/** Absolute path of a catalog book inside the library, or `null` if it would escape it. */
function localBookPath(bookPath: string): string | null {
  if (!isValidBookPath(bookPath)) return null;
  const root = textbookLibraryRoot();
  const target = resolve(root, bookPath);
  const rel = relative(root, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  return target;
}

export function isBookPresent(bookPath: string): boolean {
  const target = localBookPath(bookPath);
  if (!target) return false;
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

/** What the picker lists: the catalog in library order with each book's local state. */
export function listTextbooks(): TextbookListing[] {
  const catalog = readTextbookCatalog();
  if (!catalog) return [];
  return listTextbookListings(catalog, {
    isPresent: isBookPresent,
    maxBytes: MATERIAL_DOCUMENT_UPLOAD_LIMIT,
  });
}

export type EnsureBookResult =
  | { ok: true; already: boolean }
  | {
      ok: false;
      reason: 'not_found' | 'too_large' | 'parts' | 'download_failed' | 'checksum_failed';
    };

const inFlight = new Map<string, Promise<EnsureBookResult>>();

interface DownloadSource {
  url: string;
  headers: Record<string, string>;
}

function encodedPath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

function baseHeaders(token: string | null): Record<string, string> {
  return { 'User-Agent': USER_AGENT, ...(token ? { Authorization: `Bearer ${token}` } : {}) };
}

function contentsSource(path: string, token: string | null): DownloadSource {
  return {
    url: `${contentApiBase()}/${encodedPath(path)}?ref=main`,
    headers: { ...baseHeaders(token), Accept: 'application/vnd.github.raw' },
  };
}

function rawSource(path: string, token: string | null): DownloadSource | null {
  const base = rawBase();
  return base ? { url: `${base}/${encodedPath(path)}`, headers: baseHeaders(token) } : null;
}

/** `dispatcher` is Node's (undici) option, absent from the DOM RequestInit type. */
function nodeRequestInit(init: RequestInit): RequestInit {
  const dispatcher = textbookDispatcher();
  return (dispatcher ? { ...init, dispatcher } : init) as RequestInit;
}

const delay = (ms: number) => new Promise<void>((resolveDelay) => setTimeout(resolveDelay, ms));

function rangeTotal(contentRange: string | null): number | null {
  const match = contentRange ? /^bytes \d+-\d+\/(\d+)$/i.exec(contentRange.trim()) : null;
  return match ? Number(match[1]) : null;
}

async function fetchRange(source: DownloadSource, start: number, end: number): Promise<Response> {
  return fetch(
    source.url,
    nodeRequestInit({
      headers: { ...source.headers, Range: `bytes=${start}-${end}` },
      signal: AbortSignal.timeout(CHUNK_TIMEOUT_MS),
    }),
  );
}

/** Asks for the first piece of `source`; retries transient failures. */
async function probeRange(source: DownloadSource, end: number): Promise<Response> {
  let lastError: unknown = new Error('range probe failed');
  for (let attempt = 0; attempt < RANGE_ATTEMPTS; attempt++) {
    if (attempt > 0) await delay(500 * attempt);
    try {
      const res = await fetchRange(source, 0, end);
      if (res.status === 206 || res.status === 200) return res;
      await res.body?.cancel().catch(() => undefined);
      lastError = new Error(`range probe: HTTP ${res.status}`);
      if (res.status === 401 || res.status === 403 || res.status === 404) break;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

/** One range of a download, retried until it arrives complete. */
async function downloadRange(source: DownloadSource, start: number, end: number): Promise<Buffer> {
  const want = end - start + 1;
  let lastError: unknown = new Error(`range ${start}-${end} failed`);
  for (let attempt = 0; attempt < RANGE_ATTEMPTS; attempt++) {
    if (attempt > 0) await delay(500 * attempt);
    try {
      const res = await fetchRange(source, start, end);
      if (res.status !== 206) {
        await res.body?.cancel().catch(() => undefined);
        lastError = new Error(`range ${start}-${end}: HTTP ${res.status}`);
        continue;
      }
      const piece = Buffer.from(await res.arrayBuffer());
      if (piece.length === want) return piece;
      lastError = new Error(`range ${start}-${end}: got ${piece.length} of ${want} bytes`);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function writeAt(handle: FileHandle, bytes: Buffer, position: number): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(
      bytes,
      offset,
      bytes.length - offset,
      position + offset,
    );
    if (bytesWritten <= 0) throw new Error('short write');
    offset += bytesWritten;
  }
}

async function streamToFile(body: ReadableStream<Uint8Array>, target: string): Promise<number> {
  // The DOM and Node typings of ReadableStream differ; at runtime it is the same object.
  const nodeBody = body as unknown as import('node:stream/web').ReadableStream<Uint8Array>;
  await pipeline(Readable.fromWeb(nodeBody), createWriteStream(target));
  return statSync(target).size;
}

/**
 * Downloads `source` into `target` in parallel byte ranges — GitHub answers
 * Range requests with 206 — which is several times faster than one stream on
 * a throttled network. `expectedBytes` only sizes the first request; the total
 * comes from the `Content-Range` header. A server that ignores the Range
 * header is read as a single stream instead. Returns the bytes written.
 */
async function downloadRanged(
  source: DownloadSource,
  expectedBytes: number | null,
  target: string,
): Promise<number> {
  const probeEnd = Math.max(1, Math.min(RANGE_CHUNK_BYTES, expectedBytes ?? RANGE_CHUNK_BYTES)) - 1;
  const probe = await probeRange(source, probeEnd);
  if (probe.status === 200) {
    if (!probe.body) throw new Error('download: no body');
    return streamToFile(probe.body, target);
  }
  const total = rangeTotal(probe.headers.get('content-range'));
  if (total === null || total <= 0) throw new Error('download: unknown size');
  const first = Buffer.from(await probe.arrayBuffer());
  if (first.length !== Math.min(probeEnd + 1, total)) throw new Error('download: short probe');

  const starts: number[] = [];
  for (let start = first.length; start < total; start += RANGE_CHUNK_BYTES) starts.push(start);
  const handle = await open(target, 'w');
  try {
    await writeAt(handle, first, 0);
    let next = 0;
    const worker = async () => {
      while (next < starts.length) {
        const start = starts[next++];
        const end = Math.min(start + RANGE_CHUNK_BYTES, total) - 1;
        const piece = await downloadRange(source, start, end);
        await writeAt(handle, piece, start);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(RANGE_CONCURRENCY, starts.length) }, () => worker()),
    );
  } finally {
    await handle.close();
  }
  return total;
}

/** Downloads a whole response body into `target` in one stream. Returns the bytes written. */
async function downloadStream(source: DownloadSource, target: string): Promise<number> {
  const res = await fetch(
    source.url,
    nodeRequestInit({ headers: source.headers, signal: AbortSignal.timeout(STREAM_TIMEOUT_MS) }),
  );
  if (!res.ok || !res.body) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`download: HTTP ${res.status}`);
  }
  return streamToFile(res.body, target);
}

/**
 * Downloads one PDF of the library into `target`: in parallel ranges from
 * raw.githubusercontent.com when it is reachable, else in one stream from the
 * Contents API. Returns the bytes written.
 */
async function downloadFile(
  path: string,
  token: string | null,
  expectedBytes: number | null,
  target: string,
): Promise<number> {
  const raw = rawSource(path, token);
  if (raw) {
    try {
      return await downloadRanged(raw, expectedBytes, target);
    } catch {
      rmSync(target, { force: true });
    }
  }
  return downloadStream(contentsSource(path, token), target);
}

/** Joins the `.partN` files of a split volume, in order, into `target`. */
async function stitchParts(parts: string[], token: string | null, target: string): Promise<void> {
  rmSync(target, { force: true });
  const partFile = `${target}.part`;
  try {
    for (const part of parts) {
      rmSync(partFile, { force: true });
      await downloadFile(part, token, null, partFile);
      await pipeline(createReadStream(partFile), createWriteStream(target, { flags: 'a' }));
    }
  } finally {
    rmSync(partFile, { force: true });
  }
}

/** Whether the downloaded file is the catalog's PDF: its SHA-256 when known, else its size. */
async function textbookMatches(file: string, book: TextbookCatalogBook): Promise<boolean> {
  if (book.sha256) {
    const hash = createHash('sha256');
    await pipeline(createReadStream(file), hash);
    return hash.digest('hex') === book.sha256;
  }
  return statSync(file).size === book.bytes;
}

async function downloadBook(book: TextbookCatalogBook, target: string): Promise<EnsureBookResult> {
  const token = githubToken();
  const tmp = `${target}.openmaic-download`;
  try {
    mkdirSync(dirname(target), { recursive: true });
    if (book.parts.length > 0) {
      // A split volume: the library's release carries the whole PDF as one
      // file; when that is not available the parts are joined back together.
      const releaseUrl = textbookReleaseUrl(book);
      let fetched = false;
      if (releaseUrl) {
        try {
          await downloadRanged({ url: releaseUrl, headers: baseHeaders(token) }, book.bytes, tmp);
          fetched = true;
        } catch {
          rmSync(tmp, { force: true });
        }
      }
      if (!fetched) await stitchParts(book.parts, token, tmp);
    } else {
      await downloadFile(book.path, token, book.bytes, tmp);
    }
    if (!(await textbookMatches(tmp, book))) {
      rmSync(tmp, { force: true });
      return { ok: false, reason: 'checksum_failed' };
    }
    renameSync(tmp, target);
    return { ok: true, already: false };
  } catch {
    rmSync(tmp, { force: true });
    return { ok: false, reason: 'download_failed' };
  }
}

/**
 * Makes sure the PDF of `bookPath` is on disk, downloading it from GitHub when
 * it is not. Concurrent calls for one book share a single download.
 */
export async function ensureLocalBook(bookPath: string): Promise<EnsureBookResult> {
  const catalog = readTextbookCatalog();
  if (!catalog) return { ok: false, reason: 'not_found' };
  const book = findTextbook(catalog, bookPath);
  if (!book) return { ok: false, reason: 'not_found' };
  const state = textbookState(book, {
    local: isBookPresent(book.path),
    maxBytes: MATERIAL_DOCUMENT_UPLOAD_LIMIT,
  });
  if (state === 'ready') return { ok: true, already: true };
  if (state === 'too_large') return { ok: false, reason: 'too_large' };
  if (state === 'parts') return { ok: false, reason: 'parts' };
  const target = localBookPath(book.path);
  if (!target) return { ok: false, reason: 'not_found' };
  const running = inFlight.get(book.path);
  if (running) return running;
  const job = downloadBook(book, target).finally(() => inFlight.delete(book.path));
  inFlight.set(book.path, job);
  return job;
}

/** The catalogue record of a valid, uploadable book with its file on disk, for streaming. */
export function localTextbookFile(
  bookPath: string,
): { file: string; size: number; name: string } | { error: 'not_found' | 'missing' } {
  const catalog = readTextbookCatalog();
  const book = catalog ? findTextbook(catalog, bookPath) : undefined;
  if (!book) return { error: 'not_found' };
  const target = localBookPath(book.path);
  if (!target || !existsSync(target)) return { error: 'missing' };
  const name = book.path.slice(book.path.lastIndexOf('/') + 1);
  return { file: target, size: statSync(target).size, name };
}

export function openTextbookStream(file: string) {
  return createReadStream(file);
}

/** Where the library comes from, for the picker's footnote. */
export const TEXTBOOK_LIBRARY_REPO = DEFAULT_REPO;
