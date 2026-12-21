import * as sql from '@frameleaf/sql-tools';
import * as schema from 'src/decorators.js';
import { TagTable } from 'src/schema/tables/tag.table.js';

/** Frameleaf 1.4.0 transitive closure table supporting hierarchical tag queries. */
@sql.Table({ name: 'tag_closure' })
@schema.TimelineChangeTrigger('tag_closure_timeline_change')
export class TagClosureTable {
  @sql.ForeignKeyColumn(() => TagTable, {
    primary: true,
    onDelete: 'CASCADE',
    onUpdate: 'NO ACTION',
    index: true,
  })
  id_ancestor!: string;

  @sql.ForeignKeyColumn(() => TagTable, {
    primary: true,
    onDelete: 'CASCADE',
    onUpdate: 'NO ACTION',
    index: true,
  })
  id_descendant!: string;
}
