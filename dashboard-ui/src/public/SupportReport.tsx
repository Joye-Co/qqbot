import { useEffect, useRef, useState } from 'react'
import { report, supportReportEvent } from './analytics'
import { FILE_ACCEPT, attachmentPayload, inspectAttachment, inspectDescription, postSupportReport, supportFailureResult } from './support-report'

/** A reader files one report from inside 问夹夹 (#537). Logged-out readers see the form and cannot send it. */
export function SupportReport({ signedIn, loginHref, isAdmin, initialDescription = '', triggerLabel = '遇到问题？报告给夹夹' }: { signedIn: boolean; loginHref: string; isAdmin: boolean; initialDescription?: string; triggerLabel?: string }) {
  const [open, setOpen] = useState(false)
  const [description, setDescription] = useState(initialDescription)
  const [file, setFile] = useState<File | null>(null)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState(false)
  const [retry, setRetry] = useState(false)
  const alertRef = useRef<HTMLParagraphElement>(null)
  // The notice sits above 发送 (#709); on a short screen the composer can still cover it, so bring it into view.
  useEffect(() => { if (note) alertRef.current?.scrollIntoView?.({ block: 'center' }) }, [note])

  if (!open) {
    return <button type="button" onClick={() => setOpen(true)} className="mt-8 self-start text-sm font-bold text-link">{triggerLabel}</button>
  }
  if (sent) return <p className="mt-8 rounded-2xl border bg-card px-4 py-3 text-sm">已收到，夹夹会看。</p>

  const send = async () => {
    if (!signedIn || busy) return
    const text = inspectDescription(description)
    if (!text) { setNote('写一下遇到了什么'); setRetry(false); return }
    const checked = inspectAttachment(file)
    if ('error' in checked) {
      report(supportReportEvent(checked.error, undefined, isAdmin))
      setNote(checked.error === 'too_large' ? '文件太大' : '只接受图片或 PDF')
      setRetry(false)
      return
    }
    setBusy(true)
    setNote('')
    setRetry(false)
    const body = checked.kind === 'none' ? { description: text } : { description: text, attachment: await attachmentPayload(file!) }
    const result = await postSupportReport(body)
    setBusy(false)
    if (result.ok) {
      report(supportReportEvent('submitted', checked.kind, isAdmin))
      setSent(true)
      return
    }
    if (result.network) {
      report(supportReportEvent('unavailable', undefined, isAdmin))
      setRetry(true)
      setNote('没有发出去')
      return
    }
    const failure = supportFailureResult(result.status, result.code)
    if (failure) report(supportReportEvent(failure, undefined, isAdmin))
    setNote(result.error ?? '没有发出去')
  }

  return (
    <form className="mt-8 flex flex-col gap-2.5 rounded-2xl border bg-card p-4" onSubmit={e => { e.preventDefault(); void send() }}>
      <span className="text-[15px] font-bold">报告给夹夹</span>
      <label className="flex flex-col gap-1.5 text-sm">
        发生了什么
        <textarea value={description} maxLength={2000} onChange={e => setDescription(e.target.value)} rows={3} className="resize-none rounded-xl border bg-background px-3 py-2 text-[15px] leading-6 outline-none pointer-coarse:text-base" />
      </label>
      <label className="flex flex-col gap-1.5 text-sm">
        附图，图片或 PDF，可以不附
        <input type="file" accept={FILE_ACCEPT} disabled={!signedIn} onChange={e => setFile(e.target.files?.[0] ?? null)} className="text-sm file:mr-3 file:rounded-lg file:border file:bg-background file:px-2 file:py-1 disabled:opacity-50" />
      </label>
      {note && <p ref={alertRef} role="alert" className="text-sm">{note}</p>}
      {signedIn ? (
        <button type="submit" disabled={busy} className="flex h-10 items-center justify-center rounded-xl bg-primary text-sm font-bold text-primary-foreground disabled:opacity-50">{busy ? '发送中' : '发送'}</button>
      ) : (
        <p className="text-sm text-muted-foreground">登录后才能发送。<a href={loginHref} className="font-bold text-link">去登录</a></p>
      )}
      {retry && <button type="button" onClick={() => void send()} className="self-start text-sm font-bold text-link">再试一次</button>}
    </form>
  )
}
