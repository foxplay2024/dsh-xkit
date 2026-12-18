// dsh-xkit 设置页栏目：注册进 settings.section（设置页左侧导航）。
// 数据走 Host 路由 /plugins/dsh-xkit/api/*；代理密码永不回显，
// 输入框只显示脱敏串，未改动时保存发 __unchanged__ 哨兵。
window.__ModuleLoader__.load({
  id: 'dsh-xkit',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const API = '/plugins/dsh-xkit/api/';
    const CSRF_HEADER = 'x-dsh-xkit-csrf';

    async function api(path, init) {
      const method = (init && init.method) || 'GET';
      const headers = Object.assign({}, (init && init.headers) || {});
      if (method !== 'GET') headers[CSRF_HEADER] = '1';
      if (init && init.body) headers['content-type'] = 'application/json';
      const res = await fetch(API + path, { method, headers, credentials: 'same-origin', body: init && init.body });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      return data;
    }
    const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body || {}) });

    const S = {
      root: { display: 'flex', flexDirection: 'column', gap: 14, padding: '4px 2px 20px', fontSize: 13, lineHeight: 1.55, color: 'var(--dsw-alias-label-primary, inherit)' },
      chips: { display: 'flex', flexWrap: 'wrap', gap: 6 },
      chip: { padding: '3px 10px', borderRadius: 999, border: '1px solid var(--dsw-alias-border-l1, #ddd)', fontSize: 12, color: 'var(--dsw-alias-label-secondary, #666)' },
      card: { border: '1px solid var(--dsw-alias-border-l1, #e5e5e5)', borderRadius: 12, padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 10, background: 'var(--dsw-alias-bg-layer-1, transparent)' },
      title: { fontWeight: 600, fontSize: 13 },
      hint: { fontSize: 12, color: 'var(--dsw-alias-label-secondary, #888)' },
      row: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      input: { flex: '1 1 220px', height: 30, padding: '0 9px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l1, #ddd)', background: 'var(--dsw-alias-bg-base, transparent)', color: 'inherit', fontSize: 13 },
      num: { width: 90, flex: 'none', height: 30, padding: '0 9px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l1, #ddd)', background: 'var(--dsw-alias-bg-base, transparent)', color: 'inherit', fontSize: 13 },
      btn: { height: 30, padding: '0 12px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l1, #ddd)', background: 'var(--dsw-alias-bg-layer-1, transparent)', color: 'inherit', cursor: 'pointer', fontSize: 13 },
      btnPrimary: { height: 30, padding: '0 14px', borderRadius: 8, border: '1px solid var(--dsw-alias-label-primary, #111)', background: 'var(--dsw-alias-label-primary, #111)', color: 'var(--dsw-alias-bg-base, #fff)', cursor: 'pointer', fontSize: 13, fontWeight: 600 },
      seg: (on) => ({ height: 28, padding: '0 12px', borderRadius: 999, cursor: 'pointer', fontSize: 12, border: '1px solid var(--dsw-alias-border-l1, #ddd)', background: on ? 'var(--dsw-alias-label-primary, #111)' : 'transparent', color: on ? 'var(--dsw-alias-bg-base, #fff)' : 'inherit' }),
      bar: { height: 6, borderRadius: 999, background: 'var(--dsw-alias-bg-layer-2, #eee)', overflow: 'hidden' },
      msg: (ok) => ({ fontSize: 12, color: ok ? '#15803d' : '#b91c1c' }),
    };

    function SettingsPage() {
      const [data, setData] = React.useState(null);
      const [form, setForm] = React.useState(null);
      const [proxyEdited, setProxyEdited] = React.useState(false);
      const [busy, setBusy] = React.useState('');
      const [msg, setMsg] = React.useState(null); // {ok, text}
      const [browse, setBrowse] = React.useState(null); // 目录浏览 listing
      const [confirmCleanup, setConfirmCleanup] = React.useState(false);

      const applyData = (d) => {
        setData(d);
        setForm({
          proxyUrl: d.settings.proxyUrlMasked || '',
          downloadRegion: d.settings.downloadRegion,
          searchDirect: d.settings.searchDirect,
          allowMediaDownload: d.settings.allowMediaDownload,
          mediaDir: d.settings.mediaDir,
          mediaMaxFiles: d.settings.mediaMaxFiles,
          mediaMaxMB: d.settings.mediaMaxMB,
        });
        setProxyEdited(false);
      };
      React.useEffect(() => {
        api('settings').then(applyData).catch((e) => setMsg({ ok: false, text: '读取设置失败：' + e.message }));
      }, []);

      if (!data || !form) {
        return h('div', { style: S.root },
          h('div', { style: { fontWeight: 600, fontSize: 15 } }, '𝕏 dsh-xkit'),
          msg ? h('div', { style: S.msg(false) }, msg.text) : h('div', { style: S.hint }, '加载中…'));
      }
      const rt = data.runtime, media = data.media;
      const set = (k, v) => setForm((f) => Object.assign({}, f, { [k]: v }));
      const regionLabel = rt.country ? (rt.country + ' · ' + rt.region) : rt.region;
      const usedMB = Math.round(media.usedBytes / 1024 / 1024 * 10) / 10;
      const pct = Math.min(100, Math.max(
        media.maxFiles ? media.usedFiles / media.maxFiles * 100 : 0,
        media.maxMB ? usedMB / media.maxMB * 100 : 0));

      const save = async () => {
        setBusy('save'); setMsg(null);
        try {
          const d = await post('settings/save', {
            proxyUrl: proxyEdited ? form.proxyUrl : '__unchanged__',
            downloadRegion: form.downloadRegion,
            searchDirect: form.searchDirect,
            allowMediaDownload: form.allowMediaDownload,
            mediaDir: form.mediaDir,
            mediaMaxFiles: Number(form.mediaMaxFiles),
            mediaMaxMB: Number(form.mediaMaxMB),
          });
          applyData(d);
          setMsg({ ok: true, text: '已保存，立即生效（不用重启）。' });
        } catch (e) { setMsg({ ok: false, text: '保存失败：' + e.message }); }
        setBusy('');
      };
      const reset = async () => {
        setBusy('reset');
        try { applyData(await post('settings/reset')); setMsg({ ok: true, text: '已恢复默认。' }); }
        catch (e) { setMsg({ ok: false, text: e.message }); }
        setBusy('');
      };
      const testProxy = async () => {
        setBusy('test'); setMsg(null);
        try {
          const r = await post('settings/test-proxy', { proxyUrl: proxyEdited ? form.proxyUrl : '__unchanged__' });
          setMsg(r.ok
            ? { ok: true, text: '✓ 连接正常 · 出口在 ' + r.country + ' · 延迟 ' + r.latencyMs + 'ms' + (r.viaProxy ? '（经代理）' : '（直连）') }
            : { ok: false, text: '连接失败：' + r.error });
        } catch (e) { setMsg({ ok: false, text: '测试失败：' + e.message }); }
        setBusy('');
      };
      const pickFolder = async (path) => {
        setBusy('pick');
        try {
          const r = await post('settings/pick-folder', path ? { path } : {});
          if (r.kind === 'native') { if (r.path) set('mediaDir', r.path); setBrowse(null); }
          else if (r.kind === 'browse') setBrowse(r.listing);
          else setMsg({ ok: false, text: r.error || '无法打开目录选择，请手动填写路径' });
        } catch (e) { setMsg({ ok: false, text: e.message }); }
        setBusy('');
      };
      const cleanup = async () => {
        setBusy('cleanup'); setConfirmCleanup(false);
        try {
          const d = await post('settings/cleanup', { confirm: true });
          applyData(d);
          setMsg({ ok: true, text: '已清理 ' + d.cleanup.removed + ' 个插件下载的文件。' });
        } catch (e) { setMsg({ ok: false, text: e.message }); }
        setBusy('');
      };

      return h('div', { style: S.root },
        h('div', null,
          h('div', { style: { fontWeight: 600, fontSize: 15 } }, '𝕏 dsh-xkit'),
          h('div', { style: S.hint }, '免登录读 X 帖子 · 评论 · 账号 · 搜索')),
        h('div', { style: S.chips },
          h('span', { style: S.chip }, 'uv ' + (rt.uvVersion || '未安装（首次调用自动装）')),
          h('span', { style: S.chip }, 'Python ' + rt.pythonVersion),
          h('span', { style: S.chip }, '出口 ' + regionLabel),
          h('span', { style: S.chip }, '下载源 ' + (rt.downloadSource || '—'))),
        rt.lastError ? h('div', { style: S.msg(false) }, '上次运行时错误：' + rt.lastError) : null,

        h('div', { style: S.card },
          h('div', { style: S.title }, '出网代理'),
          h('div', { style: S.row },
            h('input', {
              style: S.input, value: form.proxyUrl, spellCheck: false,
              placeholder: 'socks5://127.0.0.1:7890（留空直连）',
              onChange: (e) => { set('proxyUrl', e.target.value); setProxyEdited(true); },
            }),
            h('button', { style: S.btn, disabled: busy === 'test', onClick: testProxy }, busy === 'test' ? '测试中…' : '测试连接')),
          h('div', { style: S.row },
            h('span', { style: S.hint }, '常用预设（只填入输入框，不自动保存/测试，填后可改）：'),
            h('button', {
              style: S.btn,
              onClick: () => { set('proxyUrl', 'socks5://127.0.0.1:7890'); setProxyEdited(true); },
            }, 'Clash 默认端口'),
            h('button', {
              style: S.btn,
              onClick: () => { set('proxyUrl', 'socks5://127.0.0.1:10808'); setProxyEdited(true); },
            }, 'v2rayN 默认端口')),
          h('div', { style: S.hint }, '支持 http / https / socks5。账号密码只存本机，界面脱敏显示。国内直连时搜索通道容易超时，配代理可明显改善。')),

        h('div', { style: S.card },
          h('div', { style: S.title }, '下载地区（装 uv / Python 时选源）'),
          h('div', { style: S.row },
            [['auto', '自动判断'], ['cn', '国内镜像'], ['global', '国外官方']].map(([v, label]) =>
              h('button', { key: v, style: S.seg(form.downloadRegion === v), onClick: () => set('downloadRegion', v) }, label))),
          h('div', { style: S.row },
            h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' } },
              h('input', { type: 'checkbox', checked: form.searchDirect === 'allow', onChange: (e) => set('searchDirect', e.target.checked ? 'allow' : 'forbid') }),
              '允许直连搜索'),
            h('span', { style: S.hint }, '关掉后无 Tor/代理时不直连搜索服务，不暴露本机出口 IP'))),

        h('div', { style: S.card },
          h('div', { style: S.title }, '媒体下载'),
          h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: form.allowMediaDownload, onChange: (e) => set('allowMediaDownload', e.target.checked) }),
            '允许下载图片 / 视频'),
          h('div', { style: S.hint }, '模型只能下载到下面这个文件夹，不能自己选路径，也不能改这里的设置。'),
          h('div', { style: S.hint }, '存放位置' + (data.settings.mediaDirIsDefault ? '（默认）' : '')),
          h('div', { style: S.row },
            h('input', { style: S.input, value: form.mediaDir, spellCheck: false, onChange: (e) => set('mediaDir', e.target.value) }),
            h('button', { style: S.btn, disabled: busy === 'pick', onClick: () => pickFolder() }, '选择文件夹…')),
          browse ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 220, overflow: 'auto' } },
            h('div', { style: S.hint }, browse.path),
            (browse.crumbs || []).slice(0, -1).map((c) =>
              h('button', { key: 'up' + c.path, style: Object.assign({}, S.btn, { textAlign: 'left' }), onClick: () => pickFolder(c.path) }, '↑ ' + c.name)),
            (browse.entries || []).filter((e) => !e.hidden).map((e) =>
              h('button', { key: e.path, style: Object.assign({}, S.btn, { textAlign: 'left' }), onClick: () => pickFolder(e.path) }, e.name)),
            h('div', { style: S.row },
              h('button', { style: S.btnPrimary, onClick: () => { set('mediaDir', browse.path); setBrowse(null); } }, '选这个文件夹'),
              h('button', { style: S.btn, onClick: () => setBrowse(null) }, '取消'))) : null,
          h('div', { style: S.hint }, '已用 ' + usedMB + ' MB · ' + media.usedFiles + ' 个文件（上限 ' + media.maxMB + ' MB · ' + media.maxFiles + ' 个文件，哪个先到哪个生效）'),
          h('div', { style: S.bar }, h('div', { style: { height: '100%', width: pct + '%', background: pct >= 100 ? '#b91c1c' : 'var(--dsw-alias-brand-primary, #2563eb)' } })),
          h('div', { style: S.row },
            h('span', { style: S.hint }, '最多文件数'),
            h('input', { style: S.num, type: 'number', min: 1, max: 500, value: form.mediaMaxFiles, onChange: (e) => set('mediaMaxFiles', e.target.value) }),
            h('span', { style: S.hint }, '最多占用 MB'),
            h('input', { style: S.num, type: 'number', min: 10, max: 5120, value: form.mediaMaxMB, onChange: (e) => set('mediaMaxMB', e.target.value) })),
          h('div', { style: S.row },
            h('button', { style: S.btn, onClick: () => post('settings/open-folder').catch((e) => setMsg({ ok: false, text: e.message })) }, '在文件管理器中打开'),
            confirmCleanup
              ? h('span', { style: S.row },
                  h('span', { style: S.hint }, '只删插件下载的文件，你自己的文件不动。确认？'),
                  h('button', { style: S.btn, disabled: busy === 'cleanup', onClick: cleanup }, '确认清理'),
                  h('button', { style: S.btn, onClick: () => setConfirmCleanup(false) }, '取消'))
              : h('button', { style: S.btn, onClick: () => setConfirmCleanup(true) }, '清理已下载')),
          h('div', { style: S.hint }, '换位置后旧文件不自动搬走；上限调小到比已用还少时不删文件，只暂停新下载。')),

        msg ? h('div', { style: S.msg(msg.ok) }, msg.text) : null,
        h('div', { style: S.row },
          h('button', { style: S.btn, disabled: busy === 'reset', onClick: reset }, '恢复默认'),
          h('button', { style: S.btnPrimary, disabled: busy === 'save', onClick: save }, busy === 'save' ? '保存中…' : '保存设置')));
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // 设置栏目注册失败只降级（栏目不出现），工具照常。
        try {
          ctx.effect(
            () => ctx.slots.inject('settings.section', () =>
              ctx.slots.register(
                { name: 'settings.section', id: 'dsh-xkit', order: 16, label: () => '𝕏 dsh-xkit' },
                () => h(SettingsPage),
              )),
            'dsh-xkit: settings section',
          );
        } catch (e) {
          console.warn('[dsh-xkit] 设置栏目注册失败（工具不受影响）:', e);
        }
      },
    };
  },
});
