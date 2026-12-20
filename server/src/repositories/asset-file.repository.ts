import { Injectable } from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import type { Kysely } from 'kysely';
import { AssetFileSearchDto } from 'src/dtos/asset-file.dto.js';
import { DB } from 'src/schema/index.js';

const OPTIONAL_FILTERS = ['type', 'isEdited', 'isProgressive', 'isTransparent'] as const;

@Injectable()
export class AssetFileRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  get(id: string) {
    return this.db.selectFrom('asset_file').where('id', '=', id).selectAll().executeTakeFirst();
  }

  search(criteria: AssetFileSearchDto) {
    let builder = this.db.selectFrom('asset_file').where('assetId', '=', criteria.assetId).selectAll();

    for (const column of OPTIONAL_FILTERS) {
      const candidate = criteria[column];
      if (candidate !== undefined) {
        builder = builder.where(column, '=', candidate);
      }
    }

    return builder.execute();
  }

  async delete(id: string): Promise<boolean> {
    const outcome = await this.db.deleteFrom('asset_file').where('id', '=', id).executeTakeFirst();
    return Number(outcome.numDeletedRows) === 1;
  }
}
