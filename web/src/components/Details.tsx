import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { useEscape } from '../lib/escape'

export function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex justify-between gap-4 py-1 text-sm">
      <span className="shrink-0 text-ink-4">{label}</span>
      <span className="min-w-0 break-all text-right text-ink-2">{children}</span>
    </div>
  )
}

export function SectionTitle({ children }: { children: ReactNode }) {
  return (
    <h4 className="mt-4 mb-1 text-xs font-semibold uppercase tracking-wider text-ink-5">
      {children}
    </h4>
  )
}

export function Drawer({
  title,
  id,
  onClose,
  children,
}: {
  title: string
  id: string
  onClose: () => void
  children: ReactNode
}) {
  useEscape(true, onClose)
  const close = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    const trigger = document.activeElement
    close.current?.focus({ preventScroll: true })
    return () => {
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true })
    }
  }, [])
  return (
    <aside role="dialog" aria-label={`${title} ${id}`} className="fixed inset-y-0 right-0 z-30 w-full max-w-[26rem] overflow-y-auto border-l border-ink-7 bg-surface-1 p-5 shadow-lg xl:top-14 xl:z-10">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="font-serif text-lg text-ink-1">{title}</h3>
          <div className="font-mono text-xs break-all text-ink-4">{id}</div>
        </div>
        <button
          ref={close}
          onClick={onClose}
          className="cursor-pointer rounded-md px-2 py-1 text-ink-4 hover:bg-surface-2 hover:text-ink-1"
          aria-label="Close"
        >
          ✕
        </button>
      </div>
      {children}
    </aside>
  )
}
