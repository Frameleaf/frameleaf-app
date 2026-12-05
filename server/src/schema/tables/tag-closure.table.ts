import { ForeignKeyColumn, Table } from '@frameleaf/sql-tools';
import { TimelineChangeTrigger } from 'src/decorators.js';
import { TagTable } from 'src/schema/tables/tag.table.js';

@Table('tag_closure')
@TimelineChangeTrigger('tag_closure_timeline_change')
export class TagClosureTable {
  @ForeignKeyColumn(() => TagTable, { primary: true, onDelete: 'CASCADE', onUpdate: 'NO ACTION', index: true })
  id_ancestor!: string;

  @ForeignKeyColumn(() => TagTable, { primary: true, onDelete: 'CASCADE', onUpdate: 'NO ACTION', index: true })
  id_descendant!: string;
}
