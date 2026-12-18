import type { IncomingMessage, ServerResponse } from 'node:http';

export interface DshSession {
  id?: string;
  header?: {agentPreset?: string};
}

export interface DshRoute {
  kind: 'exact';
  path: string;
  handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>;
}

export interface DshConnectionFetchRoute {
  path: string;
  methods: string[];
  requestBody?: 'buffered' | 'stream';
  fetch: (request: Request) => Promise<Response>;
}

export interface DshWebEntryUrl {
  label?: string;
  url: string;
  open?: boolean;
}

export interface DshHost {
  webServer: {
    getOrigin(): string;
    register(route: DshRoute): () => void;
  };
  connection: {
    admit(request: IncomingMessage): {peer: {principal: {kind: string}}} | {rejection: number};
    requestRejection?(request: IncomingMessage): unknown;
    authenticatedUrl?(origin: string): string;
    fetch?: {
      register?(route: DshConnectionFetchRoute): (() => void) | void;
    };
  };
  emit?(event: 'webserver/entry-url', baseUrl: string, entries: DshWebEntryUrl[]): void;
  sessions: {
    get(id: string): DshSession | undefined;
  };
  sessionController: {
    resolveAgent(id: string): Promise<{agent: {session: DshSession}} | {error: {code: string}}>;
  };
  permissionPresets: {
    set(session: DshSession, sandbox: string): unknown;
  };
  systemPrompt: {
    section(section: {
      name: string;
      order: number;
      interpolate: boolean;
      text: (context: {scope?: {session?: DshSession}}) => string;
    }): () => void;
  };
  get(name: 'loader'): {await(): Promise<unknown>} | undefined;
  effect(register: () => () => void | Promise<void>): void;
}
