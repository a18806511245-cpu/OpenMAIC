import { Readable } from 'node:stream';
import type { NextRequest } from 'next/server';

import { apiError } from '@/lib/server/api-response';
import { localTextbookFile, openTextbookStream } from '@/lib/server/textbooks/library';

export const dynamic = 'force-dynamic';

/** Streams a textbook PDF that is on disk, so the browser can attach it as a course material. */
export async function GET(req: NextRequest) {
  const bookPath = req.nextUrl.searchParams.get('path') ?? '';
  const found = localTextbookFile(bookPath);
  if ('error' in found) {
    return found.error === 'missing'
      ? apiError(
          'NOT_FOUND',
          409,
          'Textbook file is not downloaded yet',
          undefined,
          'not_downloaded',
        )
      : apiError('INVALID_REQUEST', 400, 'Unknown textbook path');
  }
  const body = Readable.toWeb(openTextbookStream(found.file)) as ReadableStream;
  return new Response(body, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Length': String(found.size),
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(found.name)}`,
      'Cache-Control': 'no-store',
    },
  });
}
