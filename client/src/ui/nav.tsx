import { useSyncExternalStore, type AnchorHTMLAttributes } from 'react'

/** Client-side navigation, so the shared camera and hands-free cursor survive moving between screens. */
export function navigate(path: string) {
  if (path === location.pathname) return
  history.pushState(null, '', path)
  dispatchEvent(new PopStateEvent('popstate'))
}

const subscribe = (f: () => void) => {
  addEventListener('popstate', f)
  return () => removeEventListener('popstate', f)
}

export function usePath(): string {
  return useSyncExternalStore(subscribe, () => location.pathname.replace(/\/+$/, '') || '/')
}

/** An <a> that navigates in-app on a plain click and behaves normally otherwise (new tab, copy link). */
export function Link({ href, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  return (
    <a
      href={href}
      onClick={(e) => {
        onClick?.(e)
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
        e.preventDefault()
        navigate(href)
      }}
      {...rest}
    />
  )
}
