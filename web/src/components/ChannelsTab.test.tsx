import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as api from '../api'
import { I18nProvider } from '../i18n'
import type { ChannelsSnapshot } from '../types'
import { ChannelsTab } from './ChannelsTab'
import { ConnectorsDialog } from './ConnectorsDialog'

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>()
  return {
    ...actual,
    createChannel: vi.fn(),
    updateChannel: vi.fn(),
    deleteChannel: vi.fn(),
    testChannel: vi.fn(),
    discoverChannelChats: vi.fn(),
    openMacOsChannelSettings: vi.fn(),
  }
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

const roster = {
  chief: { name: 'Chief', emoji: '🧭' },
  sorter: { name: 'Sorter', emoji: '📥' },
}

const emptyMacState: ChannelsSnapshot = {
  platform: 'darwin',
  channels: [],
  botGrants: {},
}

const configuredMacState: ChannelsSnapshot = {
  platform: 'darwin',
  channels: [
    {
      id: 'ch-imessage-1',
      kind: 'imessage',
      driver: 'macos_local',
      label: 'iMessage (macOS)',
      status: 'connected',
      allowlist: ['+14155550101'],
      allowGroups: false,
      lastError: null,
      permissions: { fullDiskAccess: 'granted', automationMessages: 'unknown' },
      platformSupported: true,
      createdAt: 1000,
      updatedAt: 1000,
    },
  ],
  botGrants: {
    sorter: [{ channelId: 'ch-imessage-1', canRead: true, canSend: false }],
  },
}

describe('ChannelsTab & ConnectorsDialog Channels tab', () => {
  it('enables macOS iMessage and lets operator manage allowlist, recent chat picker, permissions, and teammate grants', async () => {
    const onChange = vi.fn()
    vi.mocked(api.createChannel).mockResolvedValue({ id: 'ch-imessage-1', state: configuredMacState })
    vi.mocked(api.updateChannel).mockResolvedValue({
      ...configuredMacState,
      channels: [{ ...configuredMacState.channels[0]!, allowlist: ['+14155550101', 'alice@icloud.com'] }],
    })
    vi.mocked(api.testChannel).mockResolvedValue({ ok: true, state: configuredMacState })
    vi.mocked(api.discoverChannelChats).mockResolvedValue({
      chats: [
        { chatId: 'iMessage;-;+14155550101', handle: '+14155550101', displayName: 'Alice', isGroup: false, lastMessageAt: 1000 },
        { chatId: 'iMessage;-;bob@icloud.com', handle: 'bob@icloud.com', displayName: 'Bob', isGroup: false, lastMessageAt: 2000 },
      ],
    })
    vi.mocked(api.openMacOsChannelSettings).mockResolvedValue()

    const { rerender } = render(
      <I18nProvider lang="en">
        <ChannelsTab state={emptyMacState} roster={roster} onChange={onChange} />
      </I18nProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: /Enable iMessage/i }))
    await waitFor(() => expect(api.createChannel).toHaveBeenCalledWith({ kind: 'imessage', label: 'iMessage (macOS)' }))
    expect(onChange).toHaveBeenCalledWith(configuredMacState)

    rerender(
      <I18nProvider lang="en">
        <ChannelsTab state={configuredMacState} roster={roster} onChange={onChange} />
      </I18nProvider>,
    )

    // Test permissions & open System Settings
    fireEvent.click(screen.getByRole('button', { name: /Test permissions/i }))
    await waitFor(() => expect(api.testChannel).toHaveBeenCalledWith('ch-imessage-1'))

    const openSettingsBtns = screen.getAllByRole('button', { name: /Open System Settings/i })
    fireEvent.click(openSettingsBtns[0]!)
    await waitFor(() => expect(api.openMacOsChannelSettings).toHaveBeenCalledWith('full_disk_access'))

    // Add manual handle to allowlist
    const input = screen.getByPlaceholderText(/Phone/i)
    fireEvent.change(input, { target: { value: 'alice@icloud.com' } })
    fireEvent.click(screen.getByRole('button', { name: /^Add$/i }))
    await waitFor(() =>
      expect(api.updateChannel).toHaveBeenCalledWith('ch-imessage-1', {
        allowlist: ['+14155550101', 'alice@icloud.com'],
      }),
    )

    // Discover recent chats and pick Bob
    fireEvent.click(screen.getByRole('button', { name: /Pick from recent chats/i }))
    await waitFor(() => expect(screen.getByText('Bob')).toBeTruthy())

    // Change Sorter access from read -> send
    const sorterSelect = screen.getByLabelText(/Channel access for Sorter/i)
    fireEvent.change(sorterSelect, { target: { value: 'send' } })
    await waitFor(() =>
      expect(api.updateChannel).toHaveBeenCalledWith('ch-imessage-1', {
        botGrants: [{ botId: 'sorter', canRead: true, canSend: true }],
      }),
    )
  })

  it('shows Channels tab inside ConnectorsDialog and indicates macOS-only on Linux', () => {
    const linuxState: ChannelsSnapshot = { platform: 'linux', channels: [], botGrants: {} }
    render(
      <I18nProvider lang="en">
        <ConnectorsDialog
          state={{ key: { set: false, masked: '', source: 'none', locked: false }, catalog: [], accounts: [], botGrants: {} }}
          roster={roster}
          onChange={() => {}}
          mcpState={{ servers: [], botGrants: {} }}
          onMcpChange={() => {}}
          channelsState={linuxState}
          onChannelsChange={() => {}}
          onClose={() => {}}
        />
      </I18nProvider>,
    )

    const channelsTab = screen.getByRole('tab', { name: /Channels/i })
    fireEvent.click(channelsTab)
    expect(screen.getByText(/macOS only/i)).toBeTruthy()
    expect(screen.getByText(/WhatsApp \(Linked Device QR\)/i)).toBeTruthy()
  })
})
