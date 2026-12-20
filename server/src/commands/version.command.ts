import { Command, CommandRunner } from 'nest-commander';
import { VersionService } from 'src/services/version.service.js';

@Command({
  name: 'version',
  description: 'Print Frameleaf version',
})
export class VersionCommand extends CommandRunner {
  constructor(private readonly versions: VersionService) {
    super();
  }

  run(): Promise<void> {
    try {
      const { major, minor, patch } = this.versions.getVersion();
      console.log(`v${major}.${minor}.${patch}`);
    } catch (error) {
      console.error(error);
      console.error('Unable to get version');
    }
    return Promise.resolve();
  }
}
