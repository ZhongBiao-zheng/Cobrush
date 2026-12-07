import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  approveAgentPermission,
  denyAgentPermission,
  fetchAgentPermissions,
  revokeAgentPermission,
  type AgentPermissionsState,
} from '@/api/agentPermissions';
import { AgentPermissionsSection } from '@/pages/settings/AgentPermissionsSection';
import { AgentPermissionApprovalBar } from './AgentPermissionApprovalBar';

vi.mock('@/api/agentPermissions', async original => ({
  ...await original<typeof import('@/api/agentPermissions')>(),
  fetchAgentPermissions: vi.fn(),
  approveAgentPermission: vi.fn(),
  denyAgentPermission: vi.fn(),
  revokeAgentPermission: vi.fn(),
}));

const PENDING_STATE: AgentPermissionsState = {
  pending: [
    {
      id: 'perm_0123456789abcdef',
      kind: 'path',
      target: '/Users/demo/exports',
      access: 'write',
      reason: '导出渲染结果到外部目录',
      requested_by: 'agent:s1',
      created_at: '2026-12-07T06:00:00Z',
    },
  ],
  grants: [
    {
      id: 'grant_abcdef0123456789',
      kind: 'host',
      target: 'assets.example.org',
      access: 'network',
      reason: '拉取参考素材',
      approved_at: '2026-12-07T05:00:00Z',
    },
  ],
  recent_events: [],
};

describe('P2-1 agent permission approval UI', () => {
  it('renders pending approval card in panel and approves through local-only endpoint', async () => {
    vi.mocked(fetchAgentPermissions).mockResolvedValue(PENDING_STATE);
    vi.mocked(approveAgentPermission).mockResolvedValue({
      pending: [],
      grants: [
        ...PENDING_STATE.grants,
        {
          id: 'grant_new123',
          kind: 'path',
          target: '/Users/demo/exports',
          access: 'write',
          reason: '导出渲染结果到外部目录',
          approved_at: '2026-12-07T06:01:00Z',
        },
      ],
      recent_events: [],
    });

    render(<AgentPermissionApprovalBar active={false} refreshTrigger="s1:1:idle" />);

    const region = await screen.findByRole('region', { name: '外部权限审批' });
    expect(within(region).getByText('/Users/demo/exports')).toBeVisible();
    expect(within(region).getByText('目录写入')).toBeVisible();
    expect(within(region).getByText('口头同意无效，需手动确认')).toBeVisible();

    fireEvent.click(within(region).getByRole('button', { name: '批准' }));

    await waitFor(() => expect(approveAgentPermission).toHaveBeenCalledWith('perm_0123456789abcdef'));
    await waitFor(() => expect(screen.queryByRole('region', { name: '外部权限审批' })).toBeNull());
  });

  it('denies pending requests and revokes existing grants in Settings section', async () => {
    vi.mocked(fetchAgentPermissions).mockResolvedValue(PENDING_STATE);
    vi.mocked(denyAgentPermission).mockResolvedValue({
      pending: [],
      grants: PENDING_STATE.grants,
      recent_events: [],
    });
    vi.mocked(revokeAgentPermission).mockResolvedValue({
      pending: [],
      grants: [],
      recent_events: [],
    });

    render(<AgentPermissionsSection />);

    const section = await screen.findByRole('region', { name: '外部路径与域名权限' });
    expect(within(section).getByText('/Users/demo/exports')).toBeVisible();
    expect(within(section).getByText('assets.example.org')).toBeVisible();

    fireEvent.click(within(section).getByRole('button', { name: '拒绝' }));
    await waitFor(() => expect(denyAgentPermission).toHaveBeenCalledWith('perm_0123456789abcdef'));
    expect(await within(section).findByText('当前没有待审批的外部权限申请')).toBeVisible();

    fireEvent.click(within(section).getByRole('button', { name: '撤销' }));
    await waitFor(() => expect(revokeAgentPermission).toHaveBeenCalledWith('grant_abcdef0123456789'));
    expect(await within(section).findByText('暂无额外授权')).toBeVisible();
  });
});
