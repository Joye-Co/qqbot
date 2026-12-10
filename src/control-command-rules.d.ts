export type ControlCommand = "stop" | "reset_context" | "exit_document" | "refusal" | "reply_blocklist" | "joye";
export function controlCommand(message: unknown, selfId: number): ControlCommand | undefined;
export const STOP_ACK: string;
export const STOP_NONE: string;
export const RESET_ACK: string;
export const COMPACT_ACK: string;
export const COMPACT_NO_SUMMARY: string;
export const COMPACT_EMPTY: string;
export const COMPACT_FAILED: string;
