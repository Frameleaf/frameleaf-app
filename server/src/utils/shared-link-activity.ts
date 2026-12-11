import { createHash, randomBytes } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { AuthCookie } from 'src/enum.js';

/** FL-915: visits from one address within this long of each other are one view of a link. */
export const SHARED_LINK_VIEW_WINDOW_MS = 30 * 60 * 1000;

/** The most visits remembered at once; past it the oldest are forgotten, so a flood cannot grow the memory. */
const MAX_REMEMBERED_VISITS = 50_000;

const utcDay = (now: number) => Math.floor(now / 86_400_000);

/**
 * FL-915: tells a link's first visit from its repeats, so reloading a shared page does not add views.
 *
 * A visitor is remembered as a hash of the link, their address and a random salt. The salt is made in
 * this process, is never written anywhere and is replaced every day (UTC), when everything remembered is
 * dropped with it: an address cannot be worked out from a hash, and a hash of one day says nothing on
 * the next. Neither the address nor the hash is stored in the database or logged; the hashes live only
 * in this process's memory and are gone on a restart (a visit soon after one may then count again).
 */
export class SharedLinkVisitTracker {
  private salt = randomBytes(32);
  private day: number | undefined;
  /** Visitor hash to when that visitor last opened the link. */
  private seen = new Map<string, number>();

  /** Whether this visit is a new view of the link; a visit, counted or not, keeps the visitor's window open. */
  isNewVisit(sharedLinkId: string, address: string, now = Date.now()): boolean {
    this.rotate(now);
    const visitor = createHash('sha256')
      .update(this.salt)
      .update(sharedLinkId)
      .update('\n')
      .update(address)
      .digest('base64');
    const last = this.seen.get(visitor);
    // put again at the end: the map stays ordered by last visit, oldest first
    this.seen.delete(visitor);
    this.seen.set(visitor, now);
    this.forgetOld(now);
    return last === undefined || now - last >= SHARED_LINK_VIEW_WINDOW_MS;
  }

  private rotate(now: number) {
    const day = utcDay(now);
    if (this.day !== day) {
      this.day = day;
      this.salt = randomBytes(32);
      this.seen.clear();
    }
  }

  private forgetOld(now: number) {
    for (const [visitor, at] of this.seen) {
      if (this.seen.size <= MAX_REMEMBERED_VISITS && now - at < SHARED_LINK_VIEW_WINDOW_MS) {
        break;
      }
      this.seen.delete(visitor);
    }
  }
}

/** One for the process: every service that counts views shares it. */
export const sharedLinkVisits = new SharedLinkVisitTracker();

/** What a request tells about who is opening a link; none of it is kept. */
export type SharedLinkVisitor = {
  /** The address the request came from, used only to tell a repeat visit. */
  address?: string;
  /** The session cookie sent along, if any: how the link's owner is recognised. */
  sessionToken?: string;
};

type VisitorRequest = { cookies?: Record<string, string>; headers: IncomingHttpHeaders };

/** The session cookie a request carries, if any. Only ever looked up to see whether it is the link owner's. */
export const sessionTokenOf = (request: Pick<VisitorRequest, 'cookies'>): string | undefined =>
  request.cookies?.[AuthCookie.AccessToken] || undefined;

/**
 * FL-915: who is saving a file, for the download count; undefined when the request is not a download to
 * count. A shared page also reads an original to show it (a photo zoomed in, a video played): the browser
 * says so (`Sec-Fetch-Dest`), and that is a view of the page, not a download. Neither is the rest of a file
 * asked for in parts. The address only tells one visitor's downloads apart and is not kept.
 */
export const downloadVisitorOf = (request: VisitorRequest, address?: string): SharedLinkVisitor | undefined => {
  const destination = request.headers['sec-fetch-dest'];
  if (destination === 'image' || destination === 'video' || destination === 'audio') {
    return;
  }
  const range = request.headers.range;
  if (range && !/^bytes=0-/.test(range.trim())) {
    return;
  }
  return { address: address || undefined, sessionToken: sessionTokenOf(request) };
};
