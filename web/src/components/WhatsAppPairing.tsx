import { useEffect, useState } from 'react'
import { fetchChannelQr, SignedOut } from '../api'
import { useT } from '../i18n'

export function WhatsAppPairing({ channelId, onClose, onSignedOut }: {
  channelId: string
  onClose: () => void
  onSignedOut?: () => void
}) {
  const t = useT()
  const [image, setImage] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void fetchChannelQr(channelId, signal).then(({ qr }) => {
      if (signal.aborted || qr === null) return
      // 只接受网关直接生成的 PNG，避免把登录信息交给外部图片地址。
      if (/^data:image\/png;base64,[a-zA-Z0-9+/]+={0,2}$/.test(qr)) setImage(qr)
      else setFailed(true)
    }).catch((err: unknown) => {
      if (signal.aborted) return
      if (err instanceof SignedOut) onSignedOut?.()
      setFailed(true)
    })
    return () => controller.abort()
  }, [channelId, onSignedOut, retry])

  return (
    <div className="whatsapp-pairing">
      {image ? (
        <img
          src={image} draggable={false} alt={t('channels.whatsapp.qrAlt')}
          onError={() => { setImage(null); setFailed(true) }}
        />
      ) : null}
      <div className="channel-section">
        <strong>{t('channels.whatsapp.scan')}</strong>
        <span>{t('channels.whatsapp.keepPrivate')}</span>
        {!image && !failed ? <span role="status">{t('channels.whatsapp.waiting')}</span> : null}
        {failed ? <span role="alert">{t('channels.whatsapp.qrError')}</span> : null}
        <div className="channel-perm-actions">
          {!image ? (
            <button type="button" onClick={() => { setFailed(false); setRetry((n) => n + 1) }}>
              {t('channels.whatsapp.refresh')}
            </button>
          ) : null}
          <button type="button" onClick={onClose}>{t('channels.whatsapp.hide')}</button>
        </div>
      </div>
    </div>
  )
}
