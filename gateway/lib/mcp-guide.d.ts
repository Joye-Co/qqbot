export const MCP_PATH: string;
export const MCP_KEY_PLACEHOLDER: string;
export type McpClientGuide = {
  id: string; name: string; auth: string; steps: string[]; code?: string;
  alt?: { note: string; code: string };
  skill: { paths: string[]; steps: string[] };
};
export const MCP_CLIENTS: McpClientGuide[];
export const SKILL_PAGE: {
  title: string;
  lead: string;
  index: { label: string; path: string };
  file: { label: string; path: string };
  zip: { label: string; path: string; note: string };
};
export function fillEndpoint(s: string, endpoint: string): string;
export type McpInstallLink = {
  id: string;
  name: string;
  label: string;
  href: string;
  note: string;
};
export function mcpInstallLinks(endpoint: string): McpInstallLink[];
export function agentSetupPrompt(endpoint: string): string;
export type McpLimits = { perMinute: number; perDay: number };
export function mcpLimits(): McpLimits;
export const MCP_PAGE: {
  title: string;
  description: string;
  h1: string;
  lead: string;
  what: { title: string; text: string; endpoint: string };
  login: { title: string; text: string; action: { href: string; label: string } };
  clients: { title: string; note: string };
  quickStart: { id: string; title: string; lead: string; installTitle: string; promptTitle: string; promptNote: string };
  firstRun: { id: string; title: string; lead: string; prompt: string; expect: string };
  quota: { title: string; limits: (limits: McpLimits) => string; rule: string; over: string; note: string };
  privacy: { title: string; items: readonly { key: string; label: string; text: string }[] };
  docs: { title: string; id: string; text: string; links: readonly { id: string; label: string }[] };
};
