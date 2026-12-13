import { render, screen, within } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { addMessages } from 'svelte-i18n';
import en from '../../../../../../../../i18n/en.json';
import DriveAllowed from './DriveAllowed.svelte';
import DriveEmpty from './DriveEmpty.svelte';
import DriveField from './DriveField.svelte';
import DriveFoot from './DriveFoot.svelte';
import DriveLabel from './DriveLabel.svelte';
import DriveProgress from './DriveProgress.svelte';
import DriveStepper from './DriveStepper.svelte';

const text = (value: string) => createRawSnippet(() => ({ render: () => `<span>${value}</span>` }));

/** The small parts the cloud-drive steps share (FL-1016). */
describe('cloud-drive page parts (FL-1016)', () => {
  beforeAll(() => addMessages('dev', en));

  it('DriveStepper marks the step being done and says which are finished', () => {
    render(DriveStepper, { at: 2 });
    const steps = within(screen.getByRole('list', { name: 'Import steps' })).getAllByRole('listitem');
    expect(steps.map((step) => step.textContent?.replaceAll(/\s+/g, ' ').trim())).toEqual([
      'Connect done',
      'Choose folders done',
      '3 Check',
      '4 Import',
    ]);
    expect(steps[2]).toHaveAttribute('aria-current', 'step');
    expect(steps[0]).not.toHaveAttribute('aria-current');
  });

  it('DriveProgress says the count in words and as a bar, and announces it', () => {
    render(DriveProgress, { label: 'Import', text: '2,140 of 6,930 added', note: 'paused', done: 2140, total: 6930 });
    expect(screen.getByRole('status')).toHaveTextContent(/2,140 of 6,930 added\s*· paused/);
    const bar = screen.getByRole('progressbar', { name: 'Import' });
    expect(bar).toHaveAttribute('aria-valuenow', '31');
    expect(bar).toHaveAttribute('aria-valuetext', '2,140 of 6,930 added · paused');
  });

  it('DriveProgress has no value while the length is not known', () => {
    render(DriveProgress, { label: 'Check', text: '12 files found so far' });
    expect(screen.getByRole('progressbar', { name: 'Check' })).not.toHaveAttribute('aria-valuenow');
  });

  it('DriveField ties its hint, and then its error, to the box', () => {
    const { unmount } = render(DriveField, { label: 'App password', type: 'password', hint: 'At least 8 characters.' });
    expect(screen.getByLabelText('App password')).toHaveAccessibleDescription('At least 8 characters.');
    expect(screen.getByLabelText('App password')).not.toHaveAttribute('aria-invalid');
    unmount();
    render(DriveField, {
      label: 'App password',
      type: 'password',
      hint: 'At least 8 characters.',
      error: 'Too short.',
    });
    expect(screen.getByRole('alert')).toHaveTextContent('Too short.');
    expect(screen.getByLabelText('App password')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('App password')).toHaveAccessibleDescription('Too short.');
  });

  it('DriveAllowed lists what will and will not happen', () => {
    render(DriveAllowed, {
      rows: [
        { can: true, text: 'See your folders' },
        { can: false, text: 'Can’t delete anything' },
      ],
    });
    const rows = screen.getAllByRole('listitem');
    expect(rows.map((row) => row.textContent?.trim())).toEqual(['See your folders', 'Can’t delete anything']);
    expect(rows[1]).toHaveClass('is-never');
  });

  it('DriveEmpty announces what is being waited for', () => {
    render(DriveEmpty, { waiting: true, title: 'Waiting for Dropbox', body: 'Sign in and choose Allow.' });
    expect(screen.getByRole('status')).toHaveTextContent('Waiting for Dropbox');
    expect(screen.getByText('Sign in and choose Allow.')).toBeInTheDocument();
  });

  it('DriveEmpty is not a live region when nothing is being waited for', () => {
    render(DriveEmpty, { title: 'No folders picked yet', actions: text('Choose') });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByText('Choose')).toBeInTheDocument();
  });

  it('DriveLabel and DriveFoot show what they are given', () => {
    render(DriveLabel, { tone: 'later', children: text('Later') });
    expect(screen.getByText('Later').parentElement).toHaveClass('is-later');
    render(DriveFoot, { back: text('Back'), children: text('Check these folders') });
    expect(screen.getByText('Back')).toBeInTheDocument();
    expect(screen.getByText('Check these folders')).toBeInTheDocument();
  });
});
