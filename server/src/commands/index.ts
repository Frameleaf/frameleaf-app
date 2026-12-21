import { BackupMachineStatementCommand } from 'src/commands/backup-machine-statement.command.js';
import { cloudBackupCommands } from 'src/commands/cloud-backup.command.js';
import { GrantAdminCommand, PromptEmailQuestion, RevokeAdminCommand } from 'src/commands/grant-admin.js';
import { ImportImmichCommand } from 'src/commands/import-immich.command.js';
import { ImportLibraryCommand } from 'src/commands/import-library.command.js';
import { ListUsersCommand } from 'src/commands/list-users.command.js';
import { DisableMaintenanceModeCommand, EnableMaintenanceModeCommand } from 'src/commands/maintenance-mode.js';
import {
  ChangeMediaLocationCommand,
  PromptConfirmMoveQuestions,
  PromptMediaLocationQuestions,
} from 'src/commands/media-location.command.js';
import { DisableOAuthLogin, EnableOAuthLogin } from 'src/commands/oauth-login.js';
import { DisablePasswordLoginCommand, EnablePasswordLoginCommand } from 'src/commands/password-login.js';
import { PromptPasswordResetQuestions, ResetAdminPasswordCommand } from 'src/commands/reset-admin-password.command.js';
import { ResetSignInPolicyCommand } from 'src/commands/reset-sign-in-policy.command.js';
import { RestoreStateCommand } from 'src/commands/restore-state.command.js';
import { SchemaCheck } from 'src/commands/schema-check.js';
import { ValidateRestoreCommand } from 'src/commands/validate-restore.command.js';
import { VersionCommand } from 'src/commands/version.command.js';

const importAndRecoveryCommands = [
  ImportImmichCommand,
  ImportLibraryCommand,
  RestoreStateCommand,
  ValidateRestoreCommand,
  ...cloudBackupCommands,
  BackupMachineStatementCommand,
];

const accountAndAuthCommands = [
  ResetAdminPasswordCommand,
  PromptPasswordResetQuestions,
  ResetSignInPolicyCommand,
  GrantAdminCommand,
  RevokeAdminCommand,
  PromptEmailQuestion,
  EnablePasswordLoginCommand,
  DisablePasswordLoginCommand,
  EnableOAuthLogin,
  DisableOAuthLogin,
  ListUsersCommand,
];

const serverOpsCommands = [
  EnableMaintenanceModeCommand,
  DisableMaintenanceModeCommand,
  ChangeMediaLocationCommand,
  PromptMediaLocationQuestions,
  PromptConfirmMoveQuestions,
  SchemaCheck,
  VersionCommand,
];

/** Nest Commander providers registered for the Frameleaf admin CLI. */
export const commandsAndQuestions = [...importAndRecoveryCommands, ...accountAndAuthCommands, ...serverOpsCommands];
