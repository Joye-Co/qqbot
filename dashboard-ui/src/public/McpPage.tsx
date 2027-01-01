import { Fragment } from 'react'
import { ArrowRight, BookOpen, Download, ExternalLink, Gauge, KeyRound, PlayCircle, ShieldCheck, Sparkles } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { CopyLabel } from '@/components/site/CopyLabel'
import { Mascot } from '@/components/site/Mascot'
import { useCopy } from '@/lib/use-copy'
import { MCP_CLIENTS, MCP_PAGE, MCP_PATH, SKILL_PAGE, agentSetupPrompt, fillEndpoint, mcpInstallLinks, mcpLimits, type McpClientGuide } from '../../../gateway/lib/mcp-guide.js'

// #1188: the MCP introduction. The words, the client snippets and the quota numbers come from gateway/lib/mcp-guide.js,
// the same module the Worker renders the server-side article from (gateway/lib/mcp-intro.js): change them there, not here.

const card = 'rounded-[22px] border bg-card p-6 sm:p-7'
// A one-line command wraps; a config file keeps its indentation and scrolls inside the card, never widening the page.
const code = (multiline: boolean) => `m-0 max-w-full rounded-xl bg-secondary px-4 py-3 font-mono text-[12.5px] leading-6 text-foreground sm:text-[13px] ${multiline ? 'overflow-x-auto whitespace-pre' : 'whitespace-pre-wrap [overflow-wrap:anywhere]'}`

function CopyButton({ text, idle }: { text: string; idle: string }) {
  const c = useCopy('复制受限，请手动选中复制')
  return <Button type="button" variant="outline" size="sm" className="bg-card" onClick={() => void c.copy(text)}><CopyLabel state={c.state} idle={idle} iconClassName="size-3.5" /></Button>
}

