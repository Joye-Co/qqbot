export class Router {
  constructor(
    ctx: unknown,
    env: Record<string, unknown>,
    deps?: {
      now?: () => number;
      binder?: (env: Record<string, unknown>, act: unknown, now: () => number) => Promise<unknown>;
      perkClaim?: (qqId: number, text: string) => Promise<{
        status?: string;
        reply?: string | null;
        matchedGroup?: number;
        groups?: number[];
      } | null>;
    },
  );
  fetch(request: Request): Promise<Response>;
  webSocketMessage(ws: unknown, message: string | ArrayBuffer | Uint8Array): Promise<void>;
  webSocketClose(ws: unknown): Promise<void>;
  webSocketError(ws: unknown): Promise<void>;
}
declare const worker: {
  fetch(request: Request, env: Record<string, unknown>): Promise<Response>;
};
export default worker;
