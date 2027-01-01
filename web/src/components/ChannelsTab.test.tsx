import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as api from '../api'
import { I18nProvider } from '../i18n'
import type { ChannelAccountView, ChannelsSnapshot } from '../types'
import { ChannelsTab } from './ChannelsTab'
import { ConnectorsDialog } from './ConnectorsDialog'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const roster = {
  chief: { name: 'Chief', emoji: '🧭' },
  sorter: { name: 'Sorter', emoji: '📥' },
}

const emptyMacState: ChannelsSnapshot = {
  platform: 'darwin',
  whatsappAvailable: false,
  channels: [],
  botGrants: {},
}

const configuredMacState: ChannelsSnapshot = {
  platform: 'darwin',
  whatsappAvailable: false,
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

const whatsapp: ChannelAccountView = {
  id: 'wa-test', kind: 'whatsapp', driver: 'baileys', label: 'WhatsApp',
  status: 'pairing', allowlist: [], allowGroups: false, lastError: null,
  platformSupported: true, createdAt: 1, updatedAt: 1,
}
const pairing: ChannelsSnapshot = {
  platform: 'linux', whatsappAvailable: true, channels: [whatsapp], botGrants: {},
}
const connected: ChannelsSnapshot = {
  ...pairing, channels: [{ ...whatsapp, phone: '+14155550101', status: 'connected' }],
}

describe('WhatsApp linked devices', () => {
  it('starts pairing only on request and clears the image once connected', async () => {
    const onChange = vi.fn()
    const create = vi.spyOn(api, 'createChannel').mockResolvedValue({ id: whatsapp.id, state: pairing })
    const qr = vi.spyOn(api, 'fetchChannelQr').mockResolvedValue({ qr: 'data:image/png;base64,AA==' })
    const view = (state: ChannelsSnapshot) => <ChannelsTab state={state} roster={roster} onChange={onChange} />
    const { rerender } = render(view({ ...pairing, channels: [] }))
    expect(screen.getByText(/unofficial linked device/i)).toBeVisible()
    expect(qr).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Link WhatsApp' }))
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(pairing))
    expect(create).toHaveBeenCalledWith({ kind: 'whatsapp' })
    rerender(view(pairing))
    expect(await screen.findByRole('img')).toHaveAttribute('src', 'data:image/png;base64,AA==')
    rerender(view(connected))
    expect(screen.queryByRole('img')).toBeNull()
    expect(qr.mock.calls[0]![1].aborted).toBe(true)
    expect(screen.getByText('+14155550101')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Show QR code' })).toBeNull()
    rerender(view(pairing))
    expect(qr).toHaveBeenCalledTimes(1)
  })

  it('cancels late QR requests on close, never renders remote image URLs and does not show raw errors', async () => {
    let finish!: (value: { qr: string }) => void
    const qr = vi.spyOn(api, 'fetchChannelQr')
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
      .mockResolvedValueOnce({ qr: 'https://example.invalid/image' })
      .mockRejectedValueOnce(new Error('internal error detail'))
    render(<ChannelsTab state={pairing} roster={roster} onChange={vi.fn()} />)
    const show = () => fireEvent.click(screen.getByRole('button', { name: 'Show QR code' }))
    expect(qr).not.toHaveBeenCalled()
    show()
    fireEvent.click(screen.getByRole('button', { name: 'Hide QR code' }))
    expect(qr.mock.calls[0]![1].aborted).toBe(true)
    await act(async () => finish({ qr: 'data:image/png;base64,AA==' }))
    expect(screen.queryByRole('img')).toBeNull()
    show()
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load')
    expect(screen.queryByRole('img')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh QR code' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load')
    expect(screen.queryByText('internal error detail')).toBeNull()
  })

  it('requests the QR image without caching and propagates sign-out', async () => {
    const onSignedOut = vi.fn()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 401 }))
    render(<ChannelsTab state={pairing} roster={roster} onChange={vi.fn()} onSignedOut={onSignedOut} />)
    fireEvent.click(screen.getByRole('button', { name: 'Show QR code' }))
    await waitFor(() => expect(onSignedOut).toHaveBeenCalledOnce())
    expect(fetchMock).toHaveBeenCalledWith('/api/channels/wa-test/qr', {
      cache: 'no-store', signal: expect.any(AbortSignal),
    })
  })

  it('normalizes international numbers, filters direct chats and keeps iMessage permissions intact', async () => {
    const state = {
      ...configuredMacState, whatsappAvailable: true,
      channels: [...configuredMacState.channels, ...connected.channels],
    }
    const update = vi.spyOn(api, 'updateChannel').mockResolvedValue(state)
    const grant = vi.spyOn(api, 'setBotChannels').mockResolvedValue({ botId: 'sorter', grants: [], state })
    const chat = { chatId: '1', handle: '+14155550102', displayName: 'Direct', isGroup: false, lastMessageAt: null }
    vi.spyOn(api, 'discoverChannelChats').mockResolvedValue({ chats: [
      chat, { ...chat, isGroup: true, displayName: 'Group' }, { ...chat, handle: 'not a number', displayName: 'Other' },
    ] })
    render(<ChannelsTab state={state} roster={roster} onChange={vi.fn()} />)
    const card = within(screen.getByRole('region', { name: /WhatsApp/ }))
    const input = card.getByRole('textbox')
    const add = card.getByRole('button', { name: 'Add' })
    fireEvent.change(input, { target: { value: '+001234567' } })
    fireEvent.click(add)
    expect(card.getByRole('alert')).toHaveTextContent('country code')
    expect(update).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: '+1 (415) 555-0102' } })
    fireEvent.click(add)
    await waitFor(() => expect(update).toHaveBeenCalledWith(whatsapp.id, { allowlist: ['+14155550102'] }))
    fireEvent.click(card.getByRole('button', { name: /Pick from recent chats/ }))
    expect(await card.findByText('Direct')).toBeVisible()
    expect(card.queryByText('Group')).toBeNull()
    expect(card.queryByText('Other')).toBeNull()
    fireEvent.change(card.getByLabelText(/WhatsApp access for Sorter/), { target: { value: 'send' } })
    await waitFor(() => expect(grant).toHaveBeenCalledWith('sorter', [
      ...state.botGrants.sorter!, { channelId: whatsapp.id, canRead: true, canSend: true },
    ]))
  })

  it('allows only revocation until connected and reconnects through the existing channel', async () => {
    const state: ChannelsSnapshot = {
      ...pairing,
      channels: [{ ...whatsapp, status: 'disconnected', allowlist: ['+14155550102'] }],
      botGrants: { chief: [{ channelId: whatsapp.id, canRead: true, canSend: true }] },
    }
    const grant = vi.spyOn(api, 'setBotChannels').mockResolvedValue({ botId: 'chief', grants: [], state })
    const reconnect = vi.spyOn(api, 'testChannel').mockResolvedValue({ ok: false, state: pairing })
    const onChange = vi.fn()
    render(<ChannelsTab state={state} roster={roster} onChange={onChange} />)
    expect(screen.getByRole('textbox')).toBeDisabled()
    expect(screen.getByLabelText(/WhatsApp access for Sorter/)).toBeDisabled()
    const chief = screen.getByLabelText(/WhatsApp access for Chief/)
    expect(within(chief).getByRole('option', { name: /Read only/ })).toBeDisabled()
    fireEvent.change(chief, { target: { value: 'none' } })
    await waitFor(() => expect(grant).toHaveBeenCalledWith('chief', []))
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect WhatsApp' }))
    await waitFor(() => expect(reconnect).toHaveBeenCalledWith(whatsapp.id))
    expect(onChange).toHaveBeenLastCalledWith(pairing)
  })

  it('requires confirmation in Chinese before logging out and removing local access', async () => {
    const remove = vi.spyOn(api, 'deleteChannel')
      .mockRejectedValueOnce(new api.ApiError('internal error detail', 500, 'logout_failed'))
      .mockResolvedValue({ ...pairing, channels: [] })
    const onChange = vi.fn()
    render(<I18nProvider lang="zh-CN"><ChannelsTab state={connected} roster={roster} onChange={onChange} /></I18nProvider>)
    const button = screen.getByRole('button', { name: '退出并移除 WhatsApp' })
    fireEvent.click(button)
    expect(screen.getByRole('alertdialog')).toHaveTextContent('请在手机上检查')
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(remove).not.toHaveBeenCalled()
    fireEvent.click(button)
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '退出并移除 WhatsApp' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('未能清除本机登录信息')
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.click(button)
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '退出并移除 WhatsApp' }))
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({ ...pairing, channels: [] }))
    expect(remove).toHaveBeenCalledWith(whatsapp.id)
  })
})

