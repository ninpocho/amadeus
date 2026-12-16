function StrategySettingsSection({onAllowGroupsLoaded}) {
  const [form, setForm] = useState(null);
  const [aliasesText, setAliasesText] = useState('');
  const [prototypesText, setPrototypesText] = useState('');
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [statusMsg, setStatusMsg] = useState(null);
  const [needsForceRestart, setNeedsForceRestart] = useState(false);

  const loadConfigState = useCallback(async signal => {
    setLoading(true);
    setLoadError('');
    try {
      const data = await apiJson(chattingEndpoint, undefined, signal);
      setForm(data);
      setAliasesText((data.chatting?.aliases || []).join(', '));
      setPrototypesText((data.chatting?.interestPrototypes || []).join('\n'));
      onAllowGroupsLoaded?.(data.allowGroups || []);
    } catch (err) {
      if (!signal?.aborted) {
        const msg = err?.message || '无法读取策略配置。';
        setLoadError(msg);
        setStatusMsg({error: true, text: '无法读取策略配置：' + msg});
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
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
    if (!form || form.configExists === false) return;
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
    if (loadError) {
      return h('div', {style: cardStyle},
        h('p', {role: 'alert', style: {margin: 0}}, '无法读取群聊与模型配置：', loadError, '（若刚安装或更新插件，请先重启 DSH Desktop）'),
        h('div', {style: rowStyle},
          h('button', {type: 'button', disabled: loading, onClick: () => void loadConfigState()}, loading ? '重试中…' : '重试加载'),
        ),
      );
    }
    return h('div', {style: cardStyle}, h('p', {role: 'status'}, '正在加载群聊与模型配置…'));
  }

  const allowGroups = form.allowGroups || [];
  const configMissing = form.configExists === false;
  const setChatting = patch => setForm(prev => ({...prev, chatting: {...prev.chatting, ...patch}}));

  return h('div', null,
    configMissing && h('div', {style: cardStyle, role: 'alert'},
      h('p', {style: {margin: 0}}, '尚未检测到 config.json，请先创建并填写基础配置后再在此保存策略。'),
    ),
    h('div', {style: cardStyle},
      h('h3', null, '群聊与主动策略'),
      h('div', {style: rowStyle},
        h('label', null, '全局主动档位 ',
          h('select', {
            value: form.chatting.mode,
            disabled: saving || configMissing,
            onChange: e => setChatting({mode: e.target.value}),
          }, Object.entries(modeLabels).map(([value, label]) => h('option', {key: value, value}, label))),
        ),
      ),
      h('div', {style: rowStyle},
        h('label', null,
          h('input', {
            type: 'checkbox',
            checked: form.chatting.passiveListen,
            disabled: saving || configMissing,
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
            disabled: saving || configMissing,
            onChange: e => setChatting({proactive: {...form.chatting.proactive, enabled: e.target.checked}}),
          }),
          ' 允许主动发起话题（Hook 驱动）',
        ),
        h('label', null,
          h('input', {
            type: 'checkbox',
            checked: form.chatting.proactive.allowMicroThought,
            disabled: saving || configMissing || !form.chatting.proactive.enabled,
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
            disabled: saving || configMissing,
            onChange: e => setChatting({quietHours: {...form.chatting.quietHours, enabled: e.target.checked}}),
          }),
          ' 静音作息时段',
        ),
        h('input', {
          type: 'text',
          value: form.chatting.quietHours.start,
          disabled: saving || configMissing || !form.chatting.quietHours.enabled,
          placeholder: '23:30',
          size: 6,
          'aria-label': '静音开始时间',
          onChange: e => setChatting({quietHours: {...form.chatting.quietHours, start: e.target.value}}),
        }),
        h('span', null, '至'),
        h('input', {
          type: 'text',
          value: form.chatting.quietHours.end,
          disabled: saving || configMissing || !form.chatting.quietHours.enabled,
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
              disabled: saving || configMissing,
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
            disabled: saving || configMissing,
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
            disabled: saving || configMissing,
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
            disabled: saving || configMissing,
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
            disabled: saving || configMissing,
            onChange: e => setForm(prev => ({...prev, embedding: {...prev.embedding, enabled: e.target.checked}})),
          }),
          ' 启用热路径 Embedding',
        ),
        form.embeddingManaged && h('span', null, '（已配置自动托管拉起，地址由托管端口决定）'),
      ),
      h('div', {style: rowStyle},
        h('input', {
          type: 'url',
          style: {width: '280px'},
          value: form.embedding.baseUrl,
          disabled: saving || configMissing || !form.embedding.enabled || Boolean(form.embeddingManaged),
          'aria-label': 'Embedding 服务地址',
          onChange: e => setForm(prev => ({...prev, embedding: {...prev.embedding, baseUrl: e.target.value}})),
        }),
        h('input', {
          type: 'text',
          style: {width: '180px'},
          value: form.embedding.model,
          disabled: saving || configMissing || !form.embedding.enabled,
          'aria-label': 'Embedding 模型名称',
          onChange: e => setForm(prev => ({...prev, embedding: {...prev.embedding, model: e.target.value}})),
        }),
      ),
      h('div', {style: rowStyle},
        h('label', null,
          h('input', {
            type: 'checkbox',
            checked: form.coldPath.enabled,
            disabled: saving || configMissing,
            onChange: e => setForm(prev => ({...prev, coldPath: {...prev.coldPath, enabled: e.target.checked}})),
          }),
          ' 启用冷路径本地模型（记忆提取 / Hook）',
        ),
        form.coldPathManaged && h('span', null, '（已配置自动托管拉起，地址由托管端口决定）'),
      ),
      h('div', {style: rowStyle},
        h('input', {
          type: 'url',
          style: {width: '280px'},
          value: form.coldPath.baseUrl,
          disabled: saving || configMissing || !form.coldPath.enabled || Boolean(form.coldPathManaged),
          'aria-label': '冷路径服务地址',
          onChange: e => setForm(prev => ({...prev, coldPath: {...prev.coldPath, baseUrl: e.target.value}})),
        }),
        h('input', {
          type: 'text',
          style: {width: '180px'},
          value: form.coldPath.model,
          disabled: saving || configMissing || !form.coldPath.enabled,
          'aria-label': '冷路径模型名称',
          onChange: e => setForm(prev => ({...prev, coldPath: {...prev.coldPath, model: e.target.value}})),
        }),
      ),
    ),
    h('div', {style: rowStyle},
      h('button', {type: 'button', disabled: saving || configMissing, onClick: () => void save(true, false)},
        saving ? '正在应用…' : '保存并重连桥接'),
      h('button', {type: 'button', disabled: saving || configMissing, onClick: () => void save(false, false)},
        '仅保存配置'),
      h('button', {type: 'button', disabled: saving, onClick: () => void restartNow(false)},
        '重连桥接'),
      needsForceRestart && h('button', {type: 'button', disabled: saving, onClick: () => void restartNow(true)},
        '强制重连'),
    ),
    statusMsg && h('p', {role: statusMsg.error ? 'alert' : 'status'}, statusMsg.text),
  );
}
