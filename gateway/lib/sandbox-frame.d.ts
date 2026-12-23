export declare const SANDBOX_FRAME_PATH: string;
export declare const SANDBOX_CONTENT_CSP: string;
export declare const SANDBOX_FRAME_CSP: string;
export declare const SANDBOX_FRAME_HEADERS: [string, string][];
export declare const SANDBOX_FRAME_HTML: string;
export declare function serveSandboxFrame(request: Request): Response;
