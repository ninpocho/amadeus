window.__ModuleLoader__.load({
  id: 'amadeus-desktop',
  factory(require) {
    const {createElement: h, useEffect, useState} = require('react');
    const endpoint = '/amadeus/desktop-startup';
    const gatewayStatus = {
      idle: '等待连接',
      starting: '正在启动 SnowLuma',
      'waiting-account': '等待指定机器人登录 QQ',
      'waiting-onebot': '等待机器人 OneBot 就绪',
      verified: '机器人账号已确认，等待 WebSocket',
      configuration: '请检查机器人 QQ、SnowLuma 安装目录和地址配置',
      authentication: '请检查 SnowLuma 控制台密码及登录设置',
      'wrong-account': 'OneBot 当前账号与机器人配置不一致',
      'ambiguous-account': '检测到多个匹配的机器人进程',
      timeout: '连接超时，请确认机器人已登录后重试',
      failed: 'SnowLuma 启动或连接失败',
    };

    async function request(body, cancellation) {
      const options = body ? {
        method: 'POST',
        headers: {'content-type': 'application/json', 'x-amadeus-settings': '1'},
        body: JSON.stringify(body),
      } : {};
      const timeout = AbortSignal.timeout(10_000);
      const signal = cancellation ? AbortSignal.any([cancellation, timeout]) : timeout;
      const response = await fetch(endpoint, {...options, cache: 'no-store', signal});
      if (!response.ok) throw new Error('启动设置请求失败');
      return response.json();
    }

    function StartupSettings() {
      const [status, setStatus] = useState(null);
      const [saving, setSaving] = useState(false);
      const [error, setError] = useState('');
      useEffect(() => {
        const controller = new AbortController();
        let timer;
        async function refresh() {
          try {
            setStatus(await request(undefined, controller.signal));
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
          setStatus(await request(body));
        } catch {
          setError('无法保存启动设置或请求重试。');
        } finally {
          setSaving(false);
        }
      }

      const gateway = status && status.oneBotConnected && status.snowStatus === 'verified'
        ? 'OneBot 已就绪，机器人账号已确认'
        : status?.oneBotConnected && status.snowStatus === 'idle'
          ? 'WebSocket 已连接'
          : gatewayStatus[status?.snowStatus];
      return h('section', null,
        h('h2', null, 'Amadeus'),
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
          h('dd', null, {running: '运行中', starting: '启动中', failed: '启动失败或已退出'}[status.bridge]),
          h('dt', null, 'DSH'),
          h('dd', null, status.dshConnected ? '可接收新回合' : '等待连接或会话恢复'),
          h('dt', null, 'SnowLuma'),
          h('dd', null, gateway),
        ) : h('p', {role: 'status'}, '等待 Amadeus 状态'),
        h('button', {
          type: 'button',
          disabled: saving || !status?.autoStartSnowLuma || status.working,
          onClick: () => void update({retry: true}),
        }, '重试连接'),
        error && h('p', {role: 'alert'}, error),
      );
    }

    function apply(ctx) {
      ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'amadeus',
        order: 7,
        label: () => 'Amadeus',
      }, StartupSettings)));
    }

    const exports = {apply, inject: ['slots']};
    Object.defineProperty(exports, Symbol.toStringTag, {value: 'Module'});
    return exports;
  },
});
