/**
 * Server side of the China-Textbook-New library integration.
 *
 * The checkout lives outside the repository (default: a `China-Textbook-New`
 * sibling of this project; override with `OPENMAIC_TEXTBOOK_LIBRARY`). It is a
 * blob-less, sparse clone holding only the catalog and READMEs — when a
 * textbook is picked the whole PDF is downloaded from GitHub once, checked
 * against the catalog's SHA-256 and kept next to the catalog, where a later
 * pick finds it as a local file. Nothing here is bundled into the build.
 */
import 'server-only';

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { ProxyAgent } from 'undici';

import { MATERIAL_DOCUMENT_UPLOAD_LIMIT } from '@/lib/server/materials/upload-limits';
import {
  findTextbook,
  isValidBookPath,
  listTextbookListings,
  parseTextbookCatalog,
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
const DOWNLOAD_TIMEOUT_MS = 180_000;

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

async function downloadBook(book: TextbookCatalogBook, target: string): Promise<EnsureBookResult> {
  const url = `${contentApiBase()}/${book.path.split('/').map(encodeURIComponent).join('/')}?ref=main`;
  const token =
    process.env.OPENMAIC_TEXTBOOK_GITHUB_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim();
  let bytes: Buffer;
  try {
    const res = await fetch(url, {
      headers: {
        Accept: 'application/vnd.github.raw',
        'User-Agent': 'openmaic-textbook-library',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      // `dispatcher` is Node's (undici) option, absent from the DOM RequestInit type.
      ...(textbookDispatcher() ? { dispatcher: textbookDispatcher() } : {}),
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    } as RequestInit);
    if (!res.ok) return { ok: false, reason: 'download_failed' };
    bytes = Buffer.from(await res.arrayBuffer());
  } catch {
    return { ok: false, reason: 'download_failed' };
  }
  if (book.sha256) {
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== book.sha256) return { ok: false, reason: 'checksum_failed' };
  } else if (bytes.length !== book.bytes) {
    return { ok: false, reason: 'checksum_failed' };
  }
  const tmp = `${target}.openmaic-download`;
  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(tmp, bytes);
    renameSync(tmp, target);
  } catch {
    rmSync(tmp, { force: true });
    return { ok: false, reason: 'download_failed' };
  }
  return { ok: true, already: false };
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
