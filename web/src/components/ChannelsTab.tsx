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
import { WhatsAppPairing } from './WhatsAppPairing'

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

type ChannelsTabProps = {
  state: ChannelsSnapshot
  roster: Roster
  qrUpdates?: Readonly<Record<string, number>>
  onChange: (next: ChannelsSnapshot) => void
  onSignedOut?: () => void
}

function whatsappPhone(raw: string) {
  const phone = raw.replace(/[ ()-]/g, '')
  return /^\+[1-9]\d{5,14}$/.test(phone) ? phone : null
}

export function ChannelsTab(props: ChannelsTabProps) {
  const t = useT()
  const [busy, setBusy] = useState<string | null>(null)
  return (
    <div className="channels-tab">
      <p className="conn-intro">{t('channels.intro')}</p>
      <ChannelCard {...props} kind="imessage" busy={busy} setBusy={setBusy} />
      <ChannelCard {...props} kind="whatsapp" busy={busy} setBusy={setBusy} />
    </div>
  )
}

function ChannelCard({ kind, state, roster, qrUpdates, onChange, onSignedOut, busy, setBusy }: ChannelsTabProps & {
  kind: 'imessage' | 'whatsapp'
  busy: string | null
  setBusy: (busy: string | null) => void
}) {
  const t = useT()
  const whatsapp = kind === 'whatsapp'
  const account = state.channels.find((c) => c.kind === kind)
  const available = whatsapp ? state.whatsappAvailable : state.platform === 'darwin'
  const [showQrFor, setShowQrFor] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [handleDraft, setHandleDraft] = useState('')
  const [recentChats, setRecentChats] = useState<ChannelDiscoveredChat[] | null>(null)
  const [confirmRemove, setConfirmRemove] = useState<ChannelAccountView | null>(null)
  const chatRequest = useRef(0)
  const supported = available && account?.platformSupported
  const canGrant = supported && (!whatsapp || account.status === 'connected')
  const canDiscover = supported && (whatsapp ? account.status === 'connected' : account.permissions?.fullDiskAccess === 'granted')
  const ready = canDiscover && account.permissions?.automationMessages === 'granted' && account.status === 'connected'
  const placeholder = t(whatsapp ? 'channels.whatsapp.number' : 'channels.allowlistPlaceholder')

  useEffect(() => {
    if (account?.status !== 'pairing' || !supported) setShowQrFor(null)
  }, [account?.id, account?.status, supported])

  useEffect(() => {
    setHandleDraft('')
    setConfirmRemove(null)
    setError(null)
    setNotice(null)
  }, [account?.id, account?.phone])

  useEffect(() => {
    ++chatRequest.current
    setRecentChats(null)
  }, [account?.id, account?.phone, canDiscover])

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
    if (!whatsapp) {
      setError(err instanceof ApiError ? errorText(t, err) : t('channels.requestFailed'))
      return
    }
    // 配对失败的响应可能涉及登录信息，界面只显示可操作的固定提示。
    const code = err instanceof ApiError ? err.code : undefined
    if (code === 'pair_first') setError(t('error.pair_first'))
    else if (code === 'invalid_contact') setError(t('channels.whatsapp.invalidNumber'))
    else if (code === 'logout_failed') setError(t('channels.whatsapp.logoutFailed'))
    else setError(t('channels.whatsapp.failed'))
  }

  const getBotLevel = (channelId: string, botId: string): ChannelAccessLevel => {
    const grant = (state.botGrants[botId] ?? []).find((g) => g.channelId === channelId)
    if (!grant) return 'none'
    if (grant.canSend) return 'send'
    if (grant.canRead) return 'read'
    return 'none'
  }

  const enable = async () => {
    setBusy('enable')
    setError(null)
    setNotice(null)
    try {
      const res = await createChannel(whatsapp ? { kind } : { kind, label: 'iMessage (macOS)' })
      if (whatsapp) setShowQrFor(res.id)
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
      if (whatsapp) {
        setShowQrFor(ch.id)
        return
      }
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
    if (!canGrant) return
    const raw = (value ?? handleDraft).trim()
    if (!raw) return
    const handle = whatsapp ? whatsappPhone(raw) : raw
    if (!handle) {
      setError(t('channels.whatsapp.invalidNumber'))
      return
    }
    if (await saveAllowlist(ch, [...ch.allowlist, handle])) {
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
        !chat.isGroup && chat.handle.trim() && (!chat.service || chat.service.toLowerCase() === kind)
        && (!whatsapp || whatsappPhone(chat.handle)),
      ))
    } catch (err) {
      if (request === chatRequest.current || err instanceof SignedOut) handleErr(err)
    } finally {
      setBusy(null)
    }
  }

  const setBotAccess = async (ch: ChannelAccountView, targetBotId: string, level: ChannelAccessLevel) => {
    if (level !== 'none' && !canGrant) return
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
    setShowQrFor(null)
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

  const pairing = whatsapp && account?.status === 'pairing' && supported
  const title = t(whatsapp ? 'channels.whatsapp.title' : 'channels.imessage.title')
  const removeLabel = t(whatsapp ? 'channels.whatsapp.logout' : 'channels.remove')
  return (
    <>
      <section className="channel-card" aria-label={title}>
        <div className="connector-card-head">
          <span className="connector-app-title">
            <span className="connector-app-name">{title}</span>
            {whatsapp && account?.phone ? (
              <bdi className="channel-phone" dir="ltr">{account.phone}</bdi>
            ) : <span className="connector-native-badge">{t('channels.localBadge')}</span>}
          </span>
          {account ? (
            <span className={`connector-status ${statusTone(account.status)}`} role="status">
              {t(`channels.status.${account.status}` as MessageKey)}
            </span>
          ) : available ? (
            <button type="button" className="primary connector-connect-btn" disabled={busy !== null} onClick={() => void enable()}>
              <PlusIcon size={12} />
              <span>{t(whatsapp ? 'channels.whatsapp.enable' : 'channels.imessage.enable')}</span>
            </button>
          ) : (
            <span className="connector-status">{t(whatsapp ? 'channels.unavailable' : 'channels.macosOnly')}</span>
          )}
        </div>
        <p className="channel-desc">{t(whatsapp ? 'channels.whatsapp.desc' : 'channels.imessage.desc')}</p>
        {!available || (account && !supported) ? (
          <div className="connector-empty">{t(whatsapp ? 'channels.whatsapp.unsupported' : 'channels.imessage.unsupported')}</div>
        ) : whatsapp ? (
          <div className="channel-alert">{t('channels.whatsapp.warning')}</div>
        ) : null}
        {error ? <div className="form-error connectors-error" role="alert">{error}</div> : null}
        {notice && ready ? <div className="conn-check ok" role="status">✓ {notice}</div> : null}
        {account ? (
          <div className="channel-body">
            {account.lastError && !error && (!whatsapp || account.status === 'error') ? (
              <div className="channel-alert" role="status">{whatsapp ? t('channels.whatsapp.failed') : account.lastError}</div>
            ) : null}

            {pairing && showQrFor === account.id && !confirmRemove ? (
              <WhatsAppPairing
                key={`${account.id}:${qrUpdates?.[account.id] ?? 0}`}
                channelId={account.id}
                onClose={() => setShowQrFor(null)}
                onSignedOut={onSignedOut}
              />
            ) : whatsapp && supported && account.status !== 'connected' ? (
              <div className="channel-section-head">
                <button
                  type="button" className="primary connector-connect-btn" disabled={busy !== null}
                  onClick={() => pairing ? setShowQrFor(account.id) : void runTest(account)}
                >
                  {t(pairing ? 'channels.whatsapp.show' : 'channels.whatsapp.reconnect')}
                </button>
              </div>
            ) : null}

            {/* macOS Permission diagnostics */}
            {!whatsapp && supported ? (
              <div className="channel-section">
                <div className="channel-section-head">
                  <span className="channel-section-title">{t('channels.permissionsTitle')}</span>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void runTest(account)}
                  >
                    {busy === `test:${account.id}` ? t('channels.testing') : t('channels.testBtn')}
                  </button>
                </div>
                <div className="channel-perm-list">
                  <div className="channel-perm-row">
                    <div className="channel-perm-info">
                      <span className="channel-perm-name">{t('channels.perm.fda')}</span>
                      <span className="channel-perm-why">{t('channels.perm.fdaWhy')}</span>
                    </div>
                    <div className="channel-perm-actions">
                      <span className={`connector-status ${permTone(account.permissions?.fullDiskAccess)}`}>
                        {t(`channels.permState.${account.permissions?.fullDiskAccess ?? 'unknown'}` as MessageKey)}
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
                      <span className={`connector-status ${permTone(account.permissions?.automationMessages)}`}>
                        {t(`channels.permState.${account.permissions?.automationMessages ?? 'unknown'}` as MessageKey)}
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
                  {t('channels.allowlistTitle', { count: account.allowlist.length })}
                </span>
                {canDiscover ? (
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void loadRecentChats(account)}
                  >
                    {busy === `chats:${account.id}` ? t('channels.loadingChats') : t('channels.pickRecent')}
                  </button>
                ) : null}
              </div>
              <p className="channel-hint">
                {t(whatsapp && !canGrant ? 'channels.whatsapp.connectFirst' : 'channels.allowlistHint')}
              </p>

              <form
                className="channel-allowlist-form"
                onSubmit={(e) => {
                  e.preventDefault()
                  if (!busy) void addHandle(account)
                }}
              >
                <input
                  type={whatsapp ? 'tel' : 'text'}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={handleDraft}
                  placeholder={placeholder}
                  aria-label={placeholder}
                  disabled={busy !== null || !canGrant}
                  onChange={(e) => setHandleDraft(e.target.value)}
                />
                <button type="submit" className="primary" disabled={!canGrant || !handleDraft.trim() || busy !== null}>
                  {t('channels.addContact')}
                </button>
              </form>

              {account.allowlist.length === 0 ? (
                <div className="channel-empty-note">{t('channels.allowlistEmpty')}</div>
              ) : (
                <div className="channel-chips">
                  {account.allowlist.map((handle) => (
                    <span className="channel-chip" key={handle}>
                      <span>{handle}</span>
                      <button
                        type="button"
                        aria-label={t('channels.removeContactAria', { handle })}
                        disabled={busy !== null}
                        onClick={() => void removeHandle(account, handle)}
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
                    <div className="connector-no-bots">{t(whatsapp ? 'channels.whatsapp.empty' : 'channels.recentChatsEmpty')}</div>
                  ) : (
                    <div className="channel-recent-list">
                      {recentChats.map((chat) => {
                        const already = account.allowlist.some(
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
                              onClick={() => void addHandle(account, chat.handle)}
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
                    const level = getBotLevel(account.id, botId)
                    return (
                      <div className="channel-grant-row" key={botId}>
                        <span className="channel-grant-bot">
                          {bot?.emoji ? <span aria-hidden="true">{bot.emoji}</span> : null}
                          <span>{bot?.name ?? botId}</span>
                        </span>
                        <select
                          className="panel-space-select"
                          aria-label={t(whatsapp ? 'channels.whatsapp.grantAria' : 'channels.grantAria', { name: bot?.name ?? botId })}
                          value={level}
                          disabled={busy !== null || (!canGrant && level === 'none')}
                          onChange={(e) => void setBotAccess(account, botId, e.target.value as ChannelAccessLevel)}
                        >
                          <option value="none">{t('channels.access.none')}</option>
                          <option value="read" disabled={!canGrant}>{t('channels.access.read')}</option>
                          <option value="send" disabled={!canGrant}>{t('channels.access.send')}</option>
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
                onClick={() => { setShowQrFor(null); setConfirmRemove(account) }}
              >
                {removeLabel}
              </button>
            </div>
          </div>
        ) : null}
      </section>

      {confirmRemove ? (
        <ConfirmDialog
          message={t(whatsapp ? 'channels.whatsapp.confirmLogout' : 'channels.confirmRemove', {
            name: confirmRemove.phone ?? confirmRemove.label,
          })}
          confirmLabel={removeLabel}
          cancelLabel={t('confirm.cancel')}
          onConfirm={() => {
            const target = confirmRemove
            setConfirmRemove(null)
            void doRemove(target)
          }}
          onCancel={() => setConfirmRemove(null)}
        />
      ) : null}
    </>
  )
}
