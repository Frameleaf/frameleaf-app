import { Command, CommandRunner } from 'nest-commander';
import { CliService } from 'src/services/cli.service.js';

@Command({
  name: 'list-users',
  description: 'List Frameleaf users',
})
export class ListUsersCommand extends CommandRunner {
  constructor(private readonly cli: CliService) {
    super();
  }

  async run(): Promise<void> {
    try {
      const accounts = await this.cli.listUsers();
      console.dir(accounts);
    } catch (error) {
      console.error(error);
      console.error('Unable to load users');
    }
  }
}
