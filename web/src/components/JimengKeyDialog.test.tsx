import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { JimengKeyDialog } from './JimengKeyDialog';
import { ToolKeysSection } from '@/pages/settings/ToolKeysSection';
import { setJimengKeyStatus } from '@/lib/jimengKey';

afterEach(() => vi.unstubAllGlobals());

it('saves trimmed 即梦 AK/SK and shares the new status with the settings row', async () => {
  setJimengKeyStatus({ configured: false, access_key_id_hint: null });
  const fetchMock = vi.fn(async () => new Response(
    JSON.stringify({ configured: true, access_key_id_hint: 'AKLT…0001' }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  const onOpenChange = vi.fn();
  render(<><ToolKeysSection /><JimengKeyDialog open onOpenChange={onOpenChange} /></>);
  expect(screen.getByText('未配置')).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText('Access Key ID'), { target: { value: ' AKLTtestaccesskey0001 ' } });
  fireEvent.change(screen.getByLabelText('Secret Access Key'), { target: { value: 'test-secret-not-real' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));

  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  expect(fetchMock).toHaveBeenCalledWith('/api/tool-keys/jimeng', expect.objectContaining({
    method: 'PUT',
    body: JSON.stringify({ access_key_id: 'AKLTtestaccesskey0001', secret_access_key: 'test-secret-not-real' }),
  }));
  expect(screen.getByText('AKLT…0001')).toBeInTheDocument();
  expect(screen.getByText('更换')).toBeInTheDocument();
});
