/**
 * Vendored official side-conversation surface for DSH 0.2.1.
 *
 * The published @deepseek-ai/dsh-client-ui-sidechat 0.2.3 client is not
 * compatible with this Host. This is the same slot/resource registration,
 * reduced to the part needed by the knowledge repository: a sidechat resource,
 * a right-Sidebar tab, and the official `conversation.content` factory.
 *
 * It deliberately has no `/side` command and no toast: the knowledge pane
 * opens the tab itself after a fork.
 */
import type { Context } from '@deepseek-ai/cordis'

export const OFFICIAL_SIDECHAT_PREFIX = 'dsh-resource://sidechat/session/'

export function sidechatAddress(id: string): string {
  return `${OFFICIAL_SIDECHAT_PREFIX}${encodeURIComponent(id)}`
}

function parseSidechatAddress(address: string): string | undefined {
  if (!address.startsWith(OFFICIAL_SIDECHAT_PREFIX)) return undefined
  const encoded = address.slice(OFFICIAL_SIDECHAT_PREFIX.length)
  if (encoded.length === 0 || /[/?#]/u.test(encoded)) return undefined
  try { return decodeURIComponent(encoded) } catch { return undefined }
}

function SidechatTab(props: any): any {
  const { tab } = props.useTabInfo()
  const resource = props.useResource(tab.contentId)
  if (resource.value === undefined) {
    return <p className="dsh-knowledge-sidechat-notice" role={resource.status === 'failed' ? 'alert' : 'status'}>
      {resource.status === 'failed' ? '无法打开会话' : '正在打开会话…'}
    </p>
  }
  return <div className="dsh-knowledge-sidechat-root" data-sidechat="" data-sidebar-chat="">
    <props.SessionProvider session={resource.value}>{props.renderSlot('sidechat.conversation', {})}</props.SessionProvider>
  </div>
}

function SidechatChatView({ renderSlot }: any): any {
  return renderSlot('conversation.session', { view: 'chat' })
}

function SidechatConversation({ useSession, renderFactorySlot }: any): any {
  const phase = useSession((session: { openState?: string }) => session.openState === 'loading' ? 'settling' : 'active')
  return renderFactorySlot('conversation.content', {
    variant: 'embedded',
    phase,
    hero: false,
    onWorkspaceSelected: () => Promise.resolve(),
  }, { slots: { views: SidechatChatView } })
}

function SidechatTitle(props: any): any {
  const { tab } = props.useTabInfo()
  const id = parseSidechatAddress(tab.contentId)
  const title = props.useSessions((value: any) => id === undefined ? undefined : value.byId[id]?.displayTitle)
  return <>{title ?? '侧栏会话'}</>
}

/** Register the vendored official sidechat surface; harmless when a service is absent. */
export function applyOfficialSidechat(ctx: Context): void {
  const sections = ctx as any
  const resources = sections.get?.('resources')
  const tabs = sections.get?.('sidebarRightTabs')
  const sidebarRight = sections.get?.('sidebarRight')
  if (resources === undefined || tabs === undefined || sidebarRight === undefined) return
  const id = '@sibetlyf/dsh-knowledge/sidechat'
  ctx.effect(() => resources.register({
    protocol: 'sidechat',
    async* open(address: string, options: { signal: AbortSignal }) {
      const childId = parseSidechatAddress(address)
      if (childId === undefined) {
        yield { ok: false, error: new Error(`sidechat: invalid resource address "${address}"`) }
        return
      }
      if (options.signal.aborted) return
      let reference: any
      try {
        reference = sections.sessions.retain(childId, { source: 'sidechat' })
      } catch (error) {
        yield { ok: false, error: error instanceof Error ? error : new Error(String(error)) }
        return
      }
      try {
        yield { ok: true, value: reference }
        await new Promise<void>(resolve => {
          if (options.signal.aborted) resolve()
          else options.signal.addEventListener('abort', () => resolve(), { once: true })
        })
      } finally {
        reference.release?.()
      }
    },
  }), 'knowledge: sidechat resource')
  ctx.effect(() => tabs.register({
    id,
    kind: 'sidechat',
    patterns: [`${OFFICIAL_SIDECHAT_PREFIX}**`],
    canOpen: (address: string) => parseSidechatAddress(address) !== undefined,
    title: () => '侧栏会话',
  }), 'knowledge: sidechat tab type')
  ctx.effect(() => sections.slots.inject('sidebar.right.pane.tab', () => sections.slots.register({
    name: 'sidebar.right.pane.tab',
    key: id,
    children: { 'sidechat.conversation': { kind: 'single', scope: 'session' } },
  }, SidechatTab)), 'knowledge: sidechat tab body')
  ctx.effect(() => sections.slots.inject('sidechat.conversation', () => sections.slots.register({
    name: 'sidechat.conversation',
  }, SidechatConversation)), 'knowledge: sidechat conversation')
  ctx.effect(() => sections.slots.inject('sidebar.right.pane.tab.title', () => sections.slots.register({
    name: 'sidebar.right.pane.tab.title', key: id,
  }, SidechatTitle)), 'knowledge: sidechat title')
}

/** Open a fresh child session in the official right-Sidebar sidechat tab. */
export async function openOfficialSidechat(ctx: any, sourceSessionId: string): Promise<string> {
  const sessions = ctx.get?.('sessions')
  const sidebarRight = ctx.get?.('sidebarRight')
  if (sessions?.fork === undefined || sidebarRight?.openResourceIn === undefined) {
    throw new Error('当前 DSH 没有官方侧栏会话 API')
  }
  let childId: string | undefined
  try {
    childId = await sessions.fork({ sessionId: sourceSessionId, increaseTitle: true, onCreated: (value: string) => { childId = value } })
  } catch (error) {
    if (childId === undefined) throw error
  }
  const id = childId ?? ''
  if (id === '') throw new Error('未能创建侧栏会话')
  const mounted = sidebarRight.mounted?.getSnapshot?.()
  sidebarRight.openResourceIn(mounted !== undefined && mounted !== '' ? mounted : sourceSessionId, sidechatAddress(id))
  return id
}
