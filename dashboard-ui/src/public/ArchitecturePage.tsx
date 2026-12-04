import { Fragment, type ReactNode } from 'react'
import { Check } from 'lucide-react'
import { Mascot } from '@/components/site/Mascot'
import {
  AI_BOT_COUNT, BOT_ROLES, CORE_IDEAS, ENTRY_CARDS, FLYWHEEL_LOOP, FLYWHEEL_STEPS, IDENTITY_END, IDENTITY_FLOW, LAYERS,
  MESSAGE_FLOW_NOTE, MESSAGE_FLOW_STEPS, NODE_PROCESS_NAMES, PIPELINE_STEPS, RELEASE_ENVS, SECTIONS, TAKEAWAYS,
  SERVICE_CARDS, heroStats,
} from './architecture-data.ts'
import './architecture-page.css'

const STATS = heroStats({ nodeProcessCount: NODE_PROCESS_NAMES.length, entryCount: ENTRY_CARDS.length, aiBotCount: AI_BOT_COUNT })

function Section({ id, children }: { id: (typeof SECTIONS)[number]['id']; children: ReactNode }) {
  const s = SECTIONS.find(x => x.id === id)!
  return (
    <section id={id} className="arch-section">
      <header className="arch-head">
        <h2><span className="arch-no">{s.no}</span>{s.title}</h2>
        <p>{s.note}</p>
      </header>
      {children}
    </section>
  )
}

function Arrow({ glyph = '→' }: { glyph?: string }) {
  return <span className="arch-arrow" aria-hidden>{glyph}</span>
}

import { SITE_BRAND } from '../brand/site-brand.ts'

