import {
  Check,
  Column,
  CreateDateColumn,
  ForeignKeyConstraint,
  Index,
  PrimaryGeneratedColumn,
  Table,
} from '@frameleaf/sql-tools';
import type { Generated, Timestamp } from '@frameleaf/sql-tools';
import { PersonTable } from 'src/schema/tables/person.table.js';
import { TreePersonTable } from 'src/schema/tables/tree-person.table.js';

/**
 * FL-842 / FL-985: how two of an owner's people are related. Each end is either a library person
 * (`personGroupId`) or a face-less tree person (`treePersonId`), and every end is a composite reference
 * with `ownerId`, so a relationship always joins two people of the same owner and goes with either of them
 * (and so with the account) when they are deleted.
 *
 * One row per pair, whichever way round it is asked for:
 * - `parent`: left side is the parent of right side; "child" is the same row read from the other
 *   end. `parentRole` says which parent (mother, father or parent).
 * - `partner` and `sibling` have no direction: the smaller id is stored first.
 */
@Table('person_relationship')
@Index({
  name: 'person_relationship_pair_uq',
  expression: `"ownerId", LEAST(COALESCE("personGroupId", "treePersonId"), COALESCE("relatedPersonGroupId", "relatedTreePersonId")), GREATEST(COALESCE("personGroupId", "treePersonId"), COALESCE("relatedPersonGroupId", "relatedTreePersonId"))`,
  unique: true,
})
@Index({
  name: 'person_relationship_ownerId_relatedPersonGroupId_idx',
  columns: ['ownerId', 'relatedPersonGroupId'],
})
@Index({
  name: 'person_relationship_ownerId_treePersonId_idx',
  columns: ['ownerId', 'treePersonId'],
})
@Index({
  name: 'person_relationship_ownerId_relatedTreePersonId_idx',
  columns: ['ownerId', 'relatedTreePersonId'],
})
@ForeignKeyConstraint({
  name: 'person_relationship_ownerId_personGroupId_fkey',
  columns: ['ownerId', 'personGroupId'],
  referenceTable: () => PersonTable,
  referenceColumns: ['ownerId', 'personGroupId'],
  onDelete: 'CASCADE',
  onUpdate: 'CASCADE',
  index: false,
})
@ForeignKeyConstraint({
  name: 'person_relationship_ownerId_relatedPersonGroupId_fkey',
  columns: ['ownerId', 'relatedPersonGroupId'],
  referenceTable: () => PersonTable,
  referenceColumns: ['ownerId', 'personGroupId'],
  onDelete: 'CASCADE',
  onUpdate: 'CASCADE',
  index: false,
})
@ForeignKeyConstraint({
  name: 'person_relationship_ownerId_treePersonId_fkey',
  columns: ['ownerId', 'treePersonId'],
  referenceTable: () => TreePersonTable,
  referenceColumns: ['ownerId', 'id'],
  onDelete: 'CASCADE',
  onUpdate: 'CASCADE',
  index: false,
})
@ForeignKeyConstraint({
  name: 'person_relationship_ownerId_relatedTreePersonId_fkey',
  columns: ['ownerId', 'relatedTreePersonId'],
  referenceTable: () => TreePersonTable,
  referenceColumns: ['ownerId', 'id'],
  onDelete: 'CASCADE',
  onUpdate: 'CASCADE',
  index: false,
})
@Check({ name: 'person_relationship_kind_chk', expression: `"kind" IN ('parent', 'partner', 'sibling')` })
@Check({
  name: 'person_relationship_side_chk',
  expression: `("personGroupId" IS NOT NULL) <> ("treePersonId" IS NOT NULL)`,
})
@Check({
  name: 'person_relationship_related_side_chk',
  expression: `("relatedPersonGroupId" IS NOT NULL) <> ("relatedTreePersonId" IS NOT NULL)`,
})
@Check({
  name: 'person_relationship_not_self_chk',
  expression: `COALESCE("personGroupId", "treePersonId") <> COALESCE("relatedPersonGroupId", "relatedTreePersonId")`,
})
@Check({
  name: 'person_relationship_parentRole_chk',
  expression: `("kind" = 'parent' AND "parentRole" IN ('mother', 'father', 'parent')) OR ("kind" <> 'parent' AND "parentRole" IS NULL)`,
})
@Check({
  name: 'person_relationship_order_chk',
  expression: `"kind" = 'parent' OR COALESCE("personGroupId", "treePersonId") < COALESCE("relatedPersonGroupId", "relatedTreePersonId")`,
})
export class PersonRelationshipTable {
  @PrimaryGeneratedColumn()
  id!: Generated<string>;

  @Column({ type: 'uuid' })
  ownerId!: string;

  @Column({ type: 'uuid', nullable: true })
  personGroupId!: string | null;

  @Column({ type: 'uuid', nullable: true })
  relatedPersonGroupId!: string | null;

  @Column({ type: 'uuid', nullable: true })
  treePersonId!: string | null;

  @Column({ type: 'uuid', nullable: true })
  relatedTreePersonId!: string | null;

  @Column({ type: 'text' })
  kind!: string;

  @Column({ type: 'text', nullable: true })
  parentRole!: string | null;

  @CreateDateColumn()
  createdAt!: Generated<Timestamp>;
}
