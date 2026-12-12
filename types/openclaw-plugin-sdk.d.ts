/**
 * Minimal type shim for the OpenClaw plugin SDK, so this repo can typecheck in
 * CI without installing the full `openclaw` package.
 *
 * This mirrors the subset of `openclaw/plugin-sdk/plugin-entry` these plugins
 * actually use, as present in OpenClaw 2026.7.1 (the build they run against in
 * production). The import is type-only in every plugin, so at runtime OpenClaw
 * supplies the real `api` object and this file is never involved.
 */
declare module "openclaw/plugin-sdk/plugin-entry" {
  export type OpenClawToolResult = {
    content: Array<{ type: "text"; text: string }>;
  };

  export type OpenClawToolDefinition = {
    /** snake_case tool name, e.g. "thermopro_read" */
    name: string;
    /** Short human-readable label shown in tool listings */
    label?: string;
    /** Description the model sees — write it for the model, not for humans */
    description: string;
    /** JSON Schema for the tool parameters */
    parameters: Record<string, unknown>;
    /**
     * 2026.11.x: keep the tool directly visible instead of cataloguing it behind
     * Tool Search (`tool_search` / `dispatch_action`).
     */
    catalogMode?: "direct-only";
    execute(
      id: string,
      params: Record<string, unknown>,
      /** Aborted when the run is cancelled. */
      signal?: AbortSignal,
    ): Promise<OpenClawToolResult> | OpenClawToolResult;
  };

  /**
   * What a tool factory receives, per agent run. Subset of the context built by
   * resolveOpenClawPluginToolInputs (2026.12.10, dist/openclaw-plugin-tools-*.mjs):
   * `agentId` is resolved by the gateway from the run's session key
   * (`agent:<id>:…`), falling back to the default agent — never from model input.
   */
  export type OpenClawPluginToolContext = {
    agentId?: string;
    sessionKey?: string;
    sessionId?: string;
    /** Identifies one agent run (turn). */
    runId?: string;
    workspaceDir?: string;
    agentDir?: string;
    [key: string]: unknown;
  };

  export type OpenClawToolFactory = (
    ctx: OpenClawPluginToolContext,
  ) => OpenClawToolDefinition | OpenClawToolDefinition[] | null | undefined;
  export type OpenClawPluginToolFactory = OpenClawToolFactory;

  export type OpenClawPluginApi = {
    /** Value of plugins.entries.<id>.config from openclaw.json (unvalidated shape) */
    pluginConfig?: unknown;
    logger?: {
      info?: (msg: string) => void;
      warn?: (msg: string) => void;
      error?: (msg: string) => void;
    };
    /** Live gateway runtime. `config.current()` is the prepared (secret-resolved) config. */
    runtime?: {
      config?: { current?: () => unknown };
      [key: string]: unknown;
    };
    /**
     * Static tool, or a factory called per agent run. A factory must name the
     * tools it can return in `name`/`names` (each also listed in the manifest's
     * contracts.tools); returning null offers no tool to that run.
     */
    registerTool(
      tool: OpenClawToolDefinition | OpenClawToolFactory,
      opts?: { optional?: boolean; name?: string; names?: string[] },
    ): void;
    /**
     * Register a realtime voice provider (see openclaw/plugin-sdk/realtime-voice).
     * Returns false when the id is already taken. Older builds return void.
     */
    registerRealtimeVoiceProvider(provider: unknown): boolean | void;
    /** Gateway event hooks (subagent_ended, session lifecycle, …). */
    on(event: string, handler: (event: any, ctx: any) => void): void;
    /**
     * Long-lived gateway service (2026.12.10, docs/plugins/sdk-runtime/gateway-and-nodes.md).
     * With apiVersion 2 the host passes a scheduler; `everyMs` runs the next call
     * after the previous one settles, so runs never overlap.
     */
    registerService?(service: OpenClawPluginServiceV2): void;
  };

  export type PluginServiceSchedulerV1 = {
    signal: AbortSignal;
    schedule(job: {
      id: string;
      delayMs?: number;
      atMs?: number;
      everyMs?: number;
      mode?: "earliest";
      run: () => unknown | Promise<unknown>;
    }): { cancel(): void; stop(): Promise<void> };
  };

