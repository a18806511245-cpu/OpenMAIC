import { describe, expect, it } from 'vitest';

import {
  bookFileName,
  bookTitle,
  findTextbook,
  isValidBookPath,
  listTextbookListings,
  parseTextbookCatalog,
  textbookReleaseUrl,
  textbookState,
  type TextbookCatalog,
} from '@/lib/textbooks/catalog';

const MB = 1024 * 1024;

const row = (over: Record<string, unknown> = {}) => ({
  path: '初中/数学/人教版/数学七年级上册·人教版.pdf',
  stage: '初中',
  subject: '数学',
  grade: 7,
  volume: '上册',
  edition: '人教版',
  status: '2022 课标修订版',
  pages: 202,
  bytes: 19 * MB,
  sha256: 'abc',
  source: '国家中小学智慧教育平台',
  platform_url: 'https://example.test/platform',
  kebiao_url: null,
  ...over,
});

const catalogOf = (books: Record<string, unknown>[]): TextbookCatalog =>
  parseTextbookCatalog({ snapshot_date: '2026-12-21', books });

describe('isValidBookPath', () => {
  it('accepts a repository-relative PDF path', () => {
    expect(isValidBookPath('初中/数学/人教版/数学七年级上册·人教版.pdf')).toBe(true);
  });

  it.each([
    '',
    '../secret.pdf',
    '初中/../../secret.pdf',
    '/etc/passwd.pdf',
    'C:/x.pdf',
    '初中\\数学\\a.pdf',
    '初中/数学/a.txt',
    '初中/数学/../a.pdf',
  ])('rejects %j', (path) => {
    expect(isValidBookPath(path)).toBe(false);
  });
});

describe('bookTitle / bookFileName', () => {
  it('strips the folder and the .pdf suffix', () => {
    const path = '初中/数学/人教版/数学七年级上册·人教版.pdf';
    expect(bookTitle(path)).toBe('数学七年级上册·人教版');
    expect(bookFileName({ path })).toBe('数学七年级上册·人教版.pdf');
  });
});

describe('parseTextbookCatalog', () => {
  it('reads the snapshot date and the well-formed books', () => {
    const catalog = parseTextbookCatalog({
      snapshot_date: '2026-12-21',
      books: [row(), { path: 'no-stage.pdf' }, null, row({ path: '../../evil.pdf' })],
    });
    expect(catalog.snapshotDate).toBe('2026-12-21');
    expect(catalog.books).toHaveLength(1);
    expect(catalog.books[0]).toMatchObject({
      path: '初中/数学/人教版/数学七年级上册·人教版.pdf',
      grade: 7,
      pages: 202,
      parts: [],
      downloadUrl: null,
      releaseAsset: null,
    });
  });

  it('keeps the parts and the release file of a split volume', () => {
    const path = '初中/数学/北京版/数学七年级下册·北京版.pdf';
    const releaseUrl =
      'https://github.com/NBrangerF/China-Textbook-New/releases/download/big-files/junior-math-bj-g7-2.pdf';
    const catalog = catalogOf([
      row({
        path,
        parts: [`${path}.part1`, `${path}.part2`],
        download_url: releaseUrl,
        release_asset: 'junior-math-bj-g7-2.pdf',
        bytes: 177 * MB,
      }),
    ]);
    expect(catalog.books[0]).toMatchObject({
      parts: [`${path}.part1`, `${path}.part2`],
      downloadUrl: releaseUrl,
      releaseAsset: 'junior-math-bj-g7-2.pdf',
    });
  });

  it('tolerates a missing or malformed payload', () => {
    expect(parseTextbookCatalog(null)).toEqual({ snapshotDate: null, books: [] });
    expect(parseTextbookCatalog({ books: 'nope' })).toEqual({ snapshotDate: null, books: [] });
  });
});

describe('textbookReleaseUrl', () => {
  it('accepts a GitHub release download URL', () => {
    expect(
      textbookReleaseUrl({
        downloadUrl:
          'https://github.com/NBrangerF/China-Textbook-New/releases/download/big-files/junior-science-zj-g7-1.pdf',
      }),
    ).toBe(
      'https://github.com/NBrangerF/China-Textbook-New/releases/download/big-files/junior-science-zj-g7-1.pdf',
    );
  });

  it.each([
    null,
    '',
    'http://github.com/NBrangerF/China-Textbook-New/releases/download/big-files/a.pdf',
    'https://example.test/NBrangerF/China-Textbook-New/releases/download/big-files/a.pdf',
    'https://github.com/NBrangerF/China-Textbook-New/releases/download/big-files/',
    'https://github.com/NBrangerF/China-Textbook-New/releases/download/big-files/a b.pdf',
  ])('rejects %j', (downloadUrl) => {
    expect(textbookReleaseUrl({ downloadUrl })).toBeNull();
  });
});

