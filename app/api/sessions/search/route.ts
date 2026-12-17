import { NextResponse } from "next/server";
import { listAllSessions } from "@/lib/session-reader";
import { readArchivedIds } from "@/lib/session-archive";
import {
  createSearchIndex,
  searchIndex,
  syncSearchIndex,
  SYNC_INTERVAL_MS,
  type SearchIndex,
} from "@/lib/session-search";

export const dynamic = "force-dynamic";

// The index lives on `globalThis` because Next.js re-evaluates route modules on
// hot reload; a module-level Map would be rebuilt on every save, turning each
// search into a full re-read of every session on disk.
declare global {
  var __ompWebSearchIndex: SearchIndex | undefined;
}

function getIndex(): SearchIndex {
  if (!globalThis.__ompWebSearchIndex) globalThis.__ompWebSearchIndex = createSearchIndex();
  return globalThis.__ompWebSearchIndex;
}

// GET /api/sessions/search?q=... — user messages across every session.
export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const query = searchParams.get("q") ?? "";
  if (query.trim().length === 0) {
    return NextResponse.json({ hits: [] }, { headers: { "Cache-Control": "no-store" } });
  }

  try {
    const index = getIndex();
    const archived = readArchivedIds();
    // Syncing stats every session file, which is the expensive half of a search.
    // The index only needs to notice recent edits, so it is refreshed on a short
    // interval instead of per keystroke.
    if (Date.now() - index.syncedAt >= SYNC_INTERVAL_MS) {
      const sessions = await listAllSessions();
      // Archived sessions stay searchable: archiving hides a row, it does not
      // delete history the user may still need to find.
      syncSearchIndex(index, sessions.filter((session) => session.transient !== true));
      index.syncedAt = Date.now();
    }

    const hits = searchIndex(index, query).map((hit) => {
      const archivedHit = archived.has(hit.sessionId);
      return archivedHit ? { ...hit, archived: true } : hit;
    });
    return NextResponse.json({ hits }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json(
      { error: String(error) },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
