import { useEffect, useState, type ComponentType } from 'react'
import { useT } from '../i18n'
import { useEscape } from './ConfirmDialog'

function LoadingView({ failed, retry, onClose }: {
  failed: boolean
  retry: () => void
  onClose?: () => void
}) {
  const t = useT()
  useEscape(onClose)
  const message = t(failed ? 'view.loadFailed' : 'view.loading')
  const content = (
    <>
      <p role={failed ? 'alert' : 'status'} className="confirm-message">{message}</p>
      <div className="confirm-buttons">
        {onClose && <button type="button" autoFocus onClick={onClose}>{t('confirm.cancel')}</button>}
        {failed && <button type="button" className="primary" onClick={retry}>{t('view.retry')}</button>}
      </div>
    </>
  )
  return onClose ? (
    <div className="modal-scrim">
      <div className="modal confirm-modal" role="dialog" aria-modal="true" aria-label={message}>{content}</div>
    </div>
  ) : <div className="deferred-inline">{content}</div>
}

/** Cache successful imports only. A failed panel should leave the rest of the workspace mounted. */
export function deferredView<K extends string, P extends object>(name: K, load: () => Promise<Record<K, ComponentType<P>>>) {
  let cached: ComponentType<P> | undefined
  let failures = 0
  const loadView = async () => {
    // Browsers remember failed module URLs. Retry the same build's chunk with a fresh URL.
    const path = failures ? document.querySelector<HTMLMetaElement>(`meta[name="view:${name}"]`)?.content : null
    const module: Record<K, ComponentType<P>> = path && new RegExp(`^/assets/${name}-[\\w-]+\\.js$`).test(path)
      ? await import(/* @vite-ignore */ `${path}?retry=${failures}`)
      : await load()
    if (!module[name]) throw new Error(`Missing view ${name}`)
    return module[name]
  }
  return function DeferredView(props: P & { onClose?: () => void }) {
    const [View, setView] = useState(() => cached)
    const [failed, setFailed] = useState(false)
    useEffect(() => {
      if (View || failed) return
      let active = true
      void loadView().then((component) => {
        cached = component
        if (active) setView(() => component)
      }, () => {
        failures++
        if (active) setFailed(true)
      })
      return () => { active = false }
    }, [View, failed])
    return View
      ? <View {...props} />
      : <LoadingView failed={failed} retry={() => setFailed(false)} onClose={props.onClose} />
  }
}
