window.__ModuleLoader__.load({
  id: 'amadeus-desktop',
  factory(require) {
    const {createElement: h, useCallback, useEffect, useRef, useState} = require('react');
    const WORKBENCH_ID = 'amadeus';
    const startupEndpoint = '/amadeus/desktop-startup';
    const chattingEndpoint = '/amadeus/chatting-config';
    const diagnosticsEndpoint = '/amadeus/diagnostics';
    const memoryEndpoint = '/amadeus/memory';
    let openAmadeusWorkbench = null;
    const workbenchListeners = new Set();
    function setWorkbenchOpener(fn) {
      openAmadeusWorkbench = fn;
      for (const listener of workbenchListeners) listener(() => fn);
    }
    function useWorkbenchOpener() {
      const [opener, setOpener] = useState(() => openAmadeusWorkbench);
      useEffect(() => {
        setOpener(() => openAmadeusWorkbench);
        workbenchListeners.add(setOpener);
        return () => {
          workbenchListeners.delete(setOpener);
        };
      }, []);
      return opener;
    }

    const gatewayStatus = {
      idle: '等待连接',
      starting: '正在启动 SnowLuma',
      'waiting-account': '等待指定机器人登录 QQ',
      'waiting-onebot': '等待机器人 OneBot 就绪',
      verified: '机器人账号已确认，等待 WebSocket',
      configuration: '请检查机器人 QQ、SnowLuma 安装目录和地址配置',
      authentication: '请登录 SnowLuma 并保存凭据',
      'two-factor': 'SnowLuma 要求二次验证，请在控制台完成连接',
      'credential-store': '无法访问 Windows 凭据管理器',
      'wrong-account': 'OneBot 当前账号与机器人配置不一致',
      'ambiguous-account': '检测到多个匹配的机器人进程',
      timeout: '连接超时，请确认机器人已登录后重试',
      failed: 'SnowLuma 启动或连接失败',
    };
    const credentialErrors = {
      authentication: '控制台登录失败。请检查密码，或先在 SnowLuma 完成首次改密。',
      configuration: '请检查 SnowLuma 安装目录和控制台地址。',
      'two-factor': 'SnowLuma 要求二次验证，请在控制台连接机器人。',
      'credential-store': 'Windows 凭据管理器未能保存密码。',
      'legacy-cleanup': '凭据已保存，请手动移除旧配置中的 webUiPassword 字段。',
    };
    const modeLabels = {
      mentionOnly: '仅点名',
      restrained: '潜水克制',
      natural: '自然群友',
      lively: '活跃',
    };
    const outcomeLabels = {
      wake: '唤醒',
      below_threshold: '未达阈值',
      mention_only: '仅点名模式拦截',
      closure_cooldown: '收尾冷静期内',
      at_other: '@其他群友拦截',
      quote_other: '引用他人拦截',
      junk: '水贴/表情过滤',
      spam: '刷屏/指令过滤',
      quiet_hours: '静音作息拦截',
      fish_burst: '多 Bot 互刷拦截',
      owner_busy: '主人私聊优先跳过',
    };
    const driverLabels = {
      direct: '直呼',
      chorus: '接梗起哄',
      question: '提问求助',
      continuity: '连续接话',
      interest: '兴趣命中',
      proactive: '主动发起',
    };
    const tierLabels = {
      stranger: '初识',
      familiar: '脸熟',
      regular: '常客',
      close: '熟络',
    };

    const borderStyle = '1px solid color-mix(in srgb, currentColor 18%, transparent)';
    const cardStyle = {
      border: borderStyle,
      borderRadius: '8px',
      padding: '12px',
      marginTop: '10px',
    };
    const rowStyle = {
      display: 'flex',
      flexWrap: 'wrap',
      gap: '8px',
      alignItems: 'center',
      marginTop: '8px',
    };

    async function apiJson(url, body, cancellation, timeoutMs = 10_000) {
      const options = body !== undefined ? {
        method: 'POST',
        headers: {'content-type': 'application/json', 'x-amadeus-settings': '1'},
        body: JSON.stringify(body),
      } : {};
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = cancellation ? AbortSignal.any([cancellation, timeout]) : timeout;
      const response = await fetch(url, {...options, cache: 'no-store', signal});
      if (!response.ok) {
        const errBody = await response.json().catch(() => null);
        throw new Error(errBody?.error || ('请求失败 (' + response.status + ')'));
      }
      return response.json();
    }

    function requestStartup(body, cancellation) {
      return apiJson(startupEndpoint, body, cancellation, body?.snowLumaPassword ? 60_000 : 10_000);
    }

    function formatTime(ts) {
      if (!ts || !Number.isFinite(ts)) return '-';
      return new Date(ts).toLocaleString();
    }

    function maskQq(qqId) {
      const str = String(qqId || '');
      if (str.length <= 4) return str;
      return str.slice(0, 2) + '***' + str.slice(-2);
    }

    const personaExample = JSON.stringify({
      base: 'persona/amadeus.md',
      groups: {},
    }, null, 2);

    function PluginDetails() {
      const openWorkbench = useWorkbenchOpener();
      const [configFile, setConfigFile] = useState('DSH_HOME/amadeus/persona.json');
      const [generating, setGenerating] = useState(false);
      const [feedback, setFeedback] = useState(null);
      useEffect(() => {
        const controller = new AbortController();
        void requestStartup(undefined, controller.signal).then(status => {
          if (status.personaConfigFile) setConfigFile(status.personaConfigFile);
        }).catch(() => {});
        return () => controller.abort();
      }, []);

      async function generateTemplates() {
        setGenerating(true);
        setFeedback(null);
        try {
          const {created} = await requestStartup({generatePersonaTemplates: true});
          setFeedback({text: created.length ? '已补齐 ' + created.join('、') : '示例文件已齐全。'});
        } catch {
          setFeedback({error: true, text: '无法补齐示例文件，请检查配置目录后重试。'});
        } finally {
          setGenerating(false);
        }
      }

      return h('section', null,
        h('p', null, 'Amadeus 将 QQ 私聊与群聊接入 DSH。'),
        h('div', {style: rowStyle},
          h('a', {
            href: 'https://github.com/phlzy/Amadeus#readme', target: '_blank', rel: 'noopener noreferrer',
          }, '使用文档'),
          openWorkbench && h('button', {
            type: 'button',
            onClick: () => openWorkbench(),
          }, '打开 Amadeus 控制台'),
        ),
        h('p', {style: {marginTop: '10px'}}, '人格配置 ', h('code', null, configFile)),
        h('pre', null, h('code', null, personaExample)),
        h('button', {type: 'button', disabled: generating, onClick: generateTemplates},
          generating ? '正在补齐…' : '补齐示例文件'),
        feedback && h('p', {role: feedback.error ? 'alert' : 'status'}, feedback.text),
      );
    }

    function StartupSettingsSection() {
      const [status, setStatus] = useState(null);
      const [saving, setSaving] = useState(false);
      const [error, setError] = useState('');
      const [credentialError, setCredentialError] = useState('');
      const loginDialog = useRef(null);
      useEffect(() => {
        const controller = new AbortController();
        let timer;
        async function refresh() {
          try {
            setStatus(await requestStartup(undefined, controller.signal));
          } catch {
            if (!controller.signal.aborted) setStatus(null);
          } finally {
            if (!controller.signal.aborted) timer = setTimeout(refresh, 2_000);
          }
        }
        if (!saving) void refresh();
        return () => {
          controller.abort();
          clearTimeout(timer);
        };
      }, [saving]);

      async function update(body) {
        setSaving(true);
        setError('');
        try {
          const result = await requestStartup(body);
          setStatus(result);
          if (body.autoStartSnowLuma && result.credentialSaved === false) openLogin();
        } catch {
          setError('无法保存启动设置或请求重试。');
        } finally {
          setSaving(false);
        }
      }

      function openLogin() {
        setCredentialError('');
        loginDialog.current?.showModal();
      }

      async function saveLogin(event) {
        event.preventDefault();
        const form = event.currentTarget;
        const password = new FormData(form).get('password');
        form.reset();
        setCredentialError('');
        setSaving(true);
        try {
          const result = await requestStartup({snowLumaPassword: password});
          setStatus(result);
          if (result.credentialError) {
            setCredentialError(credentialErrors[result.credentialError] ?? '无法保存 SnowLuma 凭据。');
          } else {
            loginDialog.current?.close();
          }
        } catch {
          setCredentialError('无法连接 SnowLuma 控制台或保存凭据。');
        } finally {
          setSaving(false);
        }
      }

      const oneBot = status?.oneBot;
      const gateway = status?.snowStatus === 'verified' && oneBot?.state === 'connected'
        ? '机器人账号已确认' : gatewayStatus[status?.snowStatus];
      return h('div', {style: cardStyle},
        h('h3', null, 'SnowLuma 与连接状态'),
        h('label', null,
          h('input', {
            type: 'checkbox',
            checked: status?.autoStartSnowLuma ?? false,
            disabled: !status || saving,
            onChange: event => void update({autoStartSnowLuma: event.target.checked}),
          }),
          ' 随 DSH 启动 SnowLuma',
        ),
        status ? h('dl', null,
          h('dt', null, '桥接'),
          h('dd', null, status.ready ? '已就绪' : {
            running: '运行中，尚未就绪', starting: '启动中', failed: '启动失败或已退出',
          }[status.bridge]),
          h('dt', null, 'DSH'),
          h('dd', null, status.dshConnected
            ? '已连接'
            : (status.bridge === 'running' ? 'DSH 暂不可用，消息正在排队' : '等待连接')),
          ...(status.dshRecovery === 'retrying' ? [
            h('dt', null, '回合恢复'),
            h('dd', null, '等待重试主人私聊，连接后最多等待 30 秒'),
          ] : []),
          h('dt', null, 'OneBot'),
          h('dd', null, {
            connecting: '正在连接', connected: 'WebSocket 已连接', retrying: '连接中断，正在重试',
            failed: '连接循环异常退出', stopped: '已停止',
          }[oneBot?.state]),
          h('dt', null, 'SnowLuma'),
          h('dd', null, gateway),
        ) : h('p', {role: 'status'}, '等待 Amadeus 状态'),
        h('div', {style: rowStyle},
          h('button', {
            type: 'button',
            disabled: !status || saving,
            onClick: openLogin,
          }, status?.credentialSaved ? '更新 SnowLuma 凭据' : '登录并保存 SnowLuma 凭据'),
          h('button', {
            type: 'button',
            disabled: saving || !status?.autoStartSnowLuma || status.working,
            onClick: () => void update({retry: true}),
          }, '重试连接'),
        ),
        h('dialog', {
          ref: loginDialog,
          'aria-label': '登录 SnowLuma',
          onCancel: event => { if (saving) event.preventDefault(); },
          onClose: event => event.currentTarget.querySelector('form')?.reset(),
        },
        h('form', {onSubmit: saveLogin, autoComplete: 'off'},
          h('h3', null, '登录 SnowLuma'),
          h('p', null, '登录成功后，密码保存在 Windows 凭据管理器中。'),
          h('label', null,
            'SnowLuma 控制台密码 ',
            h('input', {type: 'password', name: 'password', autoFocus: true, required: true, maxLength: 256, disabled: saving}),
          ),
          credentialError && h('p', {role: 'alert'}, credentialError),
          h('div', null,
            h('button', {type: 'button', disabled: saving, onClick: () => loginDialog.current?.close()}, '取消'),
            h('button', {type: 'submit', disabled: saving}, saving ? '正在验证…' : '登录并保存'),
          ),
        )),
        error && h('p', {role: 'alert'}, error),
        status?.personaConfigError && h('p', {role: 'alert'}, '人格配置无效，请检查 persona.json 和引用的 Markdown 文件。'),
      );
    }

    function StrategySettingsSection({onAllowGroupsLoaded}) {
      const [form, setForm] = useState(null);
      const [aliasesText, setAliasesText] = useState('');
      const [prototypesText, setPrototypesText] = useState('');
      const [saving, setSaving] = useState(false);
      const [statusMsg, setStatusMsg] = useState(null);
      const [needsForceRestart, setNeedsForceRestart] = useState(false);

      const loadConfigState = useCallback(async signal => {
        try {
          const data = await apiJson(chattingEndpoint, undefined, signal);
          setForm(data);
          setAliasesText((data.chatting?.aliases || []).join(', '));
          setPrototypesText((data.chatting?.interestPrototypes || []).join('\n'));
          onAllowGroupsLoaded?.(data.allowGroups || []);
        } catch {
          if (!signal?.aborted) {
            setStatusMsg({error: true, text: '无法读取策略配置。'});
          }
        }
      }, [onAllowGroupsLoaded]);

      useEffect(() => {
        const controller = new AbortController();
        void loadConfigState(controller.signal);
        return () => controller.abort();
      }, [loadConfigState]);

      function splitList(text, byComma) {
        const sep = byComma ? /[,，\n]+/u : /\n+/u;
        return text.split(sep).map(s => s.trim()).filter(Boolean);
      }

      async function save(restartBridge, forceRestart = false) {
        if (!form) return;
        setSaving(true);
        setNeedsForceRestart(false);
        setStatusMsg(null);
        try {
          const payload = {
            settings: {
              chatting: {
                ...form.chatting,
                aliases: splitList(aliasesText, true),
                interestPrototypes: splitList(prototypesText, false),
              },
              media: form.media,
              embedding: form.embedding,
              coldPath: form.coldPath,
            },
            restartBridge,
            forceRestart,
          };
          const res = await apiJson(chattingEndpoint, payload, undefined, 20_000);
          if (res.settings) {
            setForm(res.settings);
            setAliasesText((res.settings.chatting?.aliases || []).join(', '));
            setPrototypesText((res.settings.chatting?.interestPrototypes || []).join('\n'));
          }
          if (restartBridge) {
            if (res.restarted) {
              setStatusMsg({text: '配置已保存，桥接进程已重启并应用新配置。'});
            } else if (res.ownerBusy) {
              setNeedsForceRestart(true);
              setStatusMsg({error: true, text: '配置已保存，但主人私聊正在处理中；可稍后重连或点击“强制重连”。'});
            } else {
              setStatusMsg({text: '配置已保存。'});
            }
          } else {
            setStatusMsg({text: '配置已保存，下次重启或重连桥接后生效。'});
          }
        } catch (err) {
          setStatusMsg({error: true, text: '保存失败：' + (err?.message || '请检查输入格式')});
        } finally {
          setSaving(false);
        }
      }

      async function restartNow(force = false) {
        setSaving(true);
        setNeedsForceRestart(false);
        setStatusMsg(null);
        try {
          const res = await apiJson(chattingEndpoint, {restartOnly: true, forceRestart: force}, undefined, 20_000);
          if (res.restarted) {
            setStatusMsg({text: '桥接进程已重连。'});
          } else if (res.ownerBusy) {
            setNeedsForceRestart(true);
            setStatusMsg({error: true, text: '主人私聊正在处理中，暂未中断；可稍后重试或强制重连。'});
          }
        } catch (err) {
          setStatusMsg({error: true, text: '重连失败：' + (err?.message || '请稍后重试')});
        } finally {
          setSaving(false);
        }
      }

      if (!form) {
        return h('div', {style: cardStyle}, h('p', {role: 'status'}, '正在加载群聊与模型配置…'));
      }

      const allowGroups = form.allowGroups || [];
      const setChatting = patch => setForm(prev => ({...prev, chatting: {...prev.chatting, ...patch}}));

      return h('div', null,
        h('div', {style: cardStyle},
          h('h3', null, '群聊与主动策略'),
          h('div', {style: rowStyle},
            h('label', null, '全局主动档位 ',
              h('select', {
                value: form.chatting.mode,
                disabled: saving,
                onChange: e => setChatting({mode: e.target.value}),
              }, Object.entries(modeLabels).map(([value, label]) => h('option', {key: value, value}, label))),
            ),
          ),
          h('div', {style: rowStyle},
            h('label', null,
              h('input', {
                type: 'checkbox',
                checked: form.chatting.passiveListen,
                disabled: saving,
                onChange: e => setChatting({passiveListen: e.target.checked}),
              }),
              ' 旁听群聊与冷路径记忆提炼',
            ),
          ),
          h('div', {style: rowStyle},
            h('label', null,
              h('input', {
                type: 'checkbox',
                checked: form.chatting.proactive.enabled,
                disabled: saving,
                onChange: e => setChatting({proactive: {...form.chatting.proactive, enabled: e.target.checked}}),
              }),
              ' 允许主动发起话题（Hook 驱动）',
            ),
            h('label', null,
              h('input', {
                type: 'checkbox',
                checked: form.chatting.proactive.allowMicroThought,
                disabled: saving || !form.chatting.proactive.enabled,
                onChange: e => setChatting({proactive: {...form.chatting.proactive, allowMicroThought: e.target.checked}}),
              }),
              ' 允许人设微碎片兜底',
            ),
          ),
          h('div', {style: rowStyle},
            h('label', null,
              h('input', {
                type: 'checkbox',
                checked: form.chatting.quietHours.enabled,
                disabled: saving,
                onChange: e => setChatting({quietHours: {...form.chatting.quietHours, enabled: e.target.checked}}),
              }),
              ' 静音作息时段',
            ),
            h('input', {
              type: 'text',
              value: form.chatting.quietHours.start,
              disabled: saving || !form.chatting.quietHours.enabled,
              placeholder: '23:30',
              size: 6,
              'aria-label': '静音开始时间',
              onChange: e => setChatting({quietHours: {...form.chatting.quietHours, start: e.target.value}}),
            }),
            h('span', null, '至'),
            h('input', {
              type: 'text',
              value: form.chatting.quietHours.end,
              disabled: saving || !form.chatting.quietHours.enabled,
              placeholder: '08:30',
              size: 6,
              'aria-label': '静音结束时间',
              onChange: e => setChatting({quietHours: {...form.chatting.quietHours, end: e.target.value}}),
            }),
          ),
          h('div', {style: {marginTop: '10px'}},
            h('strong', null, '按群策略覆盖'),
            allowGroups.length === 0
              ? h('p', null, '当前未在 config.json 配置 allow.groups 白名单群。')
              : allowGroups.map(gid => h('div', {key: gid, style: rowStyle},
                h('span', null, '群 ', gid),
                h('select', {
                  value: form.chatting.groupModes[gid] || '',
                  disabled: saving,
                  onChange: e => {
                    const nextModes = {...form.chatting.groupModes};
                    if (!e.target.value) delete nextModes[gid];
                    else nextModes[gid] = e.target.value;
                    setChatting({groupModes: nextModes});
                  },
                },
                h('option', {value: ''}, '跟随全局 (' + (modeLabels[form.chatting.mode] || form.chatting.mode) + ')'),
                Object.entries(modeLabels).map(([value, label]) => h('option', {key: value, value}, label))),
              )),
          ),
          h('div', {style: {marginTop: '10px'}},
            h('label', null, '群内外号/点名触发词（逗号或换行分隔）',
              h('br'),
              h('input', {
                type: 'text',
                style: {width: '100%', maxWidth: '520px', marginTop: '4px'},
                value: aliasesText,
                disabled: saving,
                placeholder: '助手, 红莉栖, 克里斯蒂娜',
                onChange: e => setAliasesText(e.target.value),
              }),
            ),
          ),
          h('div', {style: {marginTop: '10px'}},
            h('label', null, '兴趣触发示例句（每行一条）',
              h('br'),
              h('textarea', {
                rows: 4,
                style: {width: '100%', maxWidth: '520px', marginTop: '4px'},
                value: prototypesText,
                disabled: saving,
                placeholder: '大家最近在打什么游戏\n这代码报错怎么修',
                onChange: e => setPrototypesText(e.target.value),
              }),
            ),
          ),
        ),
        h('div', {style: cardStyle},
          h('h3', null, '本地模型与识图'),
          h('div', {style: rowStyle},
            h('label', null, '群聊识图模式 ',
              h('select', {
                value: form.media.imageMode,
                disabled: saving,
                onChange: e => setForm(prev => ({...prev, media: {...prev.media, imageMode: e.target.value}})),
              },
              h('option', {value: 'multimodal'}, '主模型直传图片 (multimodal)'),
              h('option', {value: 'fallback'}, '本地 VLM 回退 (fallback)'),
              h('option', {value: 'off'}, '关闭识图 (off)')),
            ),
          ),
          h('div', {style: rowStyle},
            h('label', null,
              h('input', {
                type: 'checkbox',
                checked: form.embedding.enabled,
                disabled: saving,
                onChange: e => setForm(prev => ({...prev, embedding: {...prev.embedding, enabled: e.target.checked}})),
              }),
              ' 启用热路径 Embedding',
            ),
            form.embeddingManaged && h('span', null, '（已配置自动托管拉起）'),
          ),
          h('div', {style: rowStyle},
            h('input', {
              type: 'url',
              style: {width: '280px'},
              value: form.embedding.baseUrl,
              disabled: saving || !form.embedding.enabled,
              'aria-label': 'Embedding 服务地址',
              onChange: e => setForm(prev => ({...prev, embedding: {...prev.embedding, baseUrl: e.target.value}})),
            }),
            h('input', {
              type: 'text',
              style: {width: '180px'},
              value: form.embedding.model,
              disabled: saving || !form.embedding.enabled,
              'aria-label': 'Embedding 模型名称',
              onChange: e => setForm(prev => ({...prev, embedding: {...prev.embedding, model: e.target.value}})),
            }),
          ),
          h('div', {style: rowStyle},
            h('label', null,
              h('input', {
                type: 'checkbox',
                checked: form.coldPath.enabled,
                disabled: saving,
                onChange: e => setForm(prev => ({...prev, coldPath: {...prev.coldPath, enabled: e.target.checked}})),
              }),
              ' 启用冷路径本地模型（记忆提取 / Hook）',
            ),
            form.coldPathManaged && h('span', null, '（已配置自动托管拉起）'),
          ),
          h('div', {style: rowStyle},
            h('input', {
              type: 'url',
              style: {width: '280px'},
              value: form.coldPath.baseUrl,
              disabled: saving || !form.coldPath.enabled,
              'aria-label': '冷路径服务地址',
              onChange: e => setForm(prev => ({...prev, coldPath: {...prev.coldPath, baseUrl: e.target.value}})),
            }),
            h('input', {
              type: 'text',
              style: {width: '180px'},
              value: form.coldPath.model,
              disabled: saving || !form.coldPath.enabled,
              'aria-label': '冷路径模型名称',
              onChange: e => setForm(prev => ({...prev, coldPath: {...prev.coldPath, model: e.target.value}})),
            }),
          ),
        ),
        h('div', {style: rowStyle},
          h('button', {type: 'button', disabled: saving, onClick: () => void save(true, false)},
            saving ? '正在应用…' : '保存并重连桥接'),
          h('button', {type: 'button', disabled: saving, onClick: () => void save(false, false)},
            '仅保存配置'),
          h('button', {type: 'button', disabled: saving, onClick: () => void restartNow(false)},
            '重连桥接'),
          needsForceRestart && h('button', {type: 'button', disabled: saving, onClick: () => void restartNow(true)},
            '强制重连'),
        ),
        statusMsg && h('p', {role: statusMsg.error ? 'alert' : 'status'}, statusMsg.text),
      );
    }

    function DiagnosticsTab({onGroupsDiscovered}) {
      const [snapshot, setSnapshot] = useState(null);
      const [loading, setLoading] = useState(false);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const [expandedIdx, setExpandedIdx] = useState(null);

      const loadDiagnostics = useCallback(async signal => {
        setLoading(true);
        try {
          const data = await apiJson(diagnosticsEndpoint, undefined, signal);
          setSnapshot(data);
          setError('');
          if (data.groups?.length) {
            onGroupsDiscovered?.(data.groups.map(g => g.groupId));
          }
        } catch (err) {
          if (!signal?.aborted) setError('无法读取诊断状态：' + (err?.message || '未知错误'));
        } finally {
          if (!signal?.aborted) setLoading(false);
        }
      }, [onGroupsDiscovered]);

      useEffect(() => {
        const controller = new AbortController();
        let timer;
        async function poll() {
          await loadDiagnostics(controller.signal);
          if (!controller.signal.aborted) timer = setTimeout(poll, 5_000);
        }
        void poll();
        return () => {
          controller.abort();
          clearTimeout(timer);
        };
      }, [loadDiagnostics]);

      async function runQuickAction(action, groupId) {
        setNotice('');
        try {
          await apiJson(memoryEndpoint, {action, groupId});
          setNotice(action === 'clear_proactive_backoff' ? '已解除群 ' + groupId + ' 的 48h 主动冷却。' : '已解除群 ' + groupId + ' 的收尾冷静期。');
          await loadDiagnostics();
        } catch (err) {
          setError('操作失败：' + (err?.message || '请重试'));
        }
      }

      const now = Date.now();
      return h('div', null,
        h('div', {style: rowStyle},
          h('button', {type: 'button', disabled: loading, onClick: () => void loadDiagnostics()},
            loading ? '刷新中…' : '立即刷新'),
          snapshot && h('span', null,
            snapshot.live ? '实时桥接在线' : '离线磁盘快照',
            ' · 主人私聊：', snapshot.ownerBusy ? '处理中' : '空闲',
            ' · 更新于 ', formatTime(snapshot.updatedAt),
          ),
        ),
        error && h('p', {role: 'alert'}, error),
        notice && h('p', {role: 'status'}, notice),
        snapshot && h('div', {style: cardStyle},
          h('h3', null, '模型与能力概览'),
          h('p', null,
            '识图：', snapshot.models.imageMode,
            ' · Embedding：', snapshot.models.embeddingEnabled ? snapshot.models.embeddingModel : '关闭',
            snapshot.models.embeddingManaged ? '（托管）' : '',
            ' · 冷路径：', snapshot.models.coldPathEnabled ? snapshot.models.coldPathModel : '关闭',
            snapshot.models.coldPathManaged ? '（托管）' : '',
          ),
        ),
        h('div', {style: cardStyle},
          h('h3', null, '各群唤醒水位与冷却状态'),
          (!snapshot || snapshot.groups.length === 0)
            ? h('p', null, '暂无群聊策略记录。')
            : snapshot.groups.map(group => {
              const closureActive = group.oco.closureCooldownUntil > now;
              const backoffActive = group.proactive.silenceBackoffUntil > now;
              const observing = Boolean(group.proactive.pendingOutcome && group.proactive.pendingOutcome.observeUntil > now);
              return h('div', {key: group.groupId, style: {borderTop: borderStyle, paddingTop: '8px', marginTop: '8px'}},
                h('div', {style: rowStyle},
                  h('strong', null, '群 ', group.groupId),
                  h('span', null,
                    '档位：', modeLabels[group.configuredMode] || group.configuredMode,
                    group.effectiveMode !== group.configuredMode ? '（当前大群降档为 ' + (modeLabels[group.effectiveMode] || group.effectiveMode) + '）' : '',
                  ),
                  h('span', null, ' · 近10分钟消息：', group.passiveWindowCount10m),
                ),
                h('div', {style: rowStyle},
                  h('span', null, 'OCO λ=', group.oco.lambda, ' · 偏置=', group.oco.thresholdBias),
                  closureActive && h('span', null, ' · 收尾冷静至 ', formatTime(group.oco.closureCooldownUntil)),
                  closureActive && h('button', {
                    type: 'button',
                    onClick: () => void runQuickAction('clear_closure_cooldown', group.groupId),
                  }, '解除收尾冷静'),
                ),
                h('div', {style: rowStyle},
                  h('span', null,
                    '主动话题：今日已发 ', group.proactive.dailyCount,
                    ' · 待发 Hook ', group.proactive.pendingHooksCount,
                  ),
                  observing && h('span', null, ' · 15m 回应观察中（截止 ', formatTime(group.proactive.pendingOutcome.observeUntil), '）'),
                  backoffActive && h('span', null, ' · 48h 冷却至 ', formatTime(group.proactive.silenceBackoffUntil)),
                  (backoffActive || observing) && h('button', {
                    type: 'button',
                    onClick: () => void runQuickAction('clear_proactive_backoff', group.groupId),
                  }, '解除主动冷却'),
                ),
              );
            }),
        ),
        h('div', {style: cardStyle},
          h('h3', null, '近期唤醒判别流水（脱敏元数据）'),
          (!snapshot || snapshot.recentDecisions.length === 0)
            ? h('p', null, '本次运行尚无群消息判别记录（仅内存中保留最近 30 条）。')
            : snapshot.recentDecisions.map((item, idx) => h('div', {
              key: item.timestamp + '-' + idx,
              style: {borderTop: borderStyle, paddingTop: '6px', marginTop: '6px'},
            },
            h('div', {style: rowStyle},
              h('span', null, formatTime(item.timestamp)),
              h('strong', null, '群 ', item.groupId),
              h('span', null, item.trigger === 'direct' ? '硬直呼' : '软监听'),
              h('strong', null, outcomeLabels[item.outcome] || item.outcome),
              item.score !== undefined && h('span', null, '分值 ', item.score, ' / 阈值 ', item.threshold, '（λ=', item.lambda, '）'),
              item.driver && h('span', null, '主导：', driverLabels[item.driver] || item.driver),
              item.features && h('button', {
                type: 'button',
                onClick: () => setExpandedIdx(expandedIdx === idx ? null : idx),
              }, expandedIdx === idx ? '收起 9 维特征' : '展开 9 维特征'),
            ),
            expandedIdx === idx && item.features && h('pre', {style: {marginTop: '6px', whiteSpace: 'pre-wrap'}},
              Object.entries(item.features).map(([k, v]) => k + ': ' + Number(v).toFixed(3)).join('  |  '),
            ))),
        ),
      );
    }

    function MemoryTab({knownGroups}) {
      const [selectedGroup, setSelectedGroup] = useState(knownGroups[0] || '');
      const [manualGroup, setManualGroup] = useState('');
      const [data, setData] = useState(null);
      const [loading, setLoading] = useState(false);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const [revealedQq, setRevealedQq] = useState({});
      const [editingMember, setEditingMember] = useState(null);
      const [confirmClearMem, setConfirmClearMem] = useState(false);

      useEffect(() => {
        if (!selectedGroup && knownGroups.length > 0) {
          setSelectedGroup(knownGroups[0]);
        }
      }, [knownGroups, selectedGroup]);

      const activeGroup = selectedGroup || manualGroup.trim();

      const inspect = useCallback(async (groupId, signal) => {
        if (!groupId) {
          setData(null);
          return;
        }
        setLoading(true);
        setConfirmClearMem(false);
        try {
          const res = await apiJson(memoryEndpoint, {action: 'inspect', groupId}, signal);
          setData(res);
          setError('');
        } catch (err) {
          if (!signal?.aborted) setError('无法读取群记忆：' + (err?.message || '请确认群号'));
        } finally {
          if (!signal?.aborted) setLoading(false);
        }
      }, []);

      useEffect(() => {
        const controller = new AbortController();
        if (activeGroup) void inspect(activeGroup, controller.signal);
        return () => controller.abort();
      }, [activeGroup, inspect]);

      async function mutate(payload, okText) {
        setError('');
        setNotice('');
        try {
          await apiJson(memoryEndpoint, payload);
          setNotice(okText);
          await inspect(activeGroup);
        } catch (err) {
          setError('操作失败：' + (err?.message || '请重试'));
        }
      }

      async function saveMemberEdit(event) {
        event.preventDefault();
        if (!editingMember) return;
        const traits = editingMember.traitsText
          .split(/[,，、\n]+/u)
          .map(s => s.trim())
          .filter(Boolean)
          .slice(0, 4);
        const affinityNum = Number(editingMember.affinity);
        await mutate({
          action: 'update_member',
          groupId: activeGroup,
          qqId: editingMember.qqId,
          affinity: Number.isFinite(affinityNum) ? Math.max(-1, Math.min(1, affinityNum)) : 0,
          traits,
          relationshipNote: editingMember.relationshipNote.trim(),
        }, '已更新成员印象卡。');
        setEditingMember(null);
      }

      return h('div', null,
        h('div', {style: rowStyle},
          knownGroups.length > 0 && h('label', null, '选择群聊 ',
            h('select', {
              value: selectedGroup,
              onChange: e => {
                setSelectedGroup(e.target.value);
                setEditingMember(null);
              },
            }, knownGroups.map(gid => h('option', {key: gid, value: gid}, '群 ' + gid))),
          ),
          knownGroups.length === 0 && h('label', null, '群号 ',
            h('input', {
              type: 'text',
              value: manualGroup,
              placeholder: '输入数字群号',
              onChange: e => setManualGroup(e.target.value),
            }),
          ),
          h('button', {
            type: 'button',
            disabled: !activeGroup || loading,
            onClick: () => void inspect(activeGroup),
          }, loading ? '加载中…' : '刷新数据'),
        ),
        error && h('p', {role: 'alert'}, error),
        notice && h('p', {role: 'status'}, notice),
        !activeGroup && h('p', null, '请先配置或输入目标群号。'),
        data && h('div', null,
          h('div', {style: cardStyle},
            h('h3', null, 'L3 · 群友印象卡（', data.members.length, '）'),
            data.members.length === 0
              ? h('p', null, '本群尚未沉淀群友印象卡。')
              : data.members.map(card => {
                const isEditing = editingMember?.qqId === card.qqId;
                const qqVisible = Boolean(revealedQq[card.qqId]);
                return h('div', {key: card.qqId, style: {borderTop: borderStyle, paddingTop: '8px', marginTop: '8px'}},
                  h('div', {style: rowStyle},
                    h('strong', null, card.currentName, ' ', card.memberCode),
                    h('span', null, ' · ', tierLabels[card.familiarityTier] || card.familiarityTier),
                    h('span', null, ' · 亲和度 ', card.affinity),
                    h('span', null, ' · 发言 ', card.messageCount, ' / 互动 ', card.interactionCount),
                    h('span', null, ' · QQ ', qqVisible ? card.qqId : maskQq(card.qqId)),
                    h('button', {
                      type: 'button',
                      onClick: () => setRevealedQq(prev => ({...prev, [card.qqId]: !prev[card.qqId]})),
                    }, qqVisible ? '隐藏 QQ' : '显示 QQ'),
                  ),
                  card.recentNames?.length > 0 && h('p', null, '曾用名：', card.recentNames.join('、')),
                  h('p', null,
                    '确认特征：',
                    card.confirmedProfile?.traits?.length ? card.confirmedProfile.traits.join('、') : '暂无',
                    card.confirmedProfile?.relationshipNote ? ' ｜ 互动氛围：' + card.confirmedProfile.relationshipNote : '',
                  ),
                  card.pendingObservations?.length > 0 && h('div', {style: rowStyle},
                    h('span', null, '待证实观察：'),
                    card.pendingObservations.map(obs => h('span', {key: obs.trait, style: rowStyle},
                      h('span', null, obs.trait, ' ×', obs.count),
                      h('button', {
                        type: 'button',
                        onClick: () => void mutate({
                          action: 'remove_member_pending',
                          groupId: activeGroup,
                          qqId: card.qqId,
                          trait: obs.trait,
                        }, '已移除待证实观察。'),
                      }, '移除'),
                    )),
                  ),
                  card.recentHooks?.length > 0 && h('p', null,
                    '近期线索：', card.recentHooks.map(item => item.summary).join('；'),
                  ),
                  h('div', {style: rowStyle},
                    h('button', {
                      type: 'button',
                      onClick: () => setEditingMember(isEditing ? null : {
                        qqId: card.qqId,
                        affinity: String(card.affinity),
                        traitsText: (card.confirmedProfile?.traits || []).join('、'),
                        relationshipNote: card.confirmedProfile?.relationshipNote || '',
                      }),
                    }, isEditing ? '取消编辑' : '编辑印象'),
                    h('button', {
                      type: 'button',
                      onClick: () => void mutate({action: 'reset_member', groupId: activeGroup, qqId: card.qqId}, '已重置该成员印象。'),
                    }, '重置印象'),
                    h('button', {
                      type: 'button',
                      onClick: () => void mutate({action: 'delete_member', groupId: activeGroup, qqId: card.qqId}, '已删除该成员印象卡。'),
                    }, '删除卡片'),
                  ),
                  isEditing && h('form', {onSubmit: saveMemberEdit, style: {marginTop: '8px'}},
                    h('div', {style: rowStyle},
                      h('label', null, '亲和度 (-1 ~ 1) ',
                        h('input', {
                          type: 'number',
                          step: '0.05',
                          min: '-1',
                          max: '1',
                          value: editingMember.affinity,
                          onChange: e => setEditingMember(prev => ({...prev, affinity: e.target.value})),
                        }),
                      ),
                    ),
                    h('div', {style: rowStyle},
                      h('label', null, '确认特征（最多 4 个，逗号或顿号分隔） ',
                        h('input', {
                          type: 'text',
                          style: {width: '280px'},
                          value: editingMember.traitsText,
                          onChange: e => setEditingMember(prev => ({...prev, traitsText: e.target.value})),
                        }),
                      ),
                    ),
                    h('div', {style: rowStyle},
                      h('label', null, '关系氛围备注 ',
                        h('input', {
                          type: 'text',
                          style: {width: '240px'},
                          maxLength: 40,
                          value: editingMember.relationshipNote,
                          onChange: e => setEditingMember(prev => ({...prev, relationshipNote: e.target.value})),
                        }),
                      ),
                      h('button', {type: 'submit'}, '保存印象'),
                    ),
                  ),
                );
              }),
          ),
          h('div', {style: cardStyle},
            h('div', {style: rowStyle},
              h('h3', {style: {margin: 0}}, 'L2 · 情景与群梗记忆（', data.memories.length, '）'),
              data.memories.length > 0 && (!confirmClearMem
                ? h('button', {type: 'button', onClick: () => setConfirmClearMem(true)}, '清空本群记忆')
                : h('span', {style: rowStyle},
                  h('button', {
                    type: 'button',
                    onClick: () => void mutate({action: 'clear_memories', groupId: activeGroup}, '已清空本群 L2 记忆。'),
                  }, '确认清空'),
                  h('button', {type: 'button', onClick: () => setConfirmClearMem(false)}, '取消'),
                )),
            ),
            data.memories.length === 0
              ? h('p', null, '本群暂无情景记忆。')
              : data.memories.map(mem => h('div', {key: mem.id, style: {borderTop: borderStyle, paddingTop: '6px', marginTop: '6px'}},
                h('div', {style: rowStyle},
                  h('strong', null, '[', mem.kind, ']'),
                  h('span', null, mem.summary),
                  mem.tags?.length > 0 && h('span', null, '（', mem.tags.join(', '), '）'),
                  h('span', null, ' · 显著度 ', mem.salience, ' · 命中 ', mem.hits),
                  h('button', {
                    type: 'button',
                    onClick: () => void mutate({action: 'delete_memory', groupId: activeGroup, memoryId: mem.id}, '已删除记忆条目。'),
                  }, '删除'),
                ),
              )),
          ),
          h('div', {style: cardStyle},
            h('div', {style: rowStyle},
              h('h3', {style: {margin: 0}}, 'L4 · 主动话题 Hook（', data.proactive.pendingHooks.length, '）'),
              (data.proactive.silenceBackoffUntil > Date.now() || data.proactive.pendingOutcome) && h('button', {
                type: 'button',
                onClick: () => void mutate({action: 'clear_proactive_backoff', groupId: activeGroup}, '已解除主动话题冷却。'),
              }, '解除 48h 退避冷却'),
            ),
            data.proactive.pendingHooks.length === 0
              ? h('p', null, '暂无待触发的主动话题线索。')
              : data.proactive.pendingHooks.map(hook => h('div', {key: hook.id, style: {borderTop: borderStyle, paddingTop: '6px', marginTop: '6px'}},
                h('div', {style: rowStyle},
                  h('strong', null, '[', hook.kind, ']'),
                  hook.targetName && h('span', null, '对象：', hook.targetName),
                  h('span', null, hook.summary),
                  h('span', null, '（窗口 ', formatTime(hook.notBefore), ' ~ ', formatTime(hook.expiresAt), '）'),
                  h('button', {
                    type: 'button',
                    onClick: () => void mutate({action: 'remove_hook', groupId: activeGroup, hookId: hook.id}, '已移除 Hook。'),
                  }, '删除'),
                ),
              )),
            data.proactive.recentInitiations.length > 0 && h('div', {style: {marginTop: '10px'}},
              h('strong', null, '近 7 天已发起开场白'),
              data.proactive.recentInitiations.map((item, idx) => h('p', {key: item.createdAt + '-' + idx},
                formatTime(item.createdAt), ' · ', item.text,
              )),
            ),
          ),
        ),
      );
    }

    function WorkbenchIcon({size = 20}) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.75,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        focusable: false,
      },
      h('path', {d: 'M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z'}),
      h('path', {d: 'M8 10h.01M12 10h.01M16 10h.01'}));
    }

    function AmadeusTabbedConsole({defaultTab = 'diagnostics', title = 'Amadeus 控制台', fullPage = false}) {
      const [activeTab, setActiveTab] = useState(defaultTab);
      const [knownGroups, setKnownGroups] = useState([]);

      const mergeGroups = useCallback(groups => {
        if (!Array.isArray(groups) || groups.length === 0) return;
        setKnownGroups(prev => [...new Set([...prev, ...groups])].sort());
      }, []);

      const tabs = [
        {id: 'diagnostics', label: '运行诊断'},
        {id: 'memory', label: '记忆与印象'},
        {id: 'settings', label: '连接与策略'},
      ];

      const wrapperStyle = fullPage
        ? {padding: '24px', maxWidth: '960px', width: '100%', margin: '0 auto', overflowY: 'auto', height: '100%', boxSizing: 'border-box'}
        : undefined;

      return h('section', {style: wrapperStyle},
        h('h2', null, title),
        h('nav', {role: 'tablist', 'aria-label': 'Amadeus 控制台导航', style: rowStyle},
          tabs.map(tab => h('button', {
            key: tab.id,
            type: 'button',
            role: 'tab',
            'aria-selected': activeTab === tab.id,
            style: {
              padding: '6px 12px',
              borderRadius: '6px',
              border: borderStyle,
              fontWeight: activeTab === tab.id ? '600' : '400',
              opacity: activeTab === tab.id ? 1 : 0.72,
            },
            onClick: () => setActiveTab(tab.id),
          }, tab.label)),
        ),
        activeTab === 'diagnostics' && h('div', {role: 'tabpanel'},
          h(DiagnosticsTab, {onGroupsDiscovered: mergeGroups}),
        ),
        activeTab === 'memory' && h('div', {role: 'tabpanel'},
          h(MemoryTab, {knownGroups}),
        ),
        activeTab === 'settings' && h('div', {role: 'tabpanel'},
          h(StartupSettingsSection),
          h(StrategySettingsSection, {onAllowGroupsLoaded: mergeGroups}),
        ),
      );
    }

    function WorkbenchConsole() {
      return h(AmadeusTabbedConsole, {defaultTab: 'diagnostics', title: 'Amadeus 控制台', fullPage: true});
    }

    function StartupSettings() {
      const openWorkbench = useWorkbenchOpener();
      if (!openWorkbench) {
        return h(AmadeusTabbedConsole, {defaultTab: 'settings', title: 'Amadeus', fullPage: false});
      }
      return h('section', null,
        h('div', {style: {display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px'}},
          h('h2', {style: {margin: 0}}, 'Amadeus'),
          h('button', {
            type: 'button',
            onClick: () => openWorkbench(),
          }, '打开 Amadeus 控制台（运行诊断 / 记忆管理）'),
        ),
        h(StartupSettingsSection),
        h(StrategySettingsSection),
      );
    }

    function apply(ctx) {
      ctx.inject?.(['layout'], host => {
        const layout = host.layout;
        if (typeof layout?.selectPanel !== 'function') return;
        setWorkbenchOpener(() => layout.selectPanel(WORKBENCH_ID));
        host.effect?.(() => () => {
          setWorkbenchOpener(null);
        });
      });
      ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: WORKBENCH_ID,
        inject: () => ({workbench: true}),
      }, WorkbenchConsole)));
      ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: WORKBENCH_ID,
        order: 55,
        label: () => 'Amadeus',
      }, WorkbenchIcon)));
      ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: WORKBENCH_ID,
        order: 7,
        label: () => 'Amadeus',
      }, StartupSettings)));
      ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: 'amadeus-desktop',
      }, PluginDetails)));
    }

    const exports = {apply, inject: ['slots']};
    Object.defineProperty(exports, Symbol.toStringTag, {value: 'Module'});
    return exports;
  },
});
