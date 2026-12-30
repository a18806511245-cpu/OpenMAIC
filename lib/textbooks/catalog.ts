/**
 * The China-Textbook-New library (https://github.com/NBrangerF/China-Textbook-New):
 * primary- and junior-secondary school textbook PDFs (grades 1–9) with a
 * `catalog.json` describing every volume. This module is pure — it parses the
 * catalog and decides what a book needs before it can be attached to a course
 * as a material; filesystem and network access live in `lib/server/textbooks`.
 */

/** In the order the library lists them; also the order the picker shows them. */
export const TEXTBOOK_STAGES = ['小学', '初中'] as const;

const SUBJECT_ORDER = [
  '语文',
  '数学',
  '英语',
  '道德与法治',
  '科学',
  '历史',
  '地理',
  '地理图册',
  '物理',
  '化学',
  '生物学',
  '体育与健康',
  '音乐',
  '美术',
];

const VOLUME_ORDER: Record<string, number> = { 上册: 0, 下册: 1, 全一册: 2 };

export interface TextbookCatalogBook {
  /** Repository-relative path of the whole PDF, e.g. `初中/数学/人教版/数学七年级上册·人教版.pdf`. */
  path: string;
  stage: string;
  subject: string;
  grade: number;
  volume: string;
  edition: string;
  /** Revision status as the library words it (`2022 课标修订版`, `现行版…`). */
  status: string;
  pages: number | null;
  bytes: number;
  sha256: string | null;
  source: string | null;
  platformUrl: string | null;
  kebiaoUrl: string | null;
  /** Set when the PDF is stored in pieces instead of one file (volumes over 95 MB). */
  parts: string[];
  /** GitHub release download of the whole PDF for a split volume, when the catalog lists one. */
  downloadUrl: string | null;
  releaseAsset: string | null;
}

export interface TextbookCatalog {
  snapshotDate: string | null;
  books: TextbookCatalogBook[];
}

/**
 * What the picker needs to know about a book:
 * - `ready`: the PDF is on disk and fits the material upload limit;
 * - `remote`: not on disk yet, can be downloaded from GitHub on demand
 *   (a split volume through its release file or by joining its parts);
 * - `too_large`: over the material upload limit — cannot be attached;
 * - `parts`: stored in pieces with no whole-file download listed — cannot be fetched.
 */
export type TextbookState = 'ready' | 'remote' | 'too_large' | 'parts';

/** One row of `GET /api/textbooks`. */
export interface TextbookListing {
  path: string;
  title: string;
  stage: string;
  subject: string;
  grade: number;
  volume: string;
  edition: string;
  status: string;
  pages: number | null;
  bytes: number;
  source: string | null;
  kebiaoUrl: string | null;
  platformUrl: string | null;
  local: boolean;
  state: TextbookState;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * A repository-relative PDF path that cannot leave the library folder: no
 * absolute path, no drive letter, no backslash, no `.`/`..` segment, and it
 * ends in `.pdf`. Membership of the catalog is checked separately.
 */
export function isValidBookPath(value: string): boolean {
  if (!value || value.includes('\0') || value.includes('\\')) return false;
  if (value.startsWith('/') || /^[a-zA-Z]:/.test(value)) return false;
  if (!value.toLowerCase().endsWith('.pdf')) return false;
  return value.split('/').every((segment) => segment && segment !== '.' && segment !== '..');
}

/** `初中/数学/人教版/数学七年级上册·人教版.pdf` → `数学七年级上册·人教版`. */
export function bookTitle(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1);
  return base.replace(/\.pdf$/i, '');
}

/** The file name a picked textbook is attached under. */
export function bookFileName(book: Pick<TextbookCatalogBook, 'path'>): string {
  return `${bookTitle(book.path)}.pdf`;
}

