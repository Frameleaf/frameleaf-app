import { type CanActivate, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { arePrintStoreAvailable, arePrintsAvailable } from 'src/utils/print-lab.js';

/** FL-754: no print route answers until a print partner is set up (`arePrintsAvailable`). */
@Injectable()
export class PrintsGuard implements CanActivate {
  constructor(private config: ConfigRepository) {}

  canActivate(): boolean {
    if (!arePrintsAvailable(this.config.getEnv().environment)) {
      throw new NotFoundException('Prints are not available on this server');
    }
    return true;
  }
}

/** FL-1069: Clients Print Store routes stay gated off in Production until real Cloud checkout is wired. */
@Injectable()
export class PrintStoreGuard implements CanActivate {
  constructor(private config: ConfigRepository) {}

  canActivate(): boolean {
    if (!arePrintStoreAvailable(this.config.getEnv().environment)) {
      throw new NotFoundException('Clients print store is not available on this server');
    }
    return true;
  }
}
