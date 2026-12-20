import * as sql from '@frameleaf/sql-tools';

const ALTERNATE_NAMES_TRIGRAM_INDEX: sql.IndexOptions = {
  name: 'idx_geodata_places_alternate_names',
  using: 'gin',
  expression: 'f_unaccent("alternateNames") gin_trgm_ops',
};

const ADMIN1_NAME_TRIGRAM_INDEX: sql.IndexOptions = {
  name: 'idx_geodata_places_admin1_name',
  using: 'gin',
  expression: 'f_unaccent("admin1Name") gin_trgm_ops',
};

const ADMIN2_NAME_TRIGRAM_INDEX: sql.IndexOptions = {
  name: 'idx_geodata_places_admin2_name',
  using: 'gin',
  expression: 'f_unaccent("admin2Name") gin_trgm_ops',
};

const PLACE_NAME_TRIGRAM_INDEX: sql.IndexOptions = {
  name: 'idx_geodata_places_name',
  using: 'gin',
  expression: 'f_unaccent("name") gin_trgm_ops',
};

const EARTHCOORD_INDEX: sql.IndexOptions = {
  name: 'IDX_geodata_gist_earthcoord',
  expression: 'll_to_earth_public(latitude, longitude)',
};

/** Frameleaf 1.4.0 local gazetteer table for reverse geocoding and place-name search. */
@sql.Table({ name: 'geodata_places', primaryConstraintName: 'geodata_places_pkey' })
@sql.Index(ALTERNATE_NAMES_TRIGRAM_INDEX)
@sql.Index(ADMIN1_NAME_TRIGRAM_INDEX)
@sql.Index(ADMIN2_NAME_TRIGRAM_INDEX)
@sql.Index(PLACE_NAME_TRIGRAM_INDEX)
@sql.Index(EARTHCOORD_INDEX)
export class GeodataPlacesTable {
  @sql.PrimaryColumn({ type: 'integer' })
  id!: number;

  @sql.Column({ type: 'character varying', length: 200 })
  name!: string;

  @sql.Column({ type: 'double precision' })
  longitude!: number;

  @sql.Column({ type: 'double precision' })
  latitude!: number;

  @sql.Column({ type: 'character', length: 2 })
  countryCode!: string;

  @sql.Column({ type: 'character varying', length: 20, nullable: true })
  admin1Code!: string | null;

  @sql.Column({ type: 'character varying', length: 80, nullable: true })
  admin2Code!: string | null;

  @sql.Column({ type: 'date' })
  modificationDate!: sql.Timestamp;

  @sql.Column({ type: 'character varying', nullable: true })
  admin1Name!: string | null;

  @sql.Column({ type: 'character varying', nullable: true })
  admin2Name!: string | null;

  @sql.Column({ type: 'character varying', nullable: true })
  alternateNames!: string | null;
}
