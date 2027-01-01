import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable, finalize } from 'rxjs';
import type { AuthRequest } from 'src/middleware/auth.guard.js';
import { noteOwnChange } from 'src/utils/own-changes.js';

/**
 * Requests that change no photo, person, tag or place: a long question, locking and unlocking the session, and saved
 * preferences. Who may see what, in the last two, is part of what a read is kept by.
 */
const CHANGES_NOTHING = /^\/(?:api\/)?(?:search|auth|notifications|sync|users\/me\/preferences)(?:\/|$)/;

/** Notes who changed something, before they are answered (`libraryRead`). Anything unsure counts as a change. */
@Injectable()
export class OwnChangeInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }
    const { method, path, user } = context.switchToHttp().getRequest<AuthRequest>();
    if (!user || method === 'GET' || method === 'HEAD' || CHANGES_NOTHING.test(path)) {
      return next.handle();
    }
    const note = () => noteOwnChange(user.user.id);
    note(); // a long request shows its first changes before it ends
    return next.handle().pipe(finalize(note));
  }
}
