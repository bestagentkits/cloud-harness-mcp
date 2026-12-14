import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { PreparedRequestCard } from './prepared-request-card';

describe('PreparedRequestCard', () => {
  it('shows a readable summary first and the exact request behind a disclosure', async () => {
    render(<PreparedRequestCard mutation={{
      title: 'Delete this key?', description: 'Deletes the key.', method: 'DELETE', path: '/api-keys/key_1', body: { expectedGeneration: 4, reason: 'rotated' },
      confirmLabel: 'Delete', destructive: true, irreversible: true, invalidate: []
    }} />);
    expect(screen.getByText('Irreversible')).toBeTruthy();
    expect(screen.getByText('Removes something')).toBeTruthy();
    const fields = screen.getByLabelText('What this request sets');
    expect(fields.textContent).toContain('Expected generation');
    expect(fields.textContent).toContain('rotated');

    const disclosure = screen.getByText('Inspect raw payload').closest('details');
    expect(disclosure?.open).toBe(false);
    await userEvent.click(screen.getByText('Inspect raw payload'));
    expect(disclosure?.open).toBe(true);
    expect(screen.getByTestId('prepared-request').textContent).toContain('DELETE /dashboard/api/v1/api-keys/key_1');
    expect(JSON.parse(screen.getByLabelText('Request body').textContent ?? '')).toEqual({ expectedGeneration: 4, reason: 'rotated' });
  });

  it('says when a request carries no body', () => {
    render(<PreparedRequestCard mutation={{ title: 't', description: 'd', method: 'POST', path: '/x', body: undefined, confirmLabel: 'Go', destructive: false, invalidate: [] }} />);
    expect(screen.getByText('This request sends no settings.')).toBeTruthy();
    expect(screen.getByLabelText('Request body').textContent).toBe('(no body)');
  });
});
