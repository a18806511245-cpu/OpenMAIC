'use client';

/**
 * Textbooks from the China-Textbook-New library (grades 1–9), picked from the
 * home composer and attached to the course as a material. A book whose PDF is
 * not on the server yet is downloaded first (`POST /api/textbooks/fetch`), then
 * streamed back (`GET /api/textbooks/file`) and handed over as a File — the
 * same path a file chosen from disk takes.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { BookOpen, Download, ExternalLink, Loader2, Search } from 'lucide-react';

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useI18n } from '@/lib/hooks/use-i18n';
import { formatBytes } from '@/lib/generation-run-client/api';
import { cn } from '@/lib/utils';
import type { TextbookListing, TextbookState } from '@/lib/textbooks/catalog';

interface TextbookCatalogResponse {
  configured?: boolean;
  snapshotDate?: string | null;
  maxBytes?: number;
  books?: TextbookListing[];
}

export interface TextbookPickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The picked textbook as a PDF file, ready to be attached as a course material. */
  onPick: (file: File) => void;
}

const ALL = 'all';
const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;

const STATE_LABEL: Record<TextbookState, string> = {
  ready: 'textbooks.stateReady',
  remote: 'textbooks.stateRemote',
  too_large: 'textbooks.stateTooLarge',
  parts: 'textbooks.stateParts',
};

const STATE_BADGE: Record<TextbookState, string> = {
  ready: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300',
  remote: 'bg-muted text-muted-foreground',
  too_large: 'bg-amber-50 text-amber-700 dark:bg-amber-950/30 dark:text-amber-300',
  parts: 'bg-amber-50 text-amber-700 dark:bg-amber-950/30 dark:text-amber-300',
};

const FAILURE_KEYS: Record<string, string> = {
  not_found: 'textbooks.fetchFailed',
  too_large: 'textbooks.stateTooLarge',
  parts: 'textbooks.stateParts',
  download_failed: 'textbooks.fetchFailed',
  checksum_failed: 'textbooks.checksumFailed',
};

function byLocale(a: string, b: string): number {
  return a.localeCompare(b, 'zh-CN');
}

