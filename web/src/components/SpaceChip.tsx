import type { SpaceUpdatedPayload } from '../types'
import { useT, type MessageKey } from '../i18n'
import { ChevronRightIcon, LayoutGridIcon } from './Icons'

const VALID_SPACE_ID_RE = /^space-[0-9a-f]{8}$/

export function SpaceChip({ payload }: { payload: SpaceUpdatedPayload }) {
  const t = useT()
  const labelKey = `spaceChip.kind.${payload.kind}` as MessageKey
  const canOpen = typeof payload.spaceId === 'string' && VALID_SPACE_ID_RE.test(payload.spaceId)
  return (
    <div className={`space-chip${payload.tainted ? ' tainted' : ''}`}>
      <div className="space-chip-head">
        <span className="space-chip-badge" aria-hidden="true">
          <LayoutGridIcon size={13} />
        </span>
        <span className="space-chip-label">{t(labelKey)}</span>
        {payload.tainted ? <span className="feed-tainted-badge">{t('spaceChip.tainted')}</span> : null}
        {canOpen ? (
          <a className="space-chip-open" href={`#space=${payload.spaceId}`}>
            <span>{t('spaceChip.open')}</span>
            <ChevronRightIcon size={12} />
          </a>
        ) : null}
      </div>
      <div className="space-chip-body">
        <div className="space-chip-title">{payload.spaceTitle}</div>
        {payload.diff ? (
          <pre className="memory-diff">{payload.diff}</pre>
        ) : payload.summary ? (
          <div className="space-chip-summary">{payload.summary}</div>
        ) : null}
      </div>
    </div>
  )
}
