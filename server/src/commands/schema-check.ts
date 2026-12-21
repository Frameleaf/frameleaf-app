import { asHuman } from '@frameleaf/sql-tools';
import { Command, CommandRunner } from 'nest-commander';
import { ErrorMessages } from 'src/constants.js';
import { CliService } from 'src/services/cli.service.js';

const describeMigrationStatus = (name: string, status: 'applied' | 'deleted' | 'missing'): string | null => {
  if (status === 'deleted') {
    return `  - ${name} was applied, but the file no longer exists on disk`;
  }
  if (status === 'missing') {
    return `  - ${name} exists on disk, but has not been applied to the database`;
  }
  return null;
};

@Command({
  name: 'schema-check',
  description: 'Verify database migrations and check for schema drift',
})
export class SchemaCheck extends CommandRunner {
  constructor(private readonly cli: CliService) {
    super();
  }

  async run(): Promise<void> {
    try {
      const { migrations, drift } = await this.cli.schemaReport();

      const migrationProblems = migrations
        .map((entry) => describeMigrationStatus(entry.name, entry.status))
        .filter((line): line is string => line !== null);

      if (migrationProblems.length === 0) {
        console.log('Migrations are up to date');
      } else {
        console.log('Migration issues detected:');
        for (const line of migrationProblems) {
          console.log(line);
        }
      }

      if (drift.items.length === 0) {
        console.log('\nNo schema drift detected');
        return;
      }

      console.log(`\n${ErrorMessages.SchemaDrift}`);
      for (const delta of drift.items) {
        console.log(`  - ${delta.type}: ${asHuman(delta)}`);
      }

      const sqlStatements = drift.asSql().join('\n');
      console.log(
        [
          '',
          '',
          'The below SQL is automatically generated and may be helpful for resolving drift. ** Use at your own risk! **',
          '',
          '```sql',
          sqlStatements,
          '```',
          '',
        ].join('\n'),
      );
    } catch (error) {
      console.error(error);
      console.error('Unable to debug migrations');
      process.exitCode = 1;
    }
  }
}