export function TextbookPicker({ open, onOpenChange, onPick }: TextbookPickerProps) {
  const { t, locale } = useI18n();
  const [books, setBooks] = useState<TextbookListing[]>([]);
  const [configured, setConfigured] = useState(true);
  const [maxBytes, setMaxBytes] = useState(DEFAULT_MAX_BYTES);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [stage, setStage] = useState(ALL);
  const [subject, setSubject] = useState(ALL);
  const [edition, setEdition] = useState(ALL);
  const [grade, setGrade] = useState(ALL);
  const [query, setQuery] = useState('');
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setLoadFailed(false);
    setActionError(null);
    fetch('/api/textbooks')
      .then((res) => {
        if (!res.ok) throw new Error(String(res.status));
        return res.json() as Promise<TextbookCatalogResponse>;
      })
      .then((data) => {
        if (cancelled) return;
        setConfigured(data.configured !== false);
        setMaxBytes(typeof data.maxBytes === 'number' ? data.maxBytes : DEFAULT_MAX_BYTES);
        setBooks(Array.isArray(data.books) ? data.books : []);
      })
      .catch(() => {
        if (!cancelled) setLoadFailed(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const stages = useMemo(() => [...new Set(books.map((b) => b.stage))], [books]);
  const subjects = useMemo(
    () =>
      [
        ...new Set(books.filter((b) => stage === ALL || b.stage === stage).map((b) => b.subject)),
      ].sort(byLocale),
    [books, stage],
  );
  // A selection the filters above no longer offer falls back to "all" by itself.
  const activeSubject = subject === ALL || subjects.includes(subject) ? subject : ALL;
  const editions = useMemo(
    () =>
      [
        ...new Set(
          books
            .filter(
              (b) =>
                (stage === ALL || b.stage === stage) &&
                (activeSubject === ALL || b.subject === activeSubject),
            )
            .map((b) => b.edition),
        ),
      ].sort(byLocale),
    [books, stage, activeSubject],
  );
  const activeEdition = edition === ALL || editions.includes(edition) ? edition : ALL;
  const grades = useMemo(
    () =>
      [
        ...new Set(
          books
            .filter(
              (b) =>
                (stage === ALL || b.stage === stage) &&
                (activeSubject === ALL || b.subject === activeSubject) &&
                (activeEdition === ALL || b.edition === activeEdition),
            )
            .map((b) => b.grade),
        ),
      ].sort((a, b) => a - b),
    [books, stage, activeSubject, activeEdition],
  );
  const activeGrade = grade === ALL || grades.includes(Number(grade)) ? grade : ALL;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return books.filter(
      (b) =>
        (stage === ALL || b.stage === stage) &&
        (activeSubject === ALL || b.subject === activeSubject) &&
        (activeEdition === ALL || b.edition === activeEdition) &&
        (activeGrade === ALL || String(b.grade) === activeGrade) &&
        (!q || `${b.title} ${b.edition} ${b.subject} ${b.status}`.toLowerCase().includes(q)),
    );
  }, [books, stage, activeSubject, activeEdition, activeGrade, query]);

  const limitText = formatBytes(maxBytes, locale);

  const pick = useCallback(
    async (book: TextbookListing) => {
      if (busyPath) return;
      setActionError(null);
      setBusyPath(book.path);
      try {
        if (book.state === 'remote') {
          const res = await fetch('/api/textbooks/fetch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: book.path }),
          });
          if (!res.ok) {
            const data = (await res.json().catch(() => null)) as { reason?: string } | null;
            const key = FAILURE_KEYS[data?.reason ?? ''] ?? 'textbooks.fetchFailed';
            throw new Error(t(key, { size: limitText }));
          }
        }
        const res = await fetch(`/api/textbooks/file?path=${encodeURIComponent(book.path)}`);
        if (!res.ok) throw new Error(t('textbooks.pickFailed'));
        const blob = await res.blob();
        onPick(new File([blob], `${book.title}.pdf`, { type: 'application/pdf' }));
        onOpenChange(false);
      } catch (error) {
        setActionError(
          error instanceof Error && error.message ? error.message : t('textbooks.pickFailed'),
        );
      } finally {
        setBusyPath(null);
      }
    },
    [busyPath, limitText, onOpenChange, onPick, t],
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busyPath) onOpenChange(next);
      }}
    >
      <DialogContent
        data-testid="textbook-picker"
        className="flex max-h-[85vh] w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-[720px]"
      >
        <DialogHeader className="border-b px-5 pt-5 pb-3 pr-12">
          <DialogTitle className="flex items-center gap-2 text-base">
            <BookOpen className="size-4" />
            {t('textbooks.title')}
          </DialogTitle>
          <DialogDescription className="text-xs">{t('textbooks.subtitle')}</DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-center gap-2 border-b px-5 py-3">
          <div className="relative min-w-[160px] flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              data-testid="textbook-search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('textbooks.search')}
              className="h-8 pl-8 text-xs"
            />
          </div>
          <Select value={stage} onValueChange={setStage}>
            <SelectTrigger
              aria-label={t('textbooks.stage')}
              data-testid="textbook-stage"
              className="h-8 w-auto min-w-[92px] text-xs"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>{t('textbooks.allStages')}</SelectItem>
              {stages.map((s) => (
                <SelectItem key={s} value={s}>
                  {s}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={activeSubject} onValueChange={setSubject}>
            <SelectTrigger
              aria-label={t('textbooks.subject')}
              data-testid="textbook-subject"
              className="h-8 w-auto min-w-[92px] text-xs"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>{t('textbooks.allSubjects')}</SelectItem>
              {subjects.map((s) => (
                <SelectItem key={s} value={s}>
                  {s}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={activeEdition} onValueChange={setEdition}>
            <SelectTrigger
              aria-label={t('textbooks.edition')}
              data-testid="textbook-edition"
              className="h-8 w-auto min-w-[92px] text-xs"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>{t('textbooks.allEditions')}</SelectItem>
              {editions.map((e) => (
                <SelectItem key={e} value={e}>
                  {e}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={activeGrade} onValueChange={setGrade}>
            <SelectTrigger
              aria-label={t('textbooks.grade')}
              data-testid="textbook-grade"
              className="h-8 w-auto min-w-[92px] text-xs"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>{t('textbooks.allGrades')}</SelectItem>
              {grades.map((g) => (
                <SelectItem key={g} value={String(g)}>
                  {t('textbooks.gradeLabel', { grade: g })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="min-h-[220px] flex-1 overflow-y-auto px-2 py-2" data-testid="textbook-list">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              {t('common.loading')}
            </div>
          ) : loadFailed ? (
            <p className="py-10 text-center text-xs text-muted-foreground">
              {t('textbooks.loadFailed')}
            </p>
          ) : !configured ? (
            <p className="px-6 py-10 text-center text-xs text-muted-foreground">
              {t('textbooks.notConfigured')}
            </p>
          ) : filtered.length === 0 ? (
            <p className="py-10 text-center text-xs text-muted-foreground">
              {t('textbooks.empty')}
            </p>
          ) : (
            filtered.map((book) => {
              const unavailable = book.state === 'too_large' || book.state === 'parts';
              const busy = busyPath === book.path;
              return (
                <div
                  key={book.path}
                  data-testid="textbook-item"
                  data-path={book.path}
                  data-state={book.state}
                  className="flex items-center gap-1 rounded-lg pr-2 hover:bg-muted/60"
                >
                  <button
                    type="button"
                    disabled={unavailable || !!busyPath}
                    onClick={() => void pick(book)}
                    className={cn(
                      'flex min-w-0 flex-1 items-center gap-3 rounded-lg px-3 py-2 text-left',
                      unavailable ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-sm font-medium">{book.title}</span>
                        <span
                          className={cn(
                            'rounded-full px-1.5 py-0.5 text-[10px] leading-none whitespace-nowrap',
                            STATE_BADGE[book.state],
                          )}
                        >
                          {busy && book.state === 'remote'
                            ? t('textbooks.downloading')
                            : t(STATE_LABEL[book.state], { size: limitText })}
                        </span>
                      </div>
                      <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
                        {book.stage} · {t('textbooks.gradeLabel', { grade: book.grade })} ·{' '}
                        {book.pages ?? '—'} {t('textbooks.pagesUnit')} ·{' '}
                        {formatBytes(book.bytes, locale)} · {book.status}
                      </div>
                    </div>
                    {busy ? (
                      <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" />
                    ) : !unavailable ? (
                      book.state === 'remote' ? (
                        <Download className="size-4 shrink-0 text-muted-foreground" />
                      ) : (
                        <BookOpen className="size-4 shrink-0 text-muted-foreground" />
                      )
                    ) : null}
                  </button>
                  {book.kebiaoUrl && (
                    <a
                      href={book.kebiaoUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={t('textbooks.kebiaoLink')}
                      aria-label={t('textbooks.kebiaoLink')}
                      className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      <ExternalLink className="size-3.5" />
                    </a>
                  )}
                </div>
              );
            })
          )}
        </div>

        {actionError && (
          <p
            role="alert"
            data-testid="textbook-error"
            className="border-t bg-amber-50 px-5 py-2 text-xs text-amber-700 dark:bg-amber-950/30 dark:text-amber-300"
          >
            {actionError}
          </p>
        )}

        <div className="flex items-center justify-between gap-3 border-t px-5 py-2.5 text-[11px] text-muted-foreground">
          <span>{t('textbooks.footnote')}</span>
          {!loading && !loadFailed && configured && (
            <span className="shrink-0 whitespace-nowrap">
              {t('textbooks.count', { count: filtered.length, total: books.length })}
            </span>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
