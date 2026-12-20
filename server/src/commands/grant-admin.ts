import { Command, CommandRunner, InquirerService, Question, QuestionSet } from 'nest-commander';
import { CliService } from 'src/services/cli.service.js';

const EMAIL_QUESTION_SET = 'prompt-email';

abstract class AdminRoleCommand extends CommandRunner {
  constructor(
    protected readonly cli: CliService,
    private readonly inquirer: InquirerService,
  ) {
    super();
  }

  protected abstract applyRoleChange(email: string): Promise<void>;
  protected abstract successMessage(email: string): [string, string];
  protected abstract failureMessage(): string;

  async run(): Promise<void> {
    try {
      const { email } = await this.inquirer.ask<{ email: string }>('prompt-email', {});
      await this.applyRoleChange(email);
      const [prefix, address] = this.successMessage(email);
      console.debug(prefix, address);
    } catch (error) {
      console.error(error);
      console.error(this.failureMessage());
      process.exitCode = 1;
    }
  }
}

@Command({
  name: 'grant-admin',
  description: 'Grant admin privileges to a user (by email)',
})
export class GrantAdminCommand extends AdminRoleCommand {
  constructor(cli: CliService, inquirer: InquirerService) {
    super(cli, inquirer);
  }

  protected applyRoleChange(email: string): Promise<void> {
    return this.cli.grantAdminAccess(email);
  }

  protected successMessage(email: string): [string, string] {
    return ['Admin access has been granted to', email];
  }

  protected failureMessage(): string {
    return 'Unable to grant admin access to user';
  }
}

@Command({
  name: 'revoke-admin',
  description: 'Revoke admin privileges from a user (by email)',
})
export class RevokeAdminCommand extends AdminRoleCommand {
  constructor(cli: CliService, inquirer: InquirerService) {
    super(cli, inquirer);
  }

  protected applyRoleChange(email: string): Promise<void> {
    return this.cli.revokeAdminAccess(email);
  }

  protected successMessage(email: string): [string, string] {
    return ['Admin access has been revoked from', email];
  }

  protected failureMessage(): string {
    return 'Unable to revoke admin access from user';
  }
}

@QuestionSet({ name: EMAIL_QUESTION_SET })
export class PromptEmailQuestion {
  @Question({
    message: 'Please enter the user email: ',
    name: 'email',
  })
  parseEmail(input: string): string {
    return input;
  }
}
