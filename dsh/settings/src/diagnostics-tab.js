function decisionRowKey(item) {
  return [
    item.timestamp,
    item.groupId,
    item.trigger,
    item.outcome,
    item.score ?? '',
    item.driver ?? '',
  ].join('|');
}

function DiagnosticsTab({onGroupsDiscovered}) {
  const [snapshot, setSnapshot] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [expandedKey, setExpandedKey] = useState(null);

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
        : snapshot.recentDecisions.map(item => {
          const rowKey = decisionRowKey(item);
          const isExpanded = expandedKey === rowKey;
          return h('div', {
            key: rowKey,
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
              onClick: () => setExpandedKey(isExpanded ? null : rowKey),
            }, isExpanded ? '收起 9 维特征' : '展开 9 维特征'),
          ),
          isExpanded && item.features && h('pre', {style: {marginTop: '6px', whiteSpace: 'pre-wrap'}},
            Object.entries(item.features).map(([k, v]) => k + ': ' + Number(v).toFixed(3)).join('  |  '),
          ));
        }),
    ),
  );
}