/** Public system architecture (#1062). Section order and copy follow the owner's reference. */
export function ArchitecturePage() {
  return (
    <div className="arch-page">
      <section className="arch-hero">
        <div className="arch-hero-text">
          <div className="arch-kicker">{SITE_BRAND.botName} · 实现拆解 · 做 BOT 参考用</div>
          <h1>一个 QQ 群 agent，<br />是怎么搭起来的。</h1>
          <p>QQ 群机器人 + 网站 {SITE_BRAND.siteDomain} + 一组服务端组件。把群里真实讨论变成能搜、能回溯的答案。</p>
        </div>
        <div className="arch-hero-art"><Mascot mood="happy" size={190} label={SITE_BRAND.botName} /></div>
        <div className="arch-stats">
          {STATS.map(s => (
            <div key={s.value} className="arch-stat"><strong>{s.value}</strong><p>{s.detail}</p></div>
          ))}
        </div>
      </section>

      <Section id="ideas">
        <div className="arch-grid-3">
          {CORE_IDEAS.map(i => (
            <article key={i.title} className="arch-card arch-idea">
              <span className="arch-pill" data-tone={i.tone}><i />{i.tag}</span>
              <h3>{i.title}</h3>
              <p>{i.body}</p>
            </article>
          ))}
        </div>
      </Section>

      <Section id="overview">
        <div className="arch-diagram">
          {LAYERS.map(layer => (
            <Fragment key={layer.id}>
              <div className="arch-layer">
                <div className="arch-layer-label" data-tone={layer.tone}><b>{layer.label}</b>{layer.sub && <span>{layer.sub}</span>}</div>
                <div className="arch-layer-boxes">
                  {layer.boxes.map((b, i) => (
                    <Fragment key={b.title}>
                      {i > 0 && layer.link && <Arrow glyph={layer.link === '⇄' ? (i === 1 ? '⇄' : '←') : layer.link} />}
                      <div className="arch-box" data-local={b.local} data-hot={b.hot}><b>{b.title}</b><span>{b.sub}</span></div>
                    </Fragment>
                  ))}
                </div>
              </div>
              {layer.below && <div className="arch-below">▼ {layer.below}</div>}
            </Fragment>
          ))}
        </div>
      </Section>

      <Section id="message">
        <ol className="arch-steps">
          {MESSAGE_FLOW_STEPS.map((s, i) => (
            <li key={s.title}><span className="arch-step-no">{i + 1}</span><b>{s.title}</b><span>{s.hint}</span></li>
          ))}
        </ol>
        <p className="arch-note"><strong>{MESSAGE_FLOW_NOTE.lead}</strong>{MESSAGE_FLOW_NOTE.rest}<strong>{MESSAGE_FLOW_NOTE.strong}</strong>{MESSAGE_FLOW_NOTE.tail}</p>
      </Section>

      <Section id="workers">
        <div className="arch-grid-2">
          {SERVICE_CARDS.map(w => (
            <article key={w.names[0]} className="arch-card arch-worker">
              <span className="arch-glyph" data-tone={w.tone}>{w.glyph}</span>
              <div>
                <code>{w.names.join(' · ')}</code>
                <p>{w.line}</p>
                <small>{w.meta}</small>
              </div>
            </article>
          ))}
        </div>
      </Section>

      <Section id="flywheel">
        <ol className="arch-grid-4 arch-wheel">
          {FLYWHEEL_STEPS.map((s, i) => (
            <li key={s.title} className="arch-card"><span className="arch-wheel-no">{i + 1}</span><h3>{s.title}</h3><p>{s.body}</p></li>
          ))}
        </ol>
        <p className="arch-loop">{FLYWHEEL_LOOP.before}<strong>{FLYWHEEL_LOOP.strong1}</strong>{FLYWHEEL_LOOP.mid}<strong>{FLYWHEEL_LOOP.strong2}</strong></p>
      </Section>

      <Section id="entry">
        <div className="arch-grid-2">
          {ENTRY_CARDS.map(e => (
            <article key={e.title} className="arch-card arch-entry">
              <span className="arch-pill" data-tone={e.tone}>{e.tag}</span>
              <h3>{e.title}</h3>
              <p>{e.body}</p>
            </article>
          ))}
        </div>
        <div className="arch-identity">
          {IDENTITY_FLOW.map(s => (
            <Fragment key={s.title}>
              <span className="arch-chip"><b>{s.title}</b>{s.note && <small>{s.note}</small>}</span>
              <Arrow />
            </Fragment>
          ))}
          <i aria-hidden>·</i>
          <span className="arch-chip" data-dashed><b>{IDENTITY_END}</b></span>
        </div>
      </Section>

      <Section id="pipeline">
        <div className="arch-pipe">
          {PIPELINE_STEPS.map((s, i) => (
            <Fragment key={s.title}>
              {i > 0 && <Arrow />}
              <div className="arch-pipe-step" data-end={'end' in s}><b>{s.title}</b><span>{s.note}</span></div>
            </Fragment>
          ))}
        </div>
        <div className="arch-pipe arch-envs">
          {RELEASE_ENVS.map((s, i) => (
            <Fragment key={s.title}>
              {i > 0 && <Arrow />}
              <div className="arch-env" data-tone={s.tone}><b>{s.title}</b><span>{s.note}</span></div>
            </Fragment>
          ))}
        </div>
        <ul className="arch-bots">
          {BOT_ROLES.map(b => (
            <li key={b.name} className="arch-card">
              <span className="arch-glyph" data-tone={b.tone}>{b.glyph}</span>
              <b>{b.name}</b><span>{b.role}</span><small>{b.does}</small>
            </li>
          ))}
        </ul>
      </Section>

      <Section id="takeaways">
        <ul className="arch-grid-2 arch-takeaways">
          {TAKEAWAYS.map(t => (
            <li key={t.title} className="arch-card">
              <span className="arch-check"><Check className="size-4" aria-hidden /></span>
              <div><b>{t.title}</b><p>{t.body}</p></div>
            </li>
          ))}
        </ul>
      </Section>

      <footer className="arch-foot"><span>自托管 VPS · Node 24 · SQLite WAL · gVisor</span><span>夹夹 · Agent 工程踩坑问答</span></footer>
    </div>
  )
}
