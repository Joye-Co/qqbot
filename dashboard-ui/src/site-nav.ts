// Navigation of the workspace shell: three main destinations in the sidebar, everything else as secondary links.
// Every content URL keeps working; leaving the main nav only means it is reached from the knowledge base or these links.
export type NavLink = { label: string; href: string }

const WORKSPACE: NavLink = { label: '工作台', href: '/' }
const EXPLORE: NavLink = { label: '知识库', href: '/entries' }
const MCP: NavLink = { label: '接入 MCP', href: '/mcp' }
const ABOUT: NavLink = { label: '关于', href: '/about' }

/** The sidebar's main nav. 接入 MCP only where /mcp is on (`mcpEnabled` of /api/public/meta), otherwise 关于 takes its place. */
export function navFor(mcp = false): NavLink[] {
  return [WORKSPACE, EXPLORE, mcp ? MCP : ABOUT]
}

const SECONDARY: NavLink[] = [
  { label: '点子墙', href: '/ideas' },
  { label: '讨论趋势', href: '/trends' },
  { label: '更新公告', href: '/updates' },
]

/** Top-level secondary links (sidebar foot and narrow-screen page footer).
 * Keeps only standalone top-level destinations not already reachable from main nav or knowledge-base tabs.
 * When /mcp is off, 关于 already occupies the 3rd main nav slot so it is not duplicated here. */
export function footerLinks(isAdmin: boolean, mcp = false): NavLink[] {
  const links = mcp ? [...SECONDARY, ABOUT] : SECONDARY
  return isAdmin ? [...links, { label: '管理', href: '/admin' }] : links
}
