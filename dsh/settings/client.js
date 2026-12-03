window.__ModuleLoader__.load({
  id: 'amadeus-desktop',
  factory(require) {
    const {createElement: h, useEffect, useRef, useState} = require('react');
    const endpoint = '/amadeus/desktop-startup';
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

    async function request(body, cancellation) {
      const options = body ? {
        method: 'POST',
        headers: {'content-type': 'application/json', 'x-amadeus-settings': '1'},
        body: JSON.stringify(body),
      } : {};
      const timeout = AbortSignal.timeout(body?.snowLumaPassword ? 60_000 : 10_000);
      const signal = cancellation ? AbortSignal.any([cancellation, timeout]) : timeout;
      const response = await fetch(endpoint, {...options, cache: 'no-store', signal});
      if (!response.ok) throw new Error('启动设置请求失败');
      return response.json();
    }

    async function personaRequest(body, signal) {
      const response = await fetch('/amadeus/persona', {
        method: body ? 'POST' : 'GET',
        headers: body ? {'content-type': 'application/json', 'x-amadeus-settings': '1'} : undefined,
        body: body ? JSON.stringify(body) : undefined,
        cache: 'no-store',
        signal: signal ?? AbortSignal.timeout(10_000),
      });
      if (response.status === 409) throw new Error('设置已在另一页面更新。请重新打开此页后再编辑。');
      if (response.status === 400) throw new Error('请检查群号、重复的群配置及 mask 内容。');
      if (!response.ok) throw new Error('无法读取或保存人格设置。');
      return response.json();
    }

    function PersonaSettings() {
      const [settings, setSettings] = useState(null);
      const [saving, setSaving] = useState(false);
      const [feedback, setFeedback] = useState('');
      const [error, setError] = useState('');
      useEffect(() => {
        const controller = new AbortController();
        void personaRequest(undefined, AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]))
          .then(setSettings).catch(() => {
            if (!controller.signal.aborted) setError('无法加载人格设置。');
          });
        return () => controller.abort();
      }, []);

      async function save(event) {
        event.preventDefault();
        setSaving(true);
        setFeedback('');
        setError('');
        try {
          setSettings(await personaRequest(settings));
          setFeedback('已保存。受影响的 QQ 会话将在下次来信时切换，旧记录可以在 DSH 查看。');
        } catch (failure) {
          setError(failure.message);
        } finally {
          setSaving(false);
        }
      }

      const profile = settings?.profile;
      const patch = change => {
        setSettings(current => ({...current, profile: {...current.profile, ...change}}));
        setFeedback('');
        setError('');
      };
      function editMask(id, change) {
        patch({masks: profile.masks.map(mask => mask.id === id ? {...mask, ...change} : mask)});
      }
      function removeMask(id) {
        patch({
          masks: profile.masks.filter(mask => mask.id !== id),
          ownerMask: profile.ownerMask === id ? null : profile.ownerMask,
          groups: profile.groups.filter(group => group.maskId !== id),
        });
      }
      function editGroup(index, change) {
        patch({groups: profile.groups.map((group, position) => position === index ? {...group, ...change} : group)});
      }
      function selectMask(value, onChange, placeholder, required = false) {
        return h('select', {value, required, onChange: event => onChange(event.target.value)},
          h('option', {value: ''}, placeholder),
          ...profile.masks.map(mask => h('option', {key: mask.id, value: mask.id}, mask.name || '未命名 mask')),
        );
      }

      return h('details', null,
        h('summary', null, 'QQ 人格与场景'),
        error && h('p', {role: 'alert'}, error),
        feedback && h('p', {role: 'status'}, feedback),
        profile && h('form', {onSubmit: save},
          h('fieldset', {disabled: saving},
            h('legend', null, '角色底座'),
            h('textarea', {'aria-label': '角色底座', rows: 6, maxLength: 6000, value: profile.base,
              placeholder: '写下角色的身份、性格和通用语气。所有 QQ 会话共用。',
              style: {width: '100%'}, onChange: event => patch({base: event.target.value})}),
          ),
          h('fieldset', {disabled: saving},
            h('legend', null, '可复用的场景 mask'),
            ...profile.masks.map(mask => h('fieldset', {key: mask.id},
              h('legend', null, mask.name || '新 mask'),
              h('label', null, '名称 ', h('input', {required: true, maxLength: 48, value: mask.name,
                onChange: event => editMask(mask.id, {name: event.target.value})})),
              h('textarea', {'aria-label': '场景提示词', required: true, rows: 3, maxLength: 600, value: mask.text,
                style: {width: '100%'}, onChange: event => editMask(mask.id, {text: event.target.value})}),
              h('button', {type: 'button', onClick: () => removeMask(mask.id)}, '移除 mask 及引用'),
            )),
            h('button', {type: 'button', disabled: profile.masks.length >= 32,
              onClick: () => patch({masks: [...profile.masks, {id: crypto.randomUUID(), name: '', text: ''}]})}, '新增 mask'),
          ),
          h('fieldset', {disabled: saving},
            h('legend', null, '场景分配'),
            h('label', null, '主人私聊 ', selectMask(profile.ownerMask ?? '', id => patch({ownerMask: id || null}), '仅使用角色底座')),
            h('p', null, '未指定 mask 的群使用默认公开场合提示。'),
            ...profile.groups.map((group, index) => h('div', {key: index},
              h('label', null, 'QQ群号 ', h('input', {required: true, inputMode: 'numeric', pattern: '[1-9][0-9]*',
                maxLength: 16, value: group.groupId, onChange: event => editGroup(index, {groupId: event.target.value})})),
              h('label', null, ' 场景 ', selectMask(group.maskId, id => editGroup(index, {maskId: id}), '选择 mask', true)),
              h('button', {type: 'button', onClick: () => patch({groups: profile.groups.filter((_, position) => position !== index)})}, '移除分配'),
            )),
            h('button', {type: 'button', disabled: !profile.masks.length || profile.groups.length >= 256,
              onClick: () => patch({groups: [...profile.groups, {groupId: '', maskId: ''}]})}, '为群选择 mask'),
          ),
          h('button', {type: 'submit', disabled: saving}, saving ? '正在保存…' : '保存人格设置'),
        ),
      );
    }

    function StartupSettings() {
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
          const result = await request(body);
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
          const result = await request({snowLumaPassword: password});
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
          h('dd', null, status.ready ? '已就绪' : {
            running: '运行中，尚未就绪', starting: '启动中', failed: '启动失败或已退出',
          }[status.bridge]),
          h('dt', null, 'DSH'),
          h('dd', null, status.dshConnected
            ? (status.dshTransport === 'polling' ? '已连接，使用 HTTP 轮询' : '已连接')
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
        h('button', {
          type: 'button',
          disabled: !status || saving,
          onClick: openLogin,
        }, status?.credentialSaved ? '更新 SnowLuma 凭据' : '登录并保存 SnowLuma 凭据'),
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
        h('button', {
          type: 'button',
          disabled: saving || !status?.autoStartSnowLuma || status.working,
          onClick: () => void update({retry: true}),
        }, '重试连接'),
        error && h('p', {role: 'alert'}, error),
        h(PersonaSettings),
      );
    }

    function apply(ctx) {
      ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'amadeus',
        order: 7,
        label: () => 'Amadeus',
      }, StartupSettings)));
      ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: 'amadeus-desktop',
      }, StartupSettings)));
    }

    const exports = {apply, inject: ['slots']};
    Object.defineProperty(exports, Symbol.toStringTag, {value: 'Module'});
    return exports;
  },
});
