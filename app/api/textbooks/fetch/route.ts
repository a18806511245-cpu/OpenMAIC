import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { apiError } from '@/lib/server/api-response';
import { ensureLocalBook } from '@/lib/server/textbooks/library';

export const dynamic = 'force-dynamic';

const FAILURES: Record<string, { status: number; message: string }> = {
  not_found: { status: 404, message: 'Unknown textbook path' },
  too_large: { status: 413, message: 'Textbook exceeds the material upload limit' },
  parts: { status: 400, message: 'Textbook is stored in parts and cannot be fetched' },
  download_failed: { status: 502, message: 'Could not download the textbook' },
  checksum_failed: { status: 502, message: 'Downloaded textbook failed its checksum' },
};

/** Downloads a textbook PDF into the library folder (once), verifying its SHA-256. */
export async function POST(req: NextRequest) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return apiError('INVALID_REQUEST', 400, 'Expected a JSON body');
  }
  const bookPath =
    body && typeof body === 'object' && typeof (body as { path?: unknown }).path === 'string'
      ? (body as { path: string }).path
      : '';
  if (!bookPath) return apiError('INVALID_REQUEST', 400, 'Missing textbook path');
  const result = await ensureLocalBook(bookPath);
  if (result.ok) return NextResponse.json({ success: true, already: result.already });
  const failure = FAILURES[result.reason] ?? FAILURES.download_failed;
  return apiError('UPSTREAM_ERROR', failure.status, failure.message, undefined, result.reason);
}
