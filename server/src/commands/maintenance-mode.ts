import { Command, CommandRunner } from 'nest-commander';
import { CliService } from 'src/services/cli.service.js';
import { maintenanceLoginHint } from 'src/utils/maintenance.js';

@Command({
  name: 'enable-maintenance-mode',
  description: 'Enable maintenance mode or regenerate the maintenance token',
})
export class EnableMaintenanceModeCommand extends CommandRunner {
  constructor(private readonly cli: CliService) {
    super();
  }

  async run(): Promise<void> {
    const result = await this.cli.enableMaintenanceMode();
    const banner = result.alreadyEnabled
      ? 'The server is already in maintenance mode!'
      : 'Maintenance mode has been enabled.';
    console.info(banner);
    console.info(`\n${maintenanceLoginHint(result.authUrl)}:\n${result.authUrl}`);
  }
}

@Command({
  name: 'disable-maintenance-mode',
  description: 'Disable maintenance mode',
})
export class DisableMaintenanceModeCommand extends CommandRunner {
  constructor(private readonly cli: CliService) {
    super();
  }

  async run(): Promise<void> {
    const result = await this.cli.disableMaintenanceMode();
    const banner = result.alreadyDisabled
      ? 'The server is already out of maintenance mode!'
      : 'Maintenance mode has been disabled.';
    console.log(banner);
  }
}
