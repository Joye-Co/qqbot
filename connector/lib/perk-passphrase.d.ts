export declare const PERK_KV_NAMESPACE: "perk_passphrase";
export declare const PERK_KV_KEY: "active";
export declare const PERK_REPLY_HEAD: string;
export declare const PERK_REPLY_TTL_MS: number;

export interface PerkPassphraseConfig {
  enabled: true;
  passphrase: string;
  baseUrl: string;
  apiKey: string;
  note?: string;
  groups: number[];
  expiresAt?: string;
}

export declare function plainPrivateText(event: unknown): string | null;
export declare function parseGroupList(raw: unknown): number[];
export declare function exactPassphraseMatch(input: string, expected: string): boolean;
export declare function parsePerkConfig(raw: unknown, nowMs?: number): PerkPassphraseConfig | null;
export declare function formatPerkReply(config: Pick<PerkPassphraseConfig, "baseUrl" | "apiKey" | "note">): string;
export declare function isPerkReply(text: unknown): boolean;
export declare function perkReplyParams(
  event: unknown,
  text: string,
  allowedGroups: readonly number[],
  matchedGroup?: number,
  mode?: string,
): { user_id: number; group_id?: number; message: Array<{ type: "text"; data: { text: string } }> };
export declare function perkReplyAllowed(
  action: string,
  params: Record<string, unknown> | undefined,
  recent: { recent(userId: number, now?: number): boolean } | undefined,
  botGroups: readonly number[] | undefined,
  now?: number,
): boolean;

export declare class PerkReplies {
  constructor(now?: () => number);
  allow(userId: number | string, groupId: number | string | undefined, text: string): boolean;
  take(action: string, params: Record<string, unknown> | undefined): boolean;
}
