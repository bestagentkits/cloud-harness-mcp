import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { Workspace } from '@/features/workspaces/workspace-model';
import { ApiError, ConflictError } from '@/lib/api-client';
import type { Artifact, RestoreValues } from './artifacts-model';
import { RestoreDialog } from './restore-dialog';

const SOURCE = `ws_${'s'.repeat(24)}`;
const OTHER = `ws_${'o'.repeat(24)}`;
const ARTIFACT: Artifact = { artifactId: 'art_restore_01', logicalName: 'report.json', sha256: 'a'.repeat(64), sizeBytes: 2_048, workspaceId: SOURCE, generation: 3 };
const WORKSPACES: Workspace[] = [
  { workspaceId: SOURCE, repositoryUrl: 'https://github.com/acme/app.git', status: 'ACTIVE' },
  { workspaceId: OTHER, repositoryUrl: 'https://github.com/acme/site.git', status: 'ACTIVE' }
];

function Harness({ onSubmit, workspaces = WORKSPACES, artifact = ARTIFACT, incomplete = false, error = false, loading = false }: {
  onSubmit: (artifact: Artifact, values: RestoreValues) => Promise<unknown>;
  workspaces?: Workspace[];
  artifact?: Artifact;
  incomplete?: boolean;
  error?: boolean;
  loading?: boolean;
}) {
  const [open, setOpen] = useState<Artifact | undefined>(artifact);
  return (
    <>
      <button type="button" onClick={() => setOpen(artifact)}>Reopen</button>
      <RestoreDialog artifact={open} workspaces={loading ? undefined : workspaces} workspacesIncomplete={incomplete} workspacesError={error} onOpenChange={(next) => { if (!next) setOpen(undefined); }} onSubmit={onSubmit} />
    </>
  );
}

const dialog = () => screen.queryByRole('dialog', { name: 'Restore to workspace' });