  export type OpenClawPluginServiceV2 = {
    id: string;
    apiVersion: 2;
    start(ctx: { scheduler: PluginServiceSchedulerV1 }): void | Promise<void>;
    stop?(): void | Promise<void>;
  };
}

/**
 * Secret-input runtime helpers (2026.12.10, dist/plugin-sdk/secret-input-runtime.js).
 * getPreparedPluginSecretInput returns the gateway-resolved value of a SecretRef
 * at plugins.entries.<pluginId>.config.<path>, only when called inside that
 * plugin's own invocation scope and only for paths the manifest declares under
 * configContracts.secretInputs. `revision` is the secrets snapshot revision.
 */
declare module "openclaw/plugin-sdk/secret-input-runtime" {
  export function getPreparedPluginSecretInput(
    pluginId: string,
    path: string,
  ): { value?: string; revision?: unknown };
}

/**
 * Realtime-voice SDK surface, mirrored from the 2026.7.1 build the
 * xai-realtime-voice plugin runs against in production. Loose on purpose:
 * fields not exercised by these plugins are left open.
 */
declare module "openclaw/plugin-sdk/realtime-voice" {
  export type RealtimeVoiceAudioFormat = {
    encoding: string;
    [key: string]: unknown;
  };

  export const REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ: RealtimeVoiceAudioFormat;
  export const REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ: RealtimeVoiceAudioFormat;

  export type RealtimeVoiceProviderConfig = Record<string, unknown>;
  export type RealtimeVoiceTool = Record<string, unknown>;
  export type RealtimeVoiceToolResultOptions = {
    willContinue?: boolean;
    suppressResponse?: boolean;
  };
  export type RealtimeVoiceBargeInOptions = {
    force?: boolean;
    audioPlaybackActive?: boolean;
  };
  export type RealtimeVoiceBrowserSession = Record<string, unknown>;
  export type RealtimeVoiceBrowserSessionCreateRequest = Record<string, unknown>;

  export type RealtimeVoiceBridgeCreateRequest = {
    audioFormat?: RealtimeVoiceAudioFormat;
    model?: string;
    voice?: string;
    instructions?: string;
    tools?: unknown;
    providerConfig?: unknown;
    autoRespondToAudio?: boolean;
    interruptResponseOnInputAudio?: boolean;
    onAudio: (audio: Buffer) => void;
    onClearAudio: (reason: string) => void;
    onTranscript?: (role: "user" | "assistant", text: string, final: boolean) => void;
    onToolCall?: (call: { itemId: string; callId: string; name: string; args: unknown }) => void;
    onEvent?: (event: { direction: "client" | "server"; type: string; detail?: string }) => void;
    onReady?: () => void;
    onError?: (error: Error) => void;
    onClose?: (reason: string) => void;
    [key: string]: unknown;
  };

  export interface RealtimeVoiceBridge {
    supportsToolResultContinuation?: boolean;
    connect?(): Promise<void>;
    sendAudio?(audio: Buffer): void;
    setMediaTimestamp?(ts: number): void;
    sendUserMessage?(text: string): void;
    triggerGreeting?(instructions?: string): void;
    submitToolResult?(
      callId: string,
      result: unknown,
      options?: RealtimeVoiceToolResultOptions,
    ): void;
    acknowledgeMark?(): void;
    close?(): void;
    isConnected?(): boolean;
    handleBargeIn?(options?: RealtimeVoiceBargeInOptions): void;
  }

  export type RealtimeVoiceProviderPlugin = {
    id: string;
    label?: string;
    defaultModel?: string;
    autoSelectOrder?: number;
    capabilities?: Record<string, unknown>;
    resolveConfig?: (args: { rawConfig?: RealtimeVoiceProviderConfig }) => unknown;
    isConfigured?: (args: { cfg?: unknown; providerConfig?: unknown }) => boolean;
    createBridge?: (req: RealtimeVoiceBridgeCreateRequest) => RealtimeVoiceBridge;
    createBrowserSession?: (
      req: RealtimeVoiceBrowserSessionCreateRequest,
    ) => Promise<RealtimeVoiceBrowserSession>;
  };
}
