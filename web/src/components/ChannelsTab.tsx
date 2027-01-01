import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ApiError,
  SignedOut,
  createChannel,
  deleteChannel,
  discoverChannelChats,
  openMacOsChannelSettings,
  setBotChannels,
  testChannel,
  updateChannel,
  withChannelAccess,
} from '../api'
import { useT, type MessageKey } from '../i18n'
import { errorText } from '../i18n/describe'
import type {
  ChannelAccountView,
  ChannelDiscoveredChat,
  ChannelPermissionState,
  ChannelsSnapshot,
} from '../types'
import { ConfirmDialog } from './ConfirmDialog'
import type { Roster } from './ConnectorsDialog'
import { PlusIcon, XIcon } from './Icons'

type ChannelAccessLevel = 'none' | 'read' | 'send'

function permTone(state: ChannelPermissionState | undefined): string {
  if (state === 'granted') return 'active'
  if (state === 'denied') return 'failed'
  return 'pending'
}

function statusTone(status: ChannelAccountView['status']): string {
  if (status === 'connected') return 'active'
  if (status === 'needs_permission' || status === 'pairing') return 'expired'
  if (status === 'error') return 'failed'
  return ''
}

export function ChannelsTab({
  state,
  roster,
  onChange,
  onSignedOut,
}: {
  state: ChannelsSnapshot
  roster: Roster
  onChange: (next: ChannelsSnapshot) => void
  onSignedOut?: () => void
}) {
  const t = useT()
  const isMac = state.platform === 'darwin'
  const imessage = useMemo(
    () => state.channels.find((c) => c.kind === 'imessage') ?? null,
    [state.channels],
  )

  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [handleDraft, setHandleDraft] = useState('')
  const [recentChats, setRecentChats] = useState<ChannelDiscoveredChat[] | null>(null)
  const [confirmRemove, setConfirmRemove] = useState<ChannelAccountView | null>(null)
  const chatRequest = useRef(0)
  const supported = isMac && imessage?.platformSupported
  const canDiscover = supported && imessage.permissions?.fullDiskAccess === 'granted'
  const ready = canDiscover && imessage.permissions?.automationMessages === 'granted' && imessage.status === 'connected'

  useEffect(() => {
    setHandleDraft('')
    setConfirmRemove(null)
    setError(null)
    setNotice(null)
  }, [imessage?.id])

  useEffect(() => {
    ++chatRequest.current
    setRecentChats(null)
  }, [imessage?.id, canDiscover])

  const botIds = useMemo(() => {
    const ids = Object.keys(roster)
    for (const id of Object.keys(state.botGrants)) {
      if (!ids.includes(id)) ids.push(id)
    }
    return ids
  }, [roster, state.botGrants])

  const handleErr = (err: unknown) => {
    if (err instanceof SignedOut) {
      onSignedOut?.()
      return
    }
    setError(err instanceof ApiError ? errorText(t, err) : t('channels.requestFailed'))
  }

  const getBotLevel = (channelId: string, botId: string): ChannelAccessLevel => {
    const grant = (state.botGrants[botId] ?? []).find((g) => g.channelId === channelId)
    if (!grant) return 'none'
    if (grant.canSend) return 'send'
    if (grant.canRead) return 'read'
    return 'none'
  }

  const enableImessage = async () => {
    setBusy('enable')
    setError(null)
    setNotice(null)
    try {
      const res = await createChannel({ kind: 'imessage', label: 'iMessage (macOS)' })
      onChange(res.state)
    } catch (err) {
      handleErr(err)
    } finally {
      setBusy(null)
    }
  }

  const runTest = async (ch: ChannelAccountView) => {
    setBusy(`test:${ch.id}`)
    setError(null)
    setNotice(null)
    try {
      const res = await testChannel(ch.id)
      onChange(res.state)
      const checked = res.state.channels.find((item) => item.id === ch.id)
      if (res.ok && checked?.status === 'connected' && checked.permissions?.fullDiskAccess === 'granted' && checked.permissions.automationMessages === 'granted') {
        setNotice(t('channels.testOk'))
      } else {
        setError(t('channels.testIncomplete'))
      }
    } catch (err) {
      handleErr(err)
    } finally {
      setBusy(null)
    }
  }

  const openSettings = async (target: 'full_disk_access' | 'automation') => {
    setBusy(`settings:${target}`)
    setError(null)
    setNotice(null)
    try {
      await openMacOsChannelSettings(target)
    } catch (err) {
      handleErr(err)
    } finally {
      setBusy(null)
    }
  }

  const saveAllowlist = async (ch: ChannelAccountView, nextList: string[]) => {
    setBusy(`allowlist:${ch.id}`)
    setError(null)
    setNotice(null)
    try {
      const next = await updateChannel(ch.id, { allowlist: nextList })
      onChange(next)
      return true
    } catch (err) {
      handleErr(err)
      return false
    } finally {
      setBusy(null)
    }
  }

  const addHandle = async (ch: ChannelAccountView, value?: string) => {
    const raw = (value ?? handleDraft).trim()
    if (!raw) return
    if (await saveAllowlist(ch, [...ch.allowlist, raw])) {
      if (value === undefined) setHandleDraft('')
      else setRecentChats(null)
    }
  }

  const removeHandle = async (ch: ChannelAccountView, handle: string) => {
    await saveAllowlist(ch, ch.allowlist.filter((h) => h !== handle))
  }

  const loadRecentChats = async (ch: ChannelAccountView) => {
    const request = ++chatRequest.current
    setBusy(`chats:${ch.id}`)
    setError(null)
    setNotice(null)
    setRecentChats(null)
    try {
      const res = await discoverChannelChats(ch.id, 30)
      if (request === chatRequest.current) setRecentChats(res.chats.filter((chat) =>
        !chat.isGroup && chat.handle.trim() && (!chat.service || chat.service.toLowerCase() === 'imessage'),
      ))
    } catch (err) {
      if (request === chatRequest.current || err instanceof SignedOut) handleErr(err)
    } finally {
      setBusy(null)
    }
  }

  const setBotAccess = async (ch: ChannelAccountView, targetBotId: string, level: ChannelAccessLevel) => {
    setBusy(`grant:${targetBotId}`)
    setError(null)
    setNotice(null)
    try {
      // 只修改选中的同事，避免用旧快照重新授予其他同事刚撤销的权限。
      const grants = withChannelAccess(state.botGrants[targetBotId] ?? [], ch.id, level)
      const next = await setBotChannels(targetBotId, grants)
      onChange(next.state)
    } catch (err) {
      handleErr(err)
    } finally {
      setBusy(null)
    }
  }

  const doRemove = async (ch: ChannelAccountView) => {
    setBusy(`delete:${ch.id}`)
    setError(null)
    setNotice(null)
    try {
      const next = await deleteChannel(ch.id)
      setRecentChats(null)
      onChange(next)
    } catch (err) {
      handleErr(err)
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="channels-tab">
      <p className="conn-intro">{t('channels.intro')}</p>

      {error ? <div className="form-error connectors-error" role="alert">{error}</div> : null}
      {notice && ready ? <div className="conn-check ok" role="status">✓ {notice}</div> : null}

      <div className="channel-card">
        <div className="connector-card-head">
          <span className="connector-app-title">
            <span className="connector-app-name">{t('channels.imessage.title')}</span>
            <span className="connector-native-badge">{t('channels.localBadge')}</span>
          </span>
          {imessage ? (
            <span className={`connector-status ${statusTone(imessage.status)}`}>
              {t(`channels.status.${imessage.status}` as MessageKey)}
            </span>
          ) : isMac ? (
            <button
              type="button"
              className="primary connector-connect-btn"
              disabled={busy !== null}
              onClick={() => void enableImessage()}
            >
              <PlusIcon size={12} />
              <span>{t('channels.imessage.enable')}</span>
            </button>
          ) : (
            <span className="connector-status">{t('channels.macosOnly')}</span>
          )}
        </div>

        <p className="channel-desc">{t('channels.imessage.desc')}</p>

        {!isMac || (imessage && !supported) ? (
          <div className="connector-empty">{t('channels.imessage.unsupported')}</div>
        ) : null}

        {imessage ? (
          <div className="channel-body">
            {imessage.lastError && !error ? (
              <div className="channel-alert" role="status">{imessage.lastError}</div>
            ) : null}

            {/* macOS Permission diagnostics */}
            {supported ? (
              <div className="channel-section">
                <div className="channel-section-head">
                  <span className="channel-section-title">{t('channels.permissionsTitle')}</span>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void runTest(imessage)}
                  >
                    {busy === `test:${imessage.id}` ? t('channels.testing') : t('channels.testBtn')}
                  </button>
                </div>
                <div className="channel-perm-list">
                  <div className="channel-perm-row">
                    <div className="channel-perm-info">
                      <span className="channel-perm-name">{t('channels.perm.fda')}</span>
                      <span className="channel-perm-why">{t('channels.perm.fdaWhy')}</span>
                    </div>
                    <div className="channel-perm-actions">
                      <span className={`connector-status ${permTone(imessage.permissions?.fullDiskAccess)}`}>
                        {t(`channels.permState.${imessage.permissions?.fullDiskAccess ?? 'unknown'}` as MessageKey)}
                      </span>
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void openSettings('full_disk_access')}
                      >
                        {t('channels.openSettings')}
                      </button>
                    </div>
                  </div>
                  <div className="channel-perm-row">
                    <div className="channel-perm-info">
                      <span className="channel-perm-name">{t('channels.perm.automation')}</span>
                      <span className="channel-perm-why">{t('channels.perm.automationWhy')}</span>
                    </div>
                    <div className="channel-perm-actions">
                      <span className={`connector-status ${permTone(imessage.permissions?.automationMessages)}`}>
                        {t(`channels.permState.${imessage.permissions?.automationMessages ?? 'unknown'}` as MessageKey)}
                      </span>
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void openSettings('automation')}
                      >
                        {t('channels.openSettings')}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            ) : null}

            {/* Contact Allowlist */}
            <div className="channel-section">
              <div className="channel-section-head">
                <span className="channel-section-title">
                  {t('channels.allowlistTitle', { count: imessage.allowlist.length })}
                </span>
                {canDiscover ? (
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void loadRecentChats(imessage)}
                  >
                    {busy === `chats:${imessage.id}` ? t('channels.loadingChats') : t('channels.pickRecent')}
                  </button>
                ) : null}
              </div>
              <p className="channel-hint">{t('channels.allowlistHint')}</p>

              <form
                className="channel-allowlist-form"
                onSubmit={(e) => {
                  e.preventDefault()
                  if (supported && !busy) void addHandle(imessage)
                }}
              >
                <input
                  type="text"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={handleDraft}
                  placeholder={t('channels.allowlistPlaceholder')}
                  aria-label={t('channels.allowlistPlaceholder')}
                  disabled={busy !== null || !supported}
                  onChange={(e) => setHandleDraft(e.target.value)}
                />
                <button type="submit" className="primary" disabled={!supported || !handleDraft.trim() || busy !== null}>
                  {t('channels.addContact')}
                </button>
              </form>

              {imessage.allowlist.length === 0 ? (
                <div className="channel-empty-note">{t('channels.allowlistEmpty')}</div>
              ) : (
                <div className="channel-chips">
                  {imessage.allowlist.map((handle) => (
                    <span className="channel-chip" key={handle}>
                      <span>{handle}</span>
                      <button
                        type="button"
                        aria-label={t('channels.removeContactAria', { handle })}
                        disabled={busy !== null}
                        onClick={() => void removeHandle(imessage, handle)}
                      >
                        <XIcon size={11} />
                      </button>
                    </span>
                  ))}
                </div>
              )}

              {canDiscover && recentChats ? (
                <div className="channel-recent-box">
                  <div className="channel-recent-head">
                    <span>{t('channels.recentChatsTitle')}</span>
                    <button type="button" onClick={() => setRecentChats(null)}>{t('connectors.cancel')}</button>
                  </div>
                  {recentChats.length === 0 ? (
                    <div className="connector-no-bots">{t('channels.recentChatsEmpty')}</div>
                  ) : (
                    <div className="channel-recent-list">
                      {recentChats.map((chat) => {
                        const already = imessage.allowlist.some(
                          (h) => h.toLowerCase() === chat.handle.toLowerCase(),
                        )
                        return (
                          <div className="channel-recent-row" key={chat.chatId}>
                            <div className="channel-recent-meta">
                              <span className="channel-recent-name">{chat.displayName}</span>
                              {chat.displayName !== chat.handle ? (
                                <span className="channel-recent-handle">{chat.handle}</span>
                              ) : null}
                            </div>
                            <button
                              type="button"
                              disabled={already || busy !== null}
                              onClick={() => void addHandle(imessage, chat.handle)}
                            >
                              {already ? t('channels.added') : t('channels.addContact')}
                            </button>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              ) : null}
            </div>

            {/* Teammate Access */}
            <div className="channel-section">
              <div className="channel-section-title">{t('channels.grantsTitle')}</div>
              <p className="channel-hint">{t('channels.grantsHint')}</p>
              {botIds.length === 0 ? (
                <div className="connector-no-bots">{t('connectors.noTeammates')}</div>
              ) : (
                <div className="channel-grants-list">
                  {botIds.map((botId) => {
                    const bot = roster[botId]
                    const level = getBotLevel(imessage.id, botId)
                    return (
                      <div className="channel-grant-row" key={botId}>
                        <span className="channel-grant-bot">
                          {bot?.emoji ? <span aria-hidden="true">{bot.emoji}</span> : null}
                          <span>{bot?.name ?? botId}</span>
                        </span>
                        <select
                          className="panel-space-select"
                          aria-label={t('channels.grantAria', { name: bot?.name ?? botId })}
                          value={level}
                          disabled={busy !== null}
                          onChange={(e) => void setBotAccess(imessage, botId, e.target.value as ChannelAccessLevel)}
                        >
                          <option value="none">{t('channels.access.none')}</option>
                          <option value="read" disabled={!supported && level === 'none'}>{t('channels.access.read')}</option>
                          <option value="send" disabled={!supported}>{t('channels.access.send')}</option>
                        </select>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>

            <div className="channel-footer-actions">
              <button
                type="button"
                className="danger"
                disabled={busy !== null}
                onClick={() => setConfirmRemove(imessage)}
              >
                {t('channels.remove')}
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {/* Upcoming local channels roadmap cards */}
      <div className="channel-card channel-card-upcoming">
        <div className="connector-card-head">
          <span className="connector-app-title">
            <span className="connector-app-name">{t('channels.whatsapp.title')}</span>
            <span className="connector-status">{t('channels.plannedBadge')}</span>
          </span>
        </div>
        <p className="channel-desc">{t('channels.whatsapp.desc')}</p>
      </div>

      {confirmRemove ? (
        <ConfirmDialog
          message={t('channels.confirmRemove', { name: confirmRemove.label })}
          confirmLabel={t('channels.remove')}
          cancelLabel={t('confirm.cancel')}
          onConfirm={() => {
            const target = confirmRemove
            setConfirmRemove(null)
            void doRemove(target)
          }}
          onCancel={() => setConfirmRemove(null)}
        />
      ) : null}
    </div>
  )
}
