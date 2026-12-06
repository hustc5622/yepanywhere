import type { GlobalSessionItem } from "../api/client";

type SessionOrderKey = Pick<
  GlobalSessionItem,
  "id" | "updatedAt" | "isStarred" | "isProviderPinned"
>;

type SessionAgeKey = Pick<
  GlobalSessionItem,
  "updatedAt" | "isStarred" | "isProviderPinned"
>;

/**
 * Pin tier: Yep's own pin first, then a pin made in the provider's app (Cursor
 * App), then everything else. A session pinned in both places counts as a Yep
 * pin.
 */
function pinRank(session: SessionOrderKey): number {
  if (session.isStarred) return 0;
  if (session.isProviderPinned) return 1;
  return 2;
}

/** Whether a session is pinned in Yep or in its provider's app. */
export function isSessionPinnedAnywhere(
  session: Pick<GlobalSessionItem, "isStarred" | "isProviderPinned">,
): boolean {
  return Boolean(session.isStarred || session.isProviderPinned);
}

function updatedAtMs(session: SessionOrderKey): number {
  const timestamp = new Date(session.updatedAt).getTime();
  return Number.isFinite(timestamp) ? timestamp : Number.NEGATIVE_INFINITY;
}

/**
 * Keep pinned sessions above ordinary sessions while retaining recency order
 * inside each tier. `isStarred` is the legacy storage name for Yep's pin bit;
 * provider-app pins (`isProviderPinned`) sit between Yep pins and the rest.
 */
export function compareSessionsByPinAndUpdatedAt(
  a: SessionOrderKey,
  b: SessionOrderKey,
): number {
  const rankDiff = pinRank(a) - pinRank(b);
  if (rankDiff !== 0) return rankDiff;

  const aUpdatedAt = updatedAtMs(a);
  const bUpdatedAt = updatedAtMs(b);
  if (aUpdatedAt !== bUpdatedAt) return bUpdatedAt - aUpdatedAt;

  return a.id.localeCompare(b.id);
}

/**
 * Keep pins visible regardless of the ordinary recency window. The server
 * deliberately backfills old pins into the response, so applying the age
 * cutoff to them again on the client would silently discard that coverage.
 */
export function isSessionVisibleInAgeWindow(
  session: SessionAgeKey,
  days: number,
  nowMs = Date.now(),
): boolean {
  if (isSessionPinnedAnywhere(session)) return true;

  const timestamp = new Date(session.updatedAt).getTime();
  if (!Number.isFinite(timestamp)) return true;

  return timestamp >= nowMs - days * 24 * 60 * 60 * 1000;
}
