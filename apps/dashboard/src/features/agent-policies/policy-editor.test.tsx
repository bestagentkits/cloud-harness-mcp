import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { PolicyFormEditor } from './policy-editor';
import { documentFromForm, formFromDocument, type PolicyDocument, type PolicyForm, type PolicyScopeName } from './policy-model';

const GLOBAL: PolicyDocument = {
  version: 1, hardDeny: ['edit'], mandatoryApproval: [], allowedActionClasses: ['read'], defaults: { read: { effect: 'allow', delegable: false } },
  scope: { repositories: ['acme/*'], branchPrefixes: ['agent/'], pathScopes: ['*'], commands: [], packages: [], registries: [], networkHosts: [] },
  budget: { maxCostMicrosPerRun: 1, maxInputTokensPerRun: 1, maxOutputTokensPerRun: 1, maxRunSeconds: 60, maxConcurrentRuns: 1 },
  approval: { ttlSeconds: 60, approverRoles: ['owner'] }
};

function Harness({ scope, document, onForm }: { scope: PolicyScopeName; document: PolicyDocument; onForm: (form: PolicyForm) => void }) {
  const [form, setForm] = useState(() => formFromDocument(scope, document));
  return <PolicyFormEditor scope={scope} form={form} globalDocument={GLOBAL} typesafe={null} onChange={(next) => { setForm(next); onForm(next); }} />;
}

describe('capability preset editor', () => {
  it('binds a preset and fills the draft with its allow rules only when the owner applies it', async () => {
    let latest: PolicyForm | null = null;
    render(<Harness scope="global" document={GLOBAL} onForm={(form) => { latest = form; }} />);
    const user = userEvent.setup();
    const apply = screen.getByRole('button', { name: 'Apply preset rules' });
    expect(apply).toBeDisabled();
    await user.selectOptions(screen.getByLabelText('Bound preset'), 'safe-coding');
    expect(screen.getByTestId('policy-preset-description')).toHaveTextContent('Admits: Read, Edit files, Run tests, Local git.');
    // Choosing a preset binds it without touching the rules.
    expect(documentFromForm('global', latest!)).toMatchObject({ preset: 'safe-coding', allowedActionClasses: ['read'], hardDeny: ['edit'] });
    await user.click(apply);
    expect(documentFromForm('global', latest!)).toMatchObject({
      preset: 'safe-coding', hardDeny: [], allowedActionClasses: ['read', 'edit', 'test', 'vcs_local'],
      defaults: { edit: { effect: 'allow', delegable: false }, vcs_local: { effect: 'allow', delegable: false } }
    });
  });

  it('narrows a project to the preset classes the global policy allows', async () => {
    let latest: PolicyForm | null = null;
    render(<Harness scope="project" document={{ version: 1 }} onForm={(form) => { latest = form; }} />);
    const user = userEvent.setup();
    await user.selectOptions(screen.getByLabelText('Bound preset'), 'research');
    await user.click(screen.getByRole('button', { name: 'Apply preset rules' }));
    expect(documentFromForm('project', latest!)).toEqual({ version: 1, allowedActionClasses: ['read'], preset: 'research' });
  });

  it('offers the auto-merge opt-in on a project only, off by default', async () => {
    let latest: PolicyForm | null = null;
    const { unmount } = render(<Harness scope="global" document={GLOBAL} onForm={(form) => { latest = form; }} />);
    expect(screen.queryByTestId('policy-auto-merge')).toBeNull();
    unmount();
    render(<Harness scope="project" document={{ version: 1 }} onForm={(form) => { latest = form; }} />);
    const select = screen.getByLabelText('Auto-merge');
    expect(select).toHaveValue('');
    await userEvent.setup().selectOptions(select, 'squash');
    expect(documentFromForm('project', latest!)).toEqual({ version: 1, autoMerge: { method: 'squash' } });
  });

  it('requires an approving review for auto-merge by default and states the risk of turning it off', async () => {
    let latest: PolicyForm | null = null;
    render(<Harness scope="project" document={{ version: 1 }} onForm={(form) => { latest = form; }} />);
    expect(screen.queryByTestId('policy-auto-merge-review')).toBeNull();
    const user = userEvent.setup();
    await user.selectOptions(screen.getByLabelText('Auto-merge'), 'rebase');
    const review = screen.getByRole('checkbox', { name: 'Require an approving review' });
    expect(review).toBeChecked();
    expect(screen.getByTestId('policy-auto-merge-review')).toHaveTextContent(/merge code no human has read/u);
    await user.click(review);
    expect(documentFromForm('project', latest!)).toEqual({ version: 1, autoMerge: { method: 'rebase', requireApprovingReview: false } });
  });
});
