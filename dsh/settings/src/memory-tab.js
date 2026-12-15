function MemoryTab({knownGroups}) {
  const [selectedGroup, setSelectedGroup] = useState(knownGroups[0] || '');
  const [manualGroup, setManualGroup] = useState('');
  const [debouncedManualGroup, setDebouncedManualGroup] = useState('');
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

  useEffect(() => {
    const trimmed = manualGroup.trim();
    const timer = setTimeout(() => {
      setDebouncedManualGroup(/^\d{5,}$/u.test(trimmed) ? trimmed : '');
    }, 400);
    return () => clearTimeout(timer);
  }, [manualGroup]);

  const activeGroup = selectedGroup || debouncedManualGroup;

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
    else setData(null);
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
