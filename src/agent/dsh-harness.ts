import type { AppPaths, Config } from '../config.js';
import type { AgentHarness } from '../core/contracts.js';
import { OperationError } from '../failure.js';
import type { OwnerInteractions } from '../input/owner-interactions.js';
import type { PersonaProfile } from '../persona/profile.js';
import { createActiveTurnStore } from './active-turn.js';
import { DshClient } from './client.js';
import { discoverDshBaseUrl, isLoopbackBaseUrl, probeDshBaseUrl } from './discovery.js';
import { DshAgent } from './dsh-agent.js';
import { DshEventStream } from './event-stream.js';
import { DshRpcClient } from './rpc-client.js';
import { SessionBinding } from './session-binding.js';
import { createSessionRegistry } from './session-registry.js';

export interface ResolvedDshConnection {
  address: string;
  token: string;
}

export interface ResolveDshConnectionOptions {
  launchUrl?: string;
  dshAddress?: string;
  dshToken?: string;
  config: Pick<Config, 'dsh'>;
  requireConnection: boolean;
}

export async function resolveDshConnection(options: ResolveDshConnectionOptions): Promise<ResolvedDshConnection> {
  const {launchUrl, dshAddress, dshToken, config, requireConnection} = options;
  const explicitAddress = launchUrl ?? dshAddress ?? process.env.DSH_WEB_URL;
  let address = explicitAddress || config.dsh.baseUrl;
  const addressToken = address ? URL.parse(address)?.searchParams.get('token') : undefined;
  const token = launchUrl === undefined
    ? dshToken ?? (process.env.DSH_LAUNCH_TOKEN || addressToken || config.dsh.authToken)
    : addressToken;

  if (requireConnection) {
    if (!explicitAddress && (!address || (isLoopbackBaseUrl(address) && !await probeDshBaseUrl(new URL(address).origin)))) {
      address = await discoverDshBaseUrl() || address;
    }
    if (!isLoopbackBaseUrl(address)) throw new OperationError('configure_dsh_address', 'invalid_config');
    if (!token) throw new OperationError('read_dsh_launch_token', 'not_found');
  }

  return {address: address ?? '', token: token ?? ''};
}

export interface CreateDshHarnessContext {
  config: Config;
  paths: AppPaths;
  controls: OwnerInteractions;
  readPersona: () => Promise<PersonaProfile>;
  secrets: readonly string[];
  sensitivePaths: readonly string[];
  address: string;
  token: string;
  now?: () => number;
}

export async function createDshHarness(context: CreateDshHarnessContext): Promise<AgentHarness> {
  const origin = new URL(context.address).origin;
  const rpc = new DshRpcClient(origin, context.token);
  const client = new DshClient(rpc);
  const events = new DshEventStream(origin, rpc);
  const sessions = await createSessionRegistry(context.config, context.paths.stateDir);
  const binding = new SessionBinding(
    client,
    events,
    context.config,
    sessions,
    context.secrets,
    context.readPersona,
    context.paths.stateDir,
    context.sensitivePaths,
    context.now,
  );
  return new DshAgent(client, events, binding, context.controls, createActiveTurnStore(context.paths.stateDir));
}
