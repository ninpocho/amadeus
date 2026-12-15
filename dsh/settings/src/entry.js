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
