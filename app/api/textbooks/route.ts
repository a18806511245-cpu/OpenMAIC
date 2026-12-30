import { NextResponse } from 'next/server';

import { apiSuccess } from '@/lib/server/api-response';
import { MATERIAL_DOCUMENT_UPLOAD_LIMIT } from '@/lib/server/materials/upload-limits';
import {
  listTextbooks,
  textbookLibraryStatus,
  TEXTBOOK_LIBRARY_REPO,
} from '@/lib/server/textbooks/library';

// Answered per request from the library folder on disk, never prerendered.
export const dynamic = 'force-dynamic';

/**
 * The textbook library for the picker: `{ configured, snapshotDate, maxBytes,
 * repo, books }`. `books` is empty when no library folder is configured.
 */
export async function GET() {
  try {
    const status = textbookLibraryStatus();
    const books = status.configured ? listTextbooks() : [];
    return apiSuccess({
      configured: status.configured,
      snapshotDate: status.snapshotDate,
      maxBytes: MATERIAL_DOCUMENT_UPLOAD_LIMIT,
      repo: TEXTBOOK_LIBRARY_REPO,
      books,
    });
  } catch {
    return NextResponse.json({
      success: true,
      configured: false,
      snapshotDate: null,
      maxBytes: MATERIAL_DOCUMENT_UPLOAD_LIMIT,
      repo: TEXTBOOK_LIBRARY_REPO,
      books: [],
    });
  }
}
