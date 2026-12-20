import { immichAdmin, utils } from 'src/utils.js';
import { beforeAll, describe, expect, it } from 'vitest';

interface PromptStep {
  match: string;
  reply: string;
  close?: boolean;
}

const runInteractiveAdmin = (args: string[], steps: PromptStep[]) => {
  const { child, promise } = immichAdmin(args);
  let output = '';
  let stepIndex = 0;

  child.stdout.on('data', (chunk) => {
    output += chunk;
    while (stepIndex < steps.length && output.includes(steps[stepIndex].match)) {
      const current = steps[stepIndex];
      stepIndex += 1;
      if (current.close) {
        child.stdin.end(current.reply);
      } else {
        child.stdin.write(current.reply);
      }
    }
  });

  return promise;
};

describe('admin CLI', () => {
  beforeAll(async () => {
    await utils.resetDatabase();
    await utils.adminSetup();
  });

  it('revokes administrator privileges from an account', async () => {
    const result = await runInteractiveAdmin(
      ['revoke-admin'],
      [{ match: 'Please enter the user email:', reply: 'admin@example.com\n', close: true }],
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Admin access has been revoked from');
  });

  it('grants administrator privileges to an account', async () => {
    const result = await runInteractiveAdmin(
      ['grant-admin'],
      [{ match: 'Please enter the user email:', reply: 'admin@example.com\n', close: true }],
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Admin access has been granted to');
  });

  it('lists existing accounts including the administrator', async () => {
    const result = await immichAdmin(['list-users']).promise;
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("email: 'admin@example.com'");
    expect(result.stdout).toContain("name: 'Immich Admin'");
  });

  it('resets the administrator password interactively', async () => {
    const result = await runInteractiveAdmin(
      ['reset-admin-password'],
      [
        { match: 'Please choose a new password (optional)', reply: '\n' },
        { match: 'Invalidate existing sessions?', reply: '\n', close: true },
      ],
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('The admin password has been updated to:');
  });
});