describe('ChannelsTab & ConnectorsDialog Channels tab', () => {
  it('enables macOS iMessage and lets operator manage allowlist, recent chat picker, permissions, and teammate grants', async () => {
    const onChange = vi.fn()
    vi.spyOn(api, 'createChannel').mockResolvedValue({ id: 'ch-imessage-1', state: configuredMacState })
    vi.spyOn(api, 'updateChannel').mockResolvedValue({
      ...configuredMacState,
      channels: [{ ...configuredMacState.channels[0]!, allowlist: ['+14155550101', 'alice@icloud.com'] }],
    })
    vi.spyOn(api, 'testChannel').mockResolvedValue({ ok: true, state: configuredMacState })
    vi.spyOn(api, 'setBotChannels').mockResolvedValue({ botId: 'sorter', grants: [], state: configuredMacState })
    vi.spyOn(api, 'discoverChannelChats').mockResolvedValue({
      chats: [
        { chatId: 'iMessage;-;+14155550101', handle: '+14155550101', displayName: 'Alice', isGroup: false, lastMessageAt: 1000 },
        { chatId: 'iMessage;-;bob@icloud.com', handle: 'bob@icloud.com', displayName: 'Bob', isGroup: false, lastMessageAt: 2000 },
      ],
    })
    vi.spyOn(api, 'openMacOsChannelSettings').mockResolvedValue()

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
    await waitFor(() => expect(api.setBotChannels).toHaveBeenCalledWith('sorter', [
      { channelId: 'ch-imessage-1', canRead: true, canSend: true },
    ]))
  })

  it('revokes access only for the selected teammate and preserves their other channels', async () => {
    const other = { channelId: 'ch-other', canRead: true, canSend: false }
    const state = { ...configuredMacState, botGrants: {
      chief: configuredMacState.botGrants.sorter!,
      sorter: [...configuredMacState.botGrants.sorter!, other],
    } }
    const save = vi.spyOn(api, 'setBotChannels').mockResolvedValue({ botId: 'sorter', grants: [other], state })
    render(<ChannelsTab state={state} roster={roster} onChange={vi.fn()} />)
    fireEvent.change(screen.getByLabelText(/Channel access for Sorter/), { target: { value: 'none' } })
    await waitFor(() => expect(save).toHaveBeenCalledWith('sorter', [other]))
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('does not show delayed recent chats after Full Disk Access is revoked or restored', async () => {
    let finish!: (value: Awaited<ReturnType<typeof api.discoverChannelChats>>) => void
    vi.spyOn(api, 'discoverChannelChats').mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    const props = { roster, onChange: vi.fn() }
    const view = render(<ChannelsTab {...props} state={configuredMacState} />)
    fireEvent.click(screen.getByRole('button', { name: /Pick from recent chats/ }))
    view.rerender(<ChannelsTab {...props} state={{ ...configuredMacState, channels: [{
      ...configuredMacState.channels[0]!, status: 'needs_permission',
      permissions: { fullDiskAccess: 'denied', automationMessages: 'unknown' },
    }] }} />)
    expect(screen.queryByRole('button', { name: /Pick from recent chats/ })).toBeNull()
    await act(async () => finish({ chats: [
      { chatId: 'test', handle: 'test@example.org', displayName: 'Private contact', isGroup: false, lastMessageAt: null },
    ] }))
    view.rerender(<ChannelsTab {...props} state={configuredMacState} />)
    expect(screen.queryByText('Private contact')).toBeNull()
  })

  it('keeps unsaved input on errors and reports an unverified Automation permission in Chinese', async () => {
    vi.spyOn(api, 'updateChannel').mockRejectedValue(new api.ApiError('bad input', 400, 'invalid_allowlist'))
    vi.spyOn(api, 'testChannel').mockResolvedValue({ ok: true, state: configuredMacState })
    render(<I18nProvider lang="zh-CN"><ChannelsTab state={configuredMacState} roster={roster} onChange={vi.fn()} /></I18nProvider>)
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'check me' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('请检查联系人列表')
    expect(input).toHaveValue('check me')
    fireEvent.click(screen.getByRole('button', { name: '检测权限' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('部分权限未能确认')
    expect(screen.queryByText('iMessage 权限已就绪。')).toBeNull()
  })

  it('does not reuse a cached contact list or recent chat response', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(configuredMacState))
      .mockResolvedValueOnce(Response.json({ chats: [] }))
    await api.fetchChannels()
    await api.discoverChannelChats('test')
    expect(fetchMock).toHaveBeenCalledWith('/api/channels', { cache: 'no-store' })
    expect(fetchMock).toHaveBeenCalledWith('/api/channels/test/chats?limit=40', { cache: 'no-store' })
  })

  it('confirms removal before revoking all access and allows cancellation', async () => {
    const remove = vi.spyOn(api, 'deleteChannel').mockResolvedValue(emptyMacState)
    const onChange = vi.fn()
    render(<ChannelsTab state={configuredMacState} roster={roster} onChange={onChange} />)
    const button = screen.getByRole('button', { name: 'Remove channel' })
    fireEvent.click(button)
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' }))
    expect(remove).not.toHaveBeenCalled()
    fireEvent.click(button)
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove channel' }))
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(emptyMacState))
    expect(remove).toHaveBeenCalledWith('ch-imessage-1')
  })

  it('only lists direct iMessage chats and clears the picker when the local account changes', async () => {
    const direct = { chatId: 'one', handle: 'test@example.org', displayName: 'Direct chat', isGroup: false, lastMessageAt: null }
    vi.spyOn(api, 'discoverChannelChats').mockResolvedValue({ chats: [
      direct,
      { ...direct, chatId: 'two', displayName: 'Group chat', isGroup: true },
      { ...direct, chatId: 'three', displayName: 'Phone chat', service: 'SMS' },
    ] })
    const props = { roster, onChange: vi.fn() }
    const view = render(<ChannelsTab {...props} state={configuredMacState} />)
    fireEvent.click(screen.getByRole('button', { name: /Pick from recent chats/ }))
    expect(await screen.findByText('Direct chat')).toBeVisible()
    expect(screen.queryByText('Group chat')).toBeNull()
    expect(screen.queryByText('Phone chat')).toBeNull()
    view.rerender(<ChannelsTab {...props} state={{ ...configuredMacState, channels: [{
      ...configuredMacState.channels[0]!, id: 'ch-imessage-2',
    }] }} />)
    expect(screen.queryByText('Direct chat')).toBeNull()
  })

  it('shows Channels tab inside ConnectorsDialog and indicates macOS-only on Linux', () => {
    const linuxState: ChannelsSnapshot = { platform: 'linux', whatsappAvailable: false, channels: [], botGrants: {} }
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
    expect(screen.getByText('Unavailable')).toBeVisible()
    expect(screen.queryByRole('button', { name: /Enable iMessage/ })).toBeNull()
  })
})
