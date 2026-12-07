import { useEffect, useId, useState, type FormEvent } from 'react'
import { useModalDialog } from '../../hooks/useModalDialog'
import { Button } from './Button'

export type ConfirmDialogProps = {
  open: boolean
  title: string
  body: string
  confirmLabel?: string
  cancelLabel?: string
  tone?: 'primary' | 'danger'
  busy?: boolean
  onConfirm: () => void
  onCancel: () => void
}

export function ConfirmDialog({
  open,
  title,
  body,
  confirmLabel = '确认',
  cancelLabel = '取消',
  tone = 'primary',
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const titleId = useId()
  const bodyId = useId()
  const dialogRef = useModalDialog<HTMLElement>({
    open,
    onClose: onCancel,
    canClose: !busy,
  })

  if (!open) return null

  return (
    <div
      className="workspace-modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onCancel()
      }}
    >
      <section
        ref={dialogRef}
        className="action-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        tabIndex={-1}
      >
        <h2 id={titleId}>{title}</h2>
        <p id={bodyId}>{body}</p>
        <div className="action-dialog-actions">
          <Button variant="secondary" disabled={busy} data-modal-autofocus="" onClick={onCancel}>
            {cancelLabel}
          </Button>
          <Button
            variant={tone === 'danger' ? 'danger' : 'primary'}
            disabled={busy}
            onClick={onConfirm}
          >
            {busy ? '处理中…' : confirmLabel}
          </Button>
        </div>
      </section>
    </div>
  )
}

export type PromptDialogProps = {
  open: boolean
  title: string
  body?: string
  label: string
  placeholder?: string
  initialValue?: string
  readOnly?: boolean
  confirmLabel?: string
  cancelLabel?: string
  busy?: boolean
  onSubmit: (value: string) => void
  onCancel: () => void
}

export function PromptDialog({
  open,
  title,
  body,
  label,
  placeholder,
  initialValue = '',
  readOnly = false,
  confirmLabel = '确认',
  cancelLabel = '取消',
  busy = false,
  onSubmit,
  onCancel,
}: PromptDialogProps) {
  const titleId = useId()
  const inputId = useId()
  const [value, setValue] = useState(initialValue)
  const dialogRef = useModalDialog<HTMLElement>({
    open,
    onClose: onCancel,
    canClose: !busy,
  })

  useEffect(() => {
    if (open) setValue(initialValue)
  }, [initialValue, open])

  if (!open) return null

  function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    onSubmit(value.trim())
  }

  return (
    <div
      className="workspace-modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onCancel()
      }}
    >
      <section
        ref={dialogRef}
        className="action-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <h2 id={titleId}>{title}</h2>
        {body && <p>{body}</p>}
        <form onSubmit={handleSubmit}>
          <label htmlFor={inputId} className="sr-only">{label}</label>
          <input
            id={inputId}
            value={value}
            readOnly={readOnly}
            placeholder={placeholder}
            data-modal-autofocus=""
            onFocus={(event) => { if (readOnly) event.currentTarget.select() }}
            onChange={(event) => setValue(event.target.value)}
          />
          <div className="action-dialog-actions">
            <Button variant="secondary" disabled={busy} onClick={onCancel}>
              {cancelLabel}
            </Button>
            {!readOnly && (
              <Button type="submit" disabled={busy || !value.trim()}>
                {busy ? '处理中…' : confirmLabel}
              </Button>
            )}
          </div>
        </form>
      </section>
    </div>
  )
}
