import * as sql from '@frameleaf/sql-tools';

const EARTHCOORD_INDEX: sql.IndexOptions = {
  name: 'geodata_community_earthcoord_idx',
  using: 'gist',
  expression: 'll_to_earth_public(latitude, longitude)',
};

/**
 * FL-2487: the communities inside cities, such as Bowness in Calgary, from the bundled GeoNames list. They are kept
 * apart from `geodata_places` so that nothing that looks for the nearest city can ever find one. Australia has none:
 * there a photo's `city` already is its suburb.
 */
@sql.Table({ name: 'geodata_community', primaryConstraintName: 'geodata_community_pkey' })
@sql.Index(EARTHCOORD_INDEX)
export class GeodataCommunityTable {
  /** The GeoNames id. */
  @sql.PrimaryColumn({ type: 'integer' })
  id!: number;

  @sql.Column({ type: 'character varying', length: 200 })
  name!: string;

  @sql.Column({ type: 'double precision' })
  latitude!: number;

  @sql.Column({ type: 'double precision' })
  longitude!: number;

  @sql.Column({ type: 'character', length: 2 })
  countryCode!: string;

  @sql.Column({ type: 'character varying', nullable: true })
  admin1Name!: string | null;

  @sql.Column({ type: 'character varying', nullable: true })
  alternateNames!: string | null;

  /** The city a photo at the community's centre gets: a `geodata_places` id, without a foreign key as both are re-imported. */
  @sql.Column({ type: 'integer', nullable: true })
  cityId!: number | null;
}