/** Tolerant reader of `catalog.json`: keeps the well-formed entries, skips the rest. */
export function parseTextbookCatalog(raw: unknown): TextbookCatalog {
  const root = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const snapshotDate = asString(root.snapshot_date);
  const rows = Array.isArray(root.books) ? root.books : [];
  const books: TextbookCatalogBook[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const path = asString(r.path);
    const stage = asString(r.stage);
    const subject = asString(r.subject);
    const edition = asString(r.edition);
    const grade = asNumber(r.grade);
    const bytes = asNumber(r.bytes);
    if (!path || !isValidBookPath(path) || !stage || !subject || !edition || grade === null)
      continue;
    if (bytes === null || bytes <= 0) continue;
    const parts = Array.isArray(r.parts)
      ? r.parts.filter(
          (p): p is string =>
            typeof p === 'string' && isValidBookPath(p.replace(/\.part\d+$/i, '.pdf')),
        )
      : [];
    books.push({
      path,
      stage,
      subject,
      grade,
      volume: asString(r.volume) ?? '',
      edition,
      status: asString(r.status) ?? '',
      pages: asNumber(r.pages),
      bytes,
      sha256: asString(r.sha256),
      source: asString(r.source),
      platformUrl: asString(r.platform_url),
      kebiaoUrl: asString(r.kebiao_url),
      parts,
      downloadUrl: asString(r.download_url),
      releaseAsset: asString(r.release_asset),
    });
  }
  return { snapshotDate, books };
}

/**
 * The whole PDF of a split volume on the library's GitHub releases, if the
 * catalog names one; only GitHub release URLs are accepted.
 */
export function textbookReleaseUrl(book: Pick<TextbookCatalogBook, 'downloadUrl'>): string | null {
  const url = book.downloadUrl?.trim();
  if (!url) return null;
  return /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/releases\/download\/[^/\s]+\/[^/\s]+$/.test(url)
    ? url
    : null;
}

/** Reads the state of a book from what is on disk and the upload limit. */
export function textbookState(
  book: Pick<TextbookCatalogBook, 'bytes' | 'parts' | 'downloadUrl'>,
  { local, maxBytes }: { local: boolean; maxBytes: number },
): TextbookState {
  if (book.bytes > maxBytes) return 'too_large';
  if (book.parts.length > 0 && !textbookReleaseUrl(book)) return 'parts';
  return local ? 'ready' : 'remote';
}

function stageRank(stage: string): number {
  const index = (TEXTBOOK_STAGES as readonly string[]).indexOf(stage);
  return index < 0 ? TEXTBOOK_STAGES.length : index;
}

function subjectRank(subject: string): number {
  const index = SUBJECT_ORDER.indexOf(subject);
  return index < 0 ? SUBJECT_ORDER.length : index;
}

/** Library order: stage, grade, subject, volume, edition. */
export function compareTextbooks(a: TextbookCatalogBook, b: TextbookCatalogBook): number {
  return (
    stageRank(a.stage) - stageRank(b.stage) ||
    a.grade - b.grade ||
    subjectRank(a.subject) - subjectRank(b.subject) ||
    a.subject.localeCompare(b.subject, 'zh-CN') ||
    (VOLUME_ORDER[a.volume] ?? 9) - (VOLUME_ORDER[b.volume] ?? 9) ||
    a.edition.localeCompare(b.edition, 'zh-CN')
  );
}

/** The catalog as the picker lists it. */
export function listTextbookListings(
  catalog: TextbookCatalog,
  { isPresent, maxBytes }: { isPresent: (path: string) => boolean; maxBytes: number },
): TextbookListing[] {
  return [...catalog.books].sort(compareTextbooks).map((book) => {
    const local = isPresent(book.path);
    return {
      path: book.path,
      title: bookTitle(book.path),
      stage: book.stage,
      subject: book.subject,
      grade: book.grade,
      volume: book.volume,
      edition: book.edition,
      status: book.status,
      pages: book.pages,
      bytes: book.bytes,
      source: book.source,
      kebiaoUrl: book.kebiaoUrl,
      platformUrl: book.platformUrl,
      local,
      state: textbookState(book, { local, maxBytes }),
    };
  });
}

/** The catalog entry for `path`, or `undefined` when the library does not list it. */
export function findTextbook(
  catalog: TextbookCatalog,
  path: string,
): TextbookCatalogBook | undefined {
  if (!isValidBookPath(path)) return undefined;
  return catalog.books.find((book) => book.path === path);
}
