import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ImageInputOption } from './profile-review-step';

describe('image input option', () => {
  it('says the opt-in has no effect until an agent tool returns images', () => {
    render(<ImageInputOption checked={false} onChange={() => undefined} />);
    expect(screen.getByTestId('wizard-image-input-hint').textContent).toMatch(/no effect today: no agent tool returns images yet/i);
  });

  it('reports the opt-in when the box is ticked and cleared', async () => {
    const onChange = vi.fn();
    const { rerender } = render(<ImageInputOption checked={false} onChange={onChange} />);
    await userEvent.click(screen.getByRole('checkbox', { name: /allow image input/i }));
    expect(onChange).toHaveBeenLastCalledWith(true);
    rerender(<ImageInputOption checked onChange={onChange} />);
    await userEvent.click(screen.getByRole('checkbox', { name: /allow image input/i }));
    expect(onChange).toHaveBeenLastCalledWith(false);
  });
});