/** Tool names are in backticks in the shared words (`ask`); they show as code. */
const withCode = (text: string) => text.split(/(`[^`]+`)/).map((part, i) => i % 2 ? <code key={i} className="rounded bg-secondary px-1 font-mono text-[13px] text-foreground">{part.slice(1, -1)}</code> : part)

/** A step's text with the endpoint set as inline code. */
function Step({ text, endpoint }: { text: string; endpoint: string }) {
  const parts = text.split('{url}')
  return <p className="text-[15px] leading-7 text-muted-foreground">{parts.map((part, i) => <Fragment key={i}>{i > 0 && <code className="rounded-md bg-secondary px-1.5 py-0.5 font-mono text-[13px] text-foreground [overflow-wrap:anywhere]">{endpoint}</code>}{part}</Fragment>)}</p>
}

function ClientCard({ client, endpoint }: { client: McpClientGuide; endpoint: string }) {
  const snippet = client.code ? fillEndpoint(client.code, endpoint) : ''
  return (
    <li id={client.id} className={`flex min-w-0 scroll-mt-6 flex-col gap-3.5 ${card}`}>
      <div className="flex items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1.5">
          <h3 className="text-[20px] font-bold">{client.name}</h3>
          <span className="rounded-full bg-sky-soft px-2.5 py-0.5 text-xs font-bold text-foreground">{client.auth}</span>
        </div>
        {snippet && <CopyButton text={snippet} idle="复制" />}
      </div>
      {client.steps.map(step => <Step key={step} text={step} endpoint={endpoint} />)}
      {snippet && <pre aria-label={`${client.name} 配置`} className={code(snippet.includes('\n'))}><code>{snippet}</code></pre>}
      {client.alt && (
        <>
          <Step text={client.alt.note} endpoint={endpoint} />
          <div className="flex items-start gap-3">
            <pre aria-label={`${client.name} 配置（.mcp.json）`} className={`min-w-0 flex-1 ${code(true)}`}><code>{fillEndpoint(client.alt.code, endpoint)}</code></pre>
            <CopyButton text={fillEndpoint(client.alt.code, endpoint)} idle="复制" />
          </div>
        </>
      )}
    </li>
  )
}

function skillHref(endpoint: string, path: string) {
  return (endpoint.startsWith('http') ? endpoint.slice(0, -MCP_PATH.length) : '') + path
}

function SkillSection({ endpoint }: { endpoint: string }) {
  const links = [SKILL_PAGE.index, SKILL_PAGE.file, SKILL_PAGE.zip]
  return (
    <section id="skill" className="flex scroll-mt-6 flex-col gap-6">
      <div className="flex flex-col gap-3">
        <h2 className="font-heading text-[30px]">{SKILL_PAGE.title}</h2>
        <p className="text-base leading-loose text-muted-foreground">{SKILL_PAGE.lead}</p>
      </div>
      <ul className="flex flex-col gap-2">
        {links.map(item => (
          <li key={item.path} className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
            <a href={skillHref(endpoint, item.path)} className="font-bold text-link no-underline">{item.label}</a>
            <code className="min-w-0 font-mono text-sm text-muted-foreground [overflow-wrap:anywhere]">{item.path}</code>
          </li>
        ))}
      </ul>
      <p className="text-[15px] leading-7 text-muted-foreground">{SKILL_PAGE.zip.note}</p>
      <ul className="flex flex-col gap-4">
        {MCP_CLIENTS.map(c => (
          <li key={c.id} id={`skill-${c.id}`} className={`flex scroll-mt-6 flex-col gap-3.5 ${card}`}>
            <h3 className="text-[20px] font-bold">{c.name}</h3>
            {c.skill.steps.map(step => <p key={step} className="text-[15px] leading-7 text-muted-foreground">{step}</p>)}
          </li>
        ))}
      </ul>
    </section>
  )
}

/** The /mcp page in the site layout. `endpoint` defaults to this origin's /mcp. */
export function McpPage({ endpoint = typeof location === 'undefined' ? MCP_PATH : `${location.origin}${MCP_PATH}` }: { endpoint?: string }) {
  const { what, login, quickStart, clients, firstRun, quota, privacy, docs } = MCP_PAGE
  const limits = mcpLimits()
  const installLinks = mcpInstallLinks(endpoint)
  const setupPrompt = agentSetupPrompt(endpoint)
  return (
    <div className="flex flex-col gap-16">
      <section className="grid items-center gap-8" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(440px, 100%), 1fr))' }}>
        <div className="flex min-w-0 flex-col gap-5">
          <span className="font-mono text-sm text-muted-foreground">MCP · Streamable HTTP</span>
          <h1 className="font-heading text-4xl leading-tight sm:text-5xl">{MCP_PAGE.h1}</h1>
          <p className="text-lg leading-loose text-muted-foreground">{MCP_PAGE.lead}</p>
          <div className="flex flex-wrap gap-3">
            <a href={login.action.href} className="flex h-12 items-center gap-2 rounded-2xl bg-primary px-6 text-[15px] font-bold text-primary-foreground no-underline"><KeyRound className="size-4" />{login.action.label}</a>
            <a href="#skill" className="flex h-12 items-center gap-2 rounded-2xl border bg-card px-6 text-[15px] font-bold text-foreground no-underline"><Download className="size-4" />{SKILL_PAGE.title}</a>
            <a href={`${MCP_PATH}#${docs.id}`} className="flex h-12 items-center gap-2 rounded-2xl border bg-card px-6 text-[15px] font-bold text-foreground no-underline"><BookOpen className="size-4" />{docs.title}</a>
          </div>
        </div>
        <div className="flex min-w-0 flex-col gap-4 rounded-[28px] bg-sky-soft p-6 sm:p-8">
          <div className="flex items-center gap-3.5"><Mascot mood="happy" size={56} /><h2 className="font-heading text-2xl">{what.title}</h2></div>
          <p className="text-[15px] leading-7 text-muted-foreground">{what.text}</p>
          <div className="flex min-w-0 flex-col gap-2">
            <span className="text-sm font-bold">{what.endpoint}</span>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <code className="min-w-0 flex-[1_1_220px] rounded-xl bg-card px-3.5 py-2.5 font-mono text-[14px] [overflow-wrap:anywhere]">{endpoint}</code>
              <CopyButton text={endpoint} idle="复制地址" />
            </div>
          </div>
        </div>
      </section>

      <section id="login" className={`flex scroll-mt-6 flex-col gap-3.5 ${card}`}>
        <div className="flex items-center gap-3"><span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-coral-soft"><KeyRound className="size-5" /></span><h2 className="font-heading text-2xl">{login.title}</h2></div>
        <p className="text-base leading-loose text-muted-foreground">{login.text}</p>
        <a href={login.action.href} className="flex w-fit items-center gap-1.5 text-sm font-bold text-link no-underline">{login.action.label}<ArrowRight className="size-4" /></a>
      </section>

      <section id={quickStart.id} className="flex scroll-mt-6 flex-col gap-6">
        <div className="flex flex-col gap-3">
          <h2 className="font-heading text-[30px]">{quickStart.title}</h2>
          <p className="text-[15px] leading-7 text-muted-foreground">{quickStart.lead}</p>
        </div>
        <div className={`flex min-w-0 flex-col gap-4 ${card}`}>
          <h3 className="text-[20px] font-bold">{quickStart.installTitle}</h3>
          <ul className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(240px, 100%), 1fr))' }}>
            {installLinks.map(item => (
              <li key={item.id} className="flex min-w-0 flex-col justify-between gap-2.5 rounded-2xl bg-secondary p-4">
                <div className="flex flex-col gap-1">
                  <span className="text-sm font-bold text-foreground">{item.name}</span>
                  <p className="text-[13px] leading-6 text-muted-foreground">{item.note}</p>
                </div>
                <a href={item.href} data-testid={`mcp-install-${item.id}`} className="inline-flex w-fit items-center gap-1.5 rounded-xl bg-primary px-3.5 py-2 text-xs font-bold text-primary-foreground no-underline">
                  <ExternalLink className="size-3.5" />
                  {item.label}
                </a>
              </li>
            ))}
          </ul>
        </div>
        <div className={`flex min-w-0 flex-col gap-3.5 ${card}`}>
          <div className="flex items-start gap-3">
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <Sparkles className="size-5 shrink-0 text-primary" />
              <h3 className="text-[20px] font-bold">{quickStart.promptTitle}</h3>
            </div>
            <CopyButton text={setupPrompt} idle="复制提示词" />
          </div>
          <p className="text-[15px] leading-7 text-muted-foreground">{quickStart.promptNote}</p>
          <pre aria-label="Agent 自动配置提示词" className={code(true)}><code>{setupPrompt}</code></pre>
        </div>
      </section>

      <section id="clients" className="flex scroll-mt-6 flex-col gap-6">
        <div className="flex flex-col gap-3">
          <h2 className="font-heading text-[30px]">{clients.title}</h2>
          <p className="text-[15px] leading-7 text-muted-foreground">{clients.note}</p>
          <nav aria-label="客户端" className="flex flex-wrap gap-2">
            {MCP_CLIENTS.map(c => <a key={c.id} href={`#${c.id}`} className="rounded-full border bg-card px-3.5 py-1.5 text-sm font-bold text-foreground no-underline hover:border-primary/40">{c.name}</a>)}
          </nav>
        </div>
        <ul className="flex flex-col gap-4">
          {MCP_CLIENTS.map(c => <ClientCard key={c.id} client={c} endpoint={endpoint} />)}
        </ul>
      </section>

      <SkillSection endpoint={endpoint} />

      <section id={firstRun.id} className={`flex scroll-mt-6 flex-col gap-3.5 ${card}`}>
        <div className="flex items-start gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-sky-soft"><PlayCircle className="size-5" /></span>
            <h2 className="font-heading text-2xl">{firstRun.title}</h2>
          </div>
          <CopyButton text={firstRun.prompt} idle="复制测试句" />
        </div>
        <p className="text-[15px] leading-7 text-muted-foreground">{firstRun.lead}</p>
        <pre aria-label="首次试跑测试提问" className={code(false)}><code>{firstRun.prompt}</code></pre>
        <p className="text-[15px] leading-7 text-muted-foreground">{withCode(firstRun.expect)}</p>
      </section>

      <section id="quota" className={`flex scroll-mt-6 flex-col gap-4 ${card}`}>
        <div className="flex items-center gap-3"><span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-sky-soft"><Gauge className="size-5" /></span><h2 className="font-heading text-2xl">{quota.title}</h2></div>
        <div className="grid items-center gap-x-8 gap-y-4" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(320px, 100%), 1fr))' }}>
          <dl className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1 rounded-2xl bg-secondary px-4 py-3"><dt className="text-sm text-muted-foreground">每分钟</dt><dd className="font-heading text-3xl">{limits.perMinute}<span className="ml-1 font-sans text-base text-muted-foreground">次</span></dd></div>
            <div className="flex flex-col gap-1 rounded-2xl bg-secondary px-4 py-3"><dt className="text-sm text-muted-foreground">每天</dt><dd className="font-heading text-3xl">{limits.perDay}<span className="ml-1 font-sans text-base text-muted-foreground">次</span></dd></div>
          </dl>
          <div className="flex flex-col gap-2">
            <p data-testid="mcp-quota-rule" className="text-[15px] leading-7 text-muted-foreground">{quota.limits(limits)}；{quota.rule}</p>
            <p data-testid="mcp-quota-over" className="text-[15px] leading-7 text-muted-foreground">{quota.over}</p>
            <p className="text-sm font-bold">{quota.note}</p>
          </div>
        </div>
      </section>

      <section id="privacy" className={`flex scroll-mt-6 flex-col gap-4 ${card}`}>
        <div className="flex items-center gap-3"><span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-sky-soft"><ShieldCheck className="size-5" /></span><h2 className="font-heading text-2xl">{privacy.title}</h2></div>
        <dl className="grid gap-x-8 text-[15px] leading-7" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(340px, 100%), 1fr))' }}>
          {privacy.items.map(n => (
            <div key={n.key} className="flex flex-col gap-0.5 border-t py-3">
              <dt className="font-bold">{n.label}</dt>
              <dd className="text-muted-foreground">{withCode(n.text)}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section id={docs.id} className="flex scroll-mt-6 flex-col gap-2 rounded-[22px] border bg-card p-7">
        <h2 className="font-heading text-2xl text-foreground">{docs.title}</h2>
        <p className="text-[15px] leading-7 text-muted-foreground">{docs.text}</p>
        <p className="flex flex-wrap gap-x-4 gap-y-1 text-sm font-bold">{docs.links.map(item => <a key={item.id} href={`${MCP_PATH}#${item.id}`} className="text-link no-underline">{item.label}</a>)}</p>
      </section>
    </div>
  )
}