describe('artifact restore dialog', () => {
  // The Radix checkbox measures itself; jsdom has no ResizeObserver.
  beforeAll(() => {
    if (!('ResizeObserver' in globalThis)) {
      vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    }
  });

  it('starts at the source workspace and the logical name, and cancel sends nothing', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<Harness onSubmit={onSubmit} />);
    expect(dialog()).toHaveTextContent('Copies report.json (2.0 KB) into an active workspace.');
    expect(screen.getByRole('combobox', { name: 'Target workspace' })).toHaveValue(SOURCE);
    expect(screen.getByRole('textbox', { name: 'Destination path' })).toHaveValue('report.json');
    expect(screen.getByRole('checkbox', { name: 'Replace an existing file at this path' })).not.toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(dialog()).toBeNull();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('restores to the chosen workspace and path without overwrite, then closes', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockResolvedValue({ data: {} });
    render(<Harness onSubmit={onSubmit} />);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Target workspace' }), OTHER);
    const path = screen.getByRole('textbox', { name: 'Destination path' });
    await user.clear(path);
    await user.type(path, ' restored/report.json ');
    await user.click(screen.getByRole('button', { name: 'Restore to workspace' }));
    expect(onSubmit).toHaveBeenCalledWith(ARTIFACT, { workspaceId: OTHER, path: 'restored/report.json', overwrite: false });
    expect(dialog()).toBeNull();
  });

  it('shows a conflict on 409 and replaces the file only after an explicit confirmation', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn()
      .mockRejectedValueOnce(new ConflictError(409, 'destination file already exists', 'conflict'))
      .mockResolvedValueOnce({ data: {} });
    render(<Harness onSubmit={onSubmit} />);
    await user.click(screen.getByRole('button', { name: 'Restore to workspace' }));
    const conflict = screen.getByTestId('restore-conflict');
    expect(conflict).toHaveAttribute('role', 'alert');
    expect(conflict).toHaveTextContent('The restore was refused: destination file already exists');
    expect(conflict).toHaveTextContent('confirm replacing the existing file');
    expect(conflict).not.toHaveTextContent('reload the artifacts list');
    expect(dialog()).not.toBeNull();
    expect(onSubmit).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('checkbox', { name: 'Replace an existing file at this path' }));
    expect(screen.queryByTestId('restore-conflict')).toBeNull();
    expect(screen.getByText(/will be overwritten with the snapshot/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Restore and replace file' }));
    expect(onSubmit).toHaveBeenLastCalledWith(ARTIFACT, { workspaceId: SOURCE, path: 'report.json', overwrite: true });
    expect(dialog()).toBeNull();

    // A reopen is a fresh intent: overwrite is off again.
    await user.click(screen.getByRole('button', { name: 'Reopen' }));
    expect(screen.getByRole('checkbox', { name: 'Replace an existing file at this path' })).not.toBeChecked();
  });

  it('validates the workspace and path before sending anything', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<Harness onSubmit={onSubmit} artifact={{ ...ARTIFACT, workspaceId: `ws_${'x'.repeat(24)}` }} />);
    expect(screen.getByRole('combobox', { name: 'Target workspace' })).toHaveValue('');
    const path = screen.getByRole('textbox', { name: 'Destination path' });
    await user.clear(path);
    await user.type(path, '../outside.json');
    await user.click(screen.getByRole('button', { name: 'Restore to workspace' }));
    expect(screen.getByText('Choose an active workspace to restore into.')).toBeInTheDocument();
    expect(screen.getByText('The path cannot leave the workspace.')).toBeInTheDocument();
    expect(path).toHaveAttribute('aria-invalid', 'true');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('keeps the form open with the server message on another refusal', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockRejectedValue(new ApiError(400, 'destination path is a directory', 'invalid_input'));
    render(<Harness onSubmit={onSubmit} />);
    await user.click(screen.getByRole('button', { name: 'Restore to workspace' }));
    expect(screen.getByRole('alert')).toHaveTextContent('destination path is a directory');
    expect(screen.queryByTestId('restore-conflict')).toBeNull();
    expect(dialog()).not.toBeNull();
  });

  it('cannot restore while no active workspace is available', () => {
    render(<Harness onSubmit={vi.fn()} workspaces={[]} />);
    expect(screen.getByText('No active workspace to restore into. Open or resume one first.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Restore to workspace' })).toBeDisabled();
  });

  it('asks for a reload instead of offering to replace when the snapshot no longer matches', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockRejectedValue(new ConflictError(409, 'artifact hash mismatch', 'conflict'));
    render(<Harness onSubmit={onSubmit} />);
    await user.click(screen.getByRole('button', { name: 'Restore to workspace' }));
    const conflict = screen.getByTestId('restore-conflict');
    expect(conflict).toHaveTextContent('The restore was refused: artifact hash mismatch');
    expect(conflict).toHaveTextContent('reload the artifacts list');
    expect(conflict).toHaveTextContent('If the refusal persists, this snapshot cannot be restored.');
    expect(conflict).not.toHaveTextContent('confirm replacing');
  });

  it('asks for a reload on a store conflict too', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockRejectedValue(new ConflictError(409, 'This item changed after you opened it.', 'conflict'));
    render(<Harness onSubmit={onSubmit} />);
    await user.click(screen.getByRole('button', { name: 'Restore to workspace' }));
    expect(screen.getByTestId('restore-conflict')).toHaveTextContent('reload the artifacts list');
  });

  it('clears the replace confirmation when the destination path or workspace changes', async () => {
    const user = userEvent.setup();
    render(<Harness onSubmit={vi.fn()} />);
    const replace = () => screen.getByRole('checkbox', { name: 'Replace an existing file at this path' });
    await user.click(replace());
    expect(replace()).toBeChecked();
    await user.type(screen.getByRole('textbox', { name: 'Destination path' }), '.bak');
    expect(replace()).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Restore to workspace' })).toBeInTheDocument();
    await user.click(replace());
    await user.selectOptions(screen.getByRole('combobox', { name: 'Target workspace' }), OTHER);
    expect(replace()).not.toBeChecked();
  });

  it('guards a discard once the target workspace differs from where it started', async () => {
    const user = userEvent.setup();
    render(<Harness onSubmit={vi.fn()} />);
    await user.keyboard('{Escape}');
    expect(dialog()).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Reopen' }));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Target workspace' }), OTHER);
    await user.keyboard('{Escape}');
    expect(dialog()).not.toBeNull();
    expect(screen.getByRole('alertdialog', { name: 'Discard unsaved changes?' })).toBeInTheDocument();
  });

  it('starts clean when the source workspace is adopted after the list arrives', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Harness onSubmit={vi.fn()} loading />);
    rerender(<Harness onSubmit={vi.fn()} workspaces={WORKSPACES} />);
    expect(screen.getByRole('combobox', { name: 'Target workspace' })).toHaveValue(SOURCE);
    await user.keyboard('{Escape}');
    expect(dialog()).toBeNull();
  });

  it('adopts the source workspace when the list arrives after the dialog opened', () => {
    const onSubmit = vi.fn();
    const { rerender } = render(<Harness onSubmit={onSubmit} loading />);
    expect(screen.getByText('Loading active workspaces…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Restore to workspace' })).toBeDisabled();
    rerender(<Harness onSubmit={onSubmit} workspaces={WORKSPACES} />);
    expect(screen.getByRole('combobox', { name: 'Target workspace' })).toHaveValue(SOURCE);
    expect(screen.getByRole('button', { name: 'Restore to workspace' })).toBeEnabled();
  });

  it('says so and cannot restore when the workspace list fails to load', () => {
    render(<Harness onSubmit={vi.fn()} loading error />);
    expect(screen.getByText('The workspace list could not be loaded. Close the dialog and try again.')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Target workspace' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Restore to workspace' })).toBeDisabled();
  });

  it('notes an incomplete workspace list', () => {
    render(<Harness onSubmit={vi.fn()} incomplete />);
    expect(screen.getByText(/The list is incomplete/)).toBeInTheDocument();
  });
});