describe('textbookState', () => {
  const book = (
    over: Partial<{ bytes: number; parts: string[]; downloadUrl: string | null }> = {},
  ) => ({
    bytes: 19 * MB,
    parts: [],
    downloadUrl: null,
    ...over,
  });
  const releaseUrl =
    'https://github.com/NBrangerF/China-Textbook-New/releases/download/big-files/junior-science-zj-g7-1.pdf';

  it('is ready when the file is on disk and fits the limit', () => {
    expect(textbookState(book(), { local: true, maxBytes: 50 * MB })).toBe('ready');
  });

  it('is remote when the file still has to be downloaded', () => {
    expect(textbookState(book(), { local: false, maxBytes: 50 * MB })).toBe('remote');
  });

  it('is too large over the upload limit, even when the file is on disk', () => {
    expect(textbookState(book({ bytes: 61 * MB }), { local: true, maxBytes: 50 * MB })).toBe(
      'too_large',
    );
  });

  it('is remote for a split volume with a release file, once the limit allows it', () => {
    const split = book({ bytes: 177 * MB, parts: ['a.pdf.part1'], downloadUrl: releaseUrl });
    expect(textbookState(split, { local: false, maxBytes: 400 * MB })).toBe('remote');
    expect(textbookState(split, { local: true, maxBytes: 400 * MB })).toBe('ready');
  });

  it('is too large for a split volume over the upload limit', () => {
    expect(
      textbookState(book({ bytes: 177 * MB, parts: ['a.pdf.part1'], downloadUrl: releaseUrl }), {
        local: false,
        maxBytes: 50 * MB,
      }),
    ).toBe('too_large');
  });

  it('is parts when the volume is stored in pieces with no whole-file download', () => {
    expect(
      textbookState(book({ bytes: 30 * MB, parts: ['a.pdf.part1'] }), {
        local: false,
        maxBytes: 50 * MB,
      }),
    ).toBe('parts');
  });
});

describe('listTextbookListings', () => {
  it('lists in library order with title, locality and state', () => {
    const catalog = catalogOf([
      row({ path: '初中/数学/人教版/数学七年级下册·人教版.pdf', volume: '下册', bytes: 28 * MB }),
      row({ path: '初中/数学/人教版/数学七年级上册·人教版.pdf' }),
      row({
        path: '初中/语文/统编版/语文七年级上册·统编版.pdf',
        subject: '语文',
        edition: '统编版',
      }),
      row({
        path: '小学/数学/人教版/数学一年级上册·人教版.pdf',
        stage: '小学',
        grade: 1,
      }),
      row({
        path: '初中/数学/北京版/数学七年级上册·北京版.pdf',
        edition: '北京版',
        bytes: 27.3 * MB,
      }),
    ]);
    const listings = listTextbookListings(catalog, {
      isPresent: (path) => path.endsWith('数学七年级上册·人教版.pdf'),
      maxBytes: 50 * MB,
    });
    expect(listings.map((b) => b.title)).toEqual([
      '数学一年级上册·人教版',
      '语文七年级上册·统编版',
      '数学七年级上册·北京版',
      '数学七年级上册·人教版',
      '数学七年级下册·人教版',
    ]);
    const ready = listings.find((b) => b.title === '数学七年级上册·人教版');
    expect(ready).toMatchObject({ local: true, state: 'ready', pages: 202 });
    const remote = listings.find((b) => b.title === '数学七年级上册·北京版');
    expect(remote).toMatchObject({ local: false, state: 'remote' });
  });
});

describe('findTextbook', () => {
  const catalog = catalogOf([row()]);

  it('finds a listed book by its exact path', () => {
    expect(findTextbook(catalog, '初中/数学/人教版/数学七年级上册·人教版.pdf')?.grade).toBe(7);
  });

  it('returns undefined for an unknown or unsafe path', () => {
    expect(findTextbook(catalog, '初中/数学/人教版/不存在.pdf')).toBeUndefined();
    expect(findTextbook(catalog, '../初中/数学/人教版/数学七年级上册·人教版.pdf')).toBeUndefined();
  });
});
