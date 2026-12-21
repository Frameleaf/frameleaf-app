import { Command, CommandRunner, InquirerService, Question, QuestionSet } from 'nest-commander';
import { UserAdminResponseDto } from 'src/dtos/user.dto.js';
import { CliService } from 'src/services/cli.service.js';

type PasswordResetAnswers = {
  newPassword: string;
  invalidateSessions: boolean;
};

@Command({
  name: 'reset-admin-password',
  description: 'Reset the admin password',
})
export class ResetAdminPasswordCommand extends CommandRunner {
  constructor(
    private readonly cli: CliService,
    private readonly inquirer: InquirerService,
  ) {
    super();
  }

  private readonly requestResetOptions = (account: UserAdminResponseDto): Promise<PasswordResetAnswers> => {
    const details = [
      'Found Admin:',
      `- ID=${account.id}`,
      `- OAuth ID=${account.oauthId}`,
      `- Email=${account.email}`,
      `- Name=${account.name}`,
    ].join('\n');
    console.log(details);
    return this.inquirer.ask<PasswordResetAnswers>('prompt-password-reset', {});
  };

  async run(): Promise<void> {
    try {
      const outcome = await this.cli.resetAdminPassword(this.requestResetOptions);
      if (outcome.provided) {
        console.log('The admin password has been updated.');
      } else {
        console.log(`The admin password has been updated to:\n${outcome.password}`);
      }
    } catch (error) {
      console.error(error);
      console.error('Unable to reset admin password');
      process.exitCode = 1;
    }
  }
}

@QuestionSet({ name: 'prompt-password-reset' })
export class PromptPasswordResetQuestions {
  @Question({
    message: 'Please choose a new password (optional)',
    name: 'newPassword',
  })
  parsePassword(input: string): string {
    return input;
  }

  @Question({
    type: 'confirm',
    message: 'Invalidate existing sessions?',
    default: true,
    name: 'invalidateSessions',
  })
  parseInvalidate(confirmed: boolean): boolean {
    return confirmed;
  }
}
