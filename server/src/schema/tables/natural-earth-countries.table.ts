import * as sql from '@frameleaf/sql-tools';

/** Frameleaf 1.4.0 country boundary polygons used for geographic lookups and map overlays. */
@sql.Table({ name: 'naturalearth_countries', primaryConstraintName: 'naturalearth_countries_pkey' })
export class NaturalEarthCountriesTable {
  @sql.PrimaryGeneratedColumn({ strategy: 'identity' })
  id!: sql.Generated<number>;

  @sql.Column({ type: 'character varying', length: 50 })
  admin!: string;

  @sql.Column({ type: 'character varying', length: 3 })
  admin_a3!: string;

  @sql.Column({ type: 'character varying', length: 50 })
  type!: string;

  @sql.Column({ type: 'polygon' })
  coordinates!: string;
}
