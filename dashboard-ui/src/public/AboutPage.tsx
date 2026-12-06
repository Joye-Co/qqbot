import { useEffect } from 'react'
import { Mascot } from '@/components/site/Mascot'
import type { Meta } from '@/types'

const STEPS = [
  ['01', '群友提问', '在群里 @夹夹 提问，或者群友之间直接讨论。'],
  ['02', '夹夹回答', '夹夹查资料、读链接，给出回答；群友会补充和纠正。'],
  ['03', '审核后公开', '模型先审一遍，管理员可以随时撤回；涉及隐私的内容直接不公开。'],
  ['04', '归纳成精华', '夹夹把讨论归纳成摘要，每一条都能回到原来的消息。'],
] as const

/** About this group: where the content comes from, how to join and how privacy is handled. The join
 * section shows only once the maintainer has written it (`dashboard.join`, #223). */
export function AboutPage({ meta }: { meta?: Meta }) {
  // A fresh load of /about#join: the section only exists once meta has arrived.
  const joinable = !!meta?.join
  useEffect(() => { if (joinable && location.hash === '#join') document.getElementById('join')?.scrollIntoView() }, [joinable])
  return (
    <div className="flex flex-col gap-18">
      <section className="grid items-center gap-10" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(460px, 100%), 1fr))' }}>
        <div className="flex flex-col gap-4.5">
          <h1 className="font-heading text-5xl leading-tight">关于夹夹</h1>
          <p className="text-lg leading-loose text-muted-foreground">做 agent 卡住的时候，先来看有没有人问过。做 agent 的工程师在群里真实讨论，夹夹整理成能搜的答案，每条都能回到原话。</p>
          <p className="text-base leading-loose text-muted-foreground">内容来自 Joye 的一个 QQ 粉丝群：群友在群里提问、争论、分享面经，夹夹负责回答，再把值得留下的讨论整理到这里。这里不是 QQ 官方产品，也不是完整的聊天记录。</p>
        </div>
        <div className="flex items-center justify-center rounded-[28px] bg-sky-soft p-8"><Mascot mood="happy" size={220} label="夹夹" /></div>
      </section>

      <section className="flex flex-col gap-6">
        <h2 className="font-heading text-[30px]">这里的内容是怎么来的</h2>
        <ol className="grid gap-4" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(240px, 100%), 1fr))' }}>
          {STEPS.map(([no, title, text]) => <li key={no} className="flex flex-col gap-2.5 rounded-[20px] border bg-card p-6"><span className="font-mono text-sm text-muted-foreground">{no}</span><span className="text-[19px] font-bold">{title}</span><span className="text-[15px] leading-7 text-muted-foreground">{text}</span></li>)}
        </ol>
      </section>

      {meta?.join && (
        <section id="join" className="flex scroll-mt-6 flex-wrap items-center gap-x-8 gap-y-5 rounded-[24px] bg-sky-soft px-8 py-7">
          <Mascot mood="celebrate" size={88} />
          <div className="flex flex-[1_1_420px] flex-col gap-2">
            <h2 className="font-heading text-[28px]">如何加入</h2>
            <p className="text-base leading-loose whitespace-pre-line text-muted-foreground">{meta.join.text}</p>
          </div>
          {meta.join.url && <a href={meta.join.url} target="_blank" rel="noopener noreferrer nofollow" className="flex h-12 items-center rounded-2xl bg-primary px-6 text-[15px] font-bold text-primary-foreground no-underline">{meta.join.label ?? '去加入'}</a>}
        </section>
      )}

      <section className="grid gap-6" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(420px, 100%), 1fr))' }}>
        <div className="flex flex-col gap-3.5 rounded-[22px] border bg-card p-7">
          <div className="flex items-center gap-3.5"><Mascot mood="calm" size={64} /><h2 className="font-heading text-2xl">夹夹是谁</h2></div>
          <p className="text-base leading-loose text-muted-foreground">夹夹在群里叫「副校长」，在群里 @ 它就能提问。它顶上那只文件夹耳朵不是装饰，它真的喜欢把东西归档。</p>
          <p className="text-sm text-muted-foreground">夹夹的形象来自 Jojo &amp; Friends 角色家族。</p>
        </div>
        <div id="privacy" className="flex scroll-mt-6 flex-col gap-3.5 rounded-[22px] border bg-card p-7">
          <h2 className="font-heading text-2xl">隐私说明</h2>
          <ul className="flex list-disc flex-col gap-2 pl-5 text-[15px] leading-7 text-muted-foreground">
            <li>只公开审核通过的群聊文字；图片、语音、私聊和开发管理记录都不公开。</li>
            <li>发言人以稳定的化名出现，不显示 QQ 号。</li>
            <li>包含联系方式、密钥，或写明“请勿公开”的消息不会出现在这里。</li>
            <li>撤回一条来源消息，引用它的精华和报告也会一起下线。</li>
            <li>{meta?.deletionNotice || '如需反馈或删除内容，请在原 QQ 群联系群管理员，并提供消息时间或标题。'}</li>
          </ul>
          <p className="text-[15px] leading-7 text-muted-foreground">为了改进夹夹，我们会记录你在网站上的使用情况，包括浏览了哪些页面、搜索和提问的内容，登录后还会关联你的账号。这些数据只保存在我们自己的服务器上，只用来改进产品，不会公开，也不会提供给任何第三方。</p>
        </div>
      </section>
    </div>
  )
}
