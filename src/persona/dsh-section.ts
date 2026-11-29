import fs from 'node:fs';
import path from 'node:path';
import { QQ_PERSONA_SECTION, qqPersonaBinding, record } from './qq-session.js';
import { applyRoleInjectLimit, createPersonaPrompt, personaIdentityInputs, ROLE_INJECT_MAX_CHARS_DEFAULT } from './prompt.js';
import type { PersonaScene } from './composition.js';

type Section = {
  name: string;
  order: number;
  interpolate: boolean;
  text: (context: unknown) => string;
};

type Dependencies = {
  root: string;
  stateDir: string;
  activePersonaFile: () => string;
  readScene: (scene: PersonaScene) => string;
  getOwnerName: (config: Record<string, unknown>) => string;
  getNickname: () => string;
  log: (message: string) => void;
};

function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

export function createQqPersonaSection({
  root, stateDir, activePersonaFile, readScene, getOwnerName, getNickname, log,
}: Dependencies) {
  const configFile = path.join(root, 'config.json');
  const sessionsFile = path.join(stateDir, 'sessions.json');
  const roleStateFile = path.join(stateDir, 'current-role.json');
  let registered = false;
  let readError = '';
  let renderConfig: Record<string, unknown> = {};
  const prompt = createPersonaPrompt({
    rolesDir: path.join(root, 'roles'),
    roleStateFile,
    readRoleState() {
      const role = record(readJson(roleStateFile))?.role;
      return { role: typeof role === 'string' ? role : null };
    },
    activePersonaFile,
    readScene,
    getIdentity: () => personaIdentityInputs(getOwnerName(renderConfig), getNickname()),
    getMaxChars: () => applyRoleInjectLimit(record(renderConfig.role)?.maxInjectChars ?? ROLE_INJECT_MAX_CHARS_DEFAULT),
  });

  function resolve(sessionId: string, preset?: string) {
    try {
      const state = readJson(sessionsFile);
      const config = record(readJson(configFile));
      if (!config || !record(record(state)?.sessions) || !record(record(state)?.sessionPolicies)) {
        throw new Error('invalid JSON structure');
      }
      readError = '';
      const binding = qqPersonaBinding(state, config, sessionId, preset);
      return binding && { ...binding, config };
    } catch (error) {
      const code = record(error)?.code;
      if (code !== 'ENOENT') {
        const reason = typeof code === 'string' ? code : 'invalid config or session map';
        if (readError !== reason) log(`[persona] 无法读取 QQ 会话人格映射（${reason}）`);
        readError = reason;
      }
      return undefined;
    }
  }

  return {
    register(systemPrompt: { section: (section: Section) => () => void }) {
      if (registered) return;
      const dispose = systemPrompt.section({
        name: QQ_PERSONA_SECTION,
        order: 9500,
        interpolate: false,
        text(context) {
          const assembly = record(context);
          const agent = record(assembly?.agent ?? assembly?.scope);
          const session = record(agent?.session);
          const id = session?.id ?? agent?.id;
          const preset = record(session?.header)?.agentPreset;
          if (typeof id !== 'string') return '';
          const binding = resolve(id, typeof preset === 'string' ? preset : '');
          if (!binding) return '';
          renderConfig = binding.config;
          return prompt.renderForConversation(binding.key);
        },
      });
      registered = true;
      return () => {
        registered = false;
        dispose();
      };
    },
    health(sessionId: string, key: string) {
      if (!registered || !sessionId) return {};
      const binding = resolve(sessionId);
      return {
        personaSection: QQ_PERSONA_SECTION,
        personaReady: binding?.key === key,
      };
    },
  };
}
