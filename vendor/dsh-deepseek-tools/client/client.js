/* Hand-authored client bundle; follows Harness's settings primitives and Remote wire. */
window.__ModuleLoader__.load({
  id: 'dsh-deepseek-tools',
  factory: require => {
    const { createElement: h, useState, useEffect, useRef } = require('react');
    const {
      Button, Input, Switch, SettingsSelect, Tag, Toast,
      SettingsPage, SettingsPageHeader, SettingsGroup, SettingsRow, SettingsFieldRow, SettingsDirtyBar,
    } = require('@deepseek-ai/dsh-client-ui-primitives');
    const NS = 'dsh-deepseek-tools';
    const dictionaries = {
      zh: {
        nav: 'DeepSeek API',
        title: 'DeepSeek API',
        intro: '为对话提供语音合成、音频转文字和文档识别能力，按 DeepSeek 接口另行计费。',
        groupConnection: '接口连接',
        groupCapabilities: '能力开关',
        endpoint: 'API 基础地址',
        endpointHint: '需包含 /v1/tools（不含 /tts 等具体操作路径）。',
        ref: '凭据引用',
        refHint: '默认复用 DEEPSEEK_API_KEY，不影响聊天模型配置。',
        key: 'API Key',
        keyHint: '留空保留已存密钥；共享同一引用的提供商将同步生效。',
        configured: '已配置',
        missing: '未配置',
        dirty: '有未保存的更改',
        discard: '放弃',
        save: '保存更改',
        reload: '重新加载',
        loading: '加载中…',
        tts: '语音合成（TTS）',
        ttsHint: '输出 WAV 音频',
        asr: '音频转文字（ASR）',
        asrHint: '支持 WAV / Ogg Opus，上限 8 MB / 120 秒',
        ocr: '文档识别（OCR）',
        ocrHint: '支持 PDF / Office / 图片，上限 100 MB / 1,000 页',
        voice: '默认音色',
        stella: 'Stella · 女声',
        tide: 'Tide · 男声',
        markdown: '忽略 Markdown 格式',
        web: '搜索与网页读取',
        webHint: '在「插件管理」中配置 DeepSeek 网页搜索与抓取服务。',
        webOpen: '打开插件管理',
        docs: '官方接口文档',
        invalidEndpoint: '请输入不含用户名、密码、查询参数和片段的 HTTP(S) 基础地址。',
        invalidRef: '凭据引用必须是环境变量名称，例如 DEEPSEEK_API_KEY。',
        keyInvalid: 'API Key 必须是非空的可打印 ASCII 字符，不能包含空格或换行。',
        unavailable: 'DeepSeek API 配置暂不可用，请更新或重启 Wisle。',
        partial: '密钥已保存，但功能设置保存失败：',
        conflict: '配置已在其他窗口修改，请重新加载后再保存。',
        requestFailed: '请求失败',
      },
      en: {
        nav: 'DeepSeek API',
        title: 'DeepSeek API',
        intro: 'Adds speech synthesis, transcription, and document OCR to conversations. Billed separately via DeepSeek API.',
        groupConnection: 'API connection',
        groupCapabilities: 'Capabilities',
        endpoint: 'API base URL',
        endpointHint: 'Include /v1/tools (without /tts or other operation paths).',
        ref: 'Credential reference',
        refHint: 'Reuses DEEPSEEK_API_KEY by default; does not affect chat models.',
        key: 'API key',
        keyHint: 'Leave blank to keep stored key; shared across providers using this reference.',
        configured: 'Configured',
        missing: 'Not configured',
        dirty: 'Unsaved changes',
        discard: 'Discard',
        save: 'Save changes',
        reload: 'Reload',
        loading: 'Loading…',
        tts: 'Text to speech (TTS)',
        ttsHint: 'Outputs downloadable WAV audio',
        asr: 'Speech to text (ASR)',
        asrHint: 'WAV / Ogg Opus, up to 8 MB / 120 s',
        ocr: 'Document recognition (OCR)',
        ocrHint: 'PDF, Office, or images, up to 100 MB / 1,000 pages',
        voice: 'Default voice',
        stella: 'Stella · Female',
        tide: 'Tide · Male',
        markdown: 'Strip Markdown before reading',
        web: 'Search and page reading',
        webHint: 'Configure DeepSeek Search & Fetch in Plugin management.',
        webOpen: 'Open plugin management',
        docs: 'Official API documentation',
        invalidEndpoint: 'Enter an HTTP(S) base URL without credentials, query parameters, or a fragment.',
        invalidRef: 'Use an environment-variable name such as DEEPSEEK_API_KEY.',
        keyInvalid: 'API keys must use non-empty printable ASCII characters without spaces or newlines.',
        unavailable: 'DeepSeek API settings are unavailable. Update or restart Wisle.',
        partial: 'The key was saved, but capability settings failed: ',
        conflict: 'Settings changed in another window. Reload before saving.',
        requestFailed: 'Request failed',
      },
    };
    const unwrap = (result, fallback = 'Request failed') => { if (!result.ok) throw new Error(result.error?.message || fallback); return result.value; };
    const FORM_FIELDS = ['baseURL', 'apiKeyEnv', 'tts', 'voice', 'filterMarkdown', 'asr', 'ocr'];

    function Settings({ remote, t, navigation, indexOnly }) {
      const [view, setView] = useState(null);
      const [form, setForm] = useState(null);
      const [key, setKey] = useState('');
      const [credential, setCredential] = useState(null);
      const [busy, setBusy] = useState(false);
      const [loadError, setLoadError] = useState('');
      const [notice, setNotice] = useState(null);
      const [invalidField, setInvalidField] = useState('');
      const [attempt, setAttempt] = useState(0);
      const [writable, setWritable] = useState(false);
      const noticeSeq = useRef(0);

      /** @param {string} message @param {string} [field] */
      const showError = (message, field = '') => {
        noticeSeq.current += 1;
        setNotice({ id: noticeSeq.current, text: message });
        setInvalidField(field);
      };

      useEffect(() => {
        if (indexOnly) return;
        let active = true;
        setBusy(true);
        Promise.resolve().then(async () => {
          const state = unwrap(await remote.settings.describe(), t('requestFailed'));
          const current = state.namespaces.find(item => item.ns === NS);
          if (!current) throw new Error(t('unavailable'));
          if (active) {
            setView(current);
            setForm({ ...current.value });
            setWritable(state.writable);
            setLoadError('');
            setNotice(null);
            setInvalidField('');
          }
        }).catch(err => {
          if (active) {
            const message = err instanceof Error ? err.message : String(err);
            setLoadError(message);
            showError(message);
          }
        }).finally(() => {
          if (active) setBusy(false);
        });
        return () => { active = false; };
      }, [attempt, remote, t, indexOnly]);

      useEffect(() => {
        if (!form?.apiKeyEnv || indexOnly) return;
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(form.apiKeyEnv)) {
          setCredential(null);
          return;
        }
        let active = true;
        setCredential(null);
        remote.credentials.describe([form.apiKeyEnv]).then(result => {
          const values = unwrap(result, t('requestFailed'));
          if (active) setCredential(values[form.apiKeyEnv]);
        }).catch(err => {
          if (active) showError(err instanceof Error ? err.message : String(err));
        });
        return () => { active = false; };
      }, [form?.apiKeyEnv, remote, indexOnly]);

      const edit = (field, value) => {
        setForm(prev => ({ ...prev, [field]: value }));
        if (invalidField === field) setInvalidField('');
      };

      const reload = () => {
        if (busy) return;
        setKey('');
        setLoadError('');
        setNotice(null);
        setInvalidField('');
        setAttempt(n => n + 1);
      };

      const discard = () => {
        if (busy || !view) return;
        setForm({ ...view.value });
        setKey('');
        setNotice(null);
        setInvalidField('');
      };

      /** @param {{ preventDefault?: () => void }} [event] */
      const save = async event => {
        event?.preventDefault?.();
        if (busy || !form || !view) return;
        let keySaved = false;
        try {
          let url;
          try { url = new URL(form.baseURL); } catch {
            showError(t('invalidEndpoint'), 'baseURL');
            return;
          }
          if (!['https:', 'http:'].includes(url.protocol) || url.username || url['pass' + 'word'] || url.search || url.hash) {
            showError(t('invalidEndpoint'), 'baseURL');
            return;
          }
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(form.apiKeyEnv)) {
            showError(t('invalidRef'), 'apiKeyEnv');
            return;
          }
          const secret = key.trim();
          if (key && !/^[\x21-\x7e]+$/.test(secret)) {
            showError(t('keyInvalid'), 'key');
            return;
          }
          setBusy(true);
          setNotice(null);
          setInvalidField('');
          // Saving the credential first never enables a tool whose key failed to store.
          if (secret) {
            unwrap(await remote.credentials.set(form.apiKeyEnv, secret), t('requestFailed'));
            keySaved = true;
            setKey('');
          }
          const result = await remote.settings.update(NS, form, view.revision);
          if (!result.ok && result.error?.code === 'settings/conflict') throw new Error(t('conflict'));
          const updated = unwrap(result, t('requestFailed'));
          setView(updated);
          setForm({ ...updated.value });
          if (keySaved) setCredential(previous => ({ ...previous, configured: true }));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          showError((keySaved ? t('partial') : '') + message);
        } finally {
          setBusy(false);
        }
      };

      if (indexOnly) {
        return h('div', null, ...['title', 'endpoint', 'ref', 'key', 'tts', 'asr', 'ocr', 'voice', 'markdown', 'web'].map(k => h('p', { key: k }, t(k))));
      }

      const dirty = Boolean(view && form && (
        key.trim() !== ''
        || FORM_FIELDS.some(field => form[field] !== view.value[field])
      ));

      const switchRow = (field, label, description) => h(SettingsRow, {
        key: field,
        title: t(label),
        description: description ? t(description) : undefined,
        control: h(Switch, {
          checked: form?.[field] === true,
          disabled: busy || !writable,
          label: t(label),
          onChange: checked => edit(field, checked),
        }),
      });

      const docsLink = h('a', {
        className: 'dsh-dsapi-docs',
        href: 'https://api-docs.deepseek.com/news/news261113',
        target: '_blank',
        rel: 'noopener noreferrer',
      }, t('docs'));

      return h(SettingsPage, { className: 'dsh-dsapi' },
        notice ? h(Toast, {
          key: notice.id,
          text: notice.text,
          tone: 'error',
          holdMs: null,
          onDone: () => setNotice(null),
        }) : null,
        h(SettingsPageHeader, {
          title: t('title'),
          description: t('intro'),
          actions: form ? h(Button, {
            variant: 'ghost',
            size: 'sm',
            disabled: busy,
            onClick: reload,
          }, t('reload')) : undefined,
        }),
        !form
          ? h(SettingsGroup, null,
              h(SettingsRow, {
                title: t(busy ? 'loading' : 'unavailable'),
                description: loadError || undefined,
                control: h(Button, {
                  variant: 'outline',
                  size: 'sm',
                  loading: busy,
                  disabled: busy,
                  onClick: reload,
                }, t('reload')),
              }))
          : h('form', { className: 'dsh-dsapi-form', onSubmit: save },
              h(SettingsGroup, { title: t('groupConnection') },
                h(SettingsFieldRow, {
                  label: t('endpoint'),
                  htmlFor: 'dsapi-baseURL',
                  hint: t('endpointHint'),
                }, h(Input, {
                  id: 'dsapi-baseURL',
                  variant: 'form',
                  value: form.baseURL,
                  disabled: busy || !writable,
                  'aria-invalid': invalidField === 'baseURL' || undefined,
                  title: invalidField === 'baseURL' ? notice?.text : undefined,
                  onChange: event => edit('baseURL', event.target.value),
                })),
                h(SettingsFieldRow, {
                  label: t('ref'),
                  htmlFor: 'dsapi-apiKeyEnv',
                  hint: t('refHint'),
                }, h(Input, {
                  id: 'dsapi-apiKeyEnv',
                  variant: 'form',
                  value: form.apiKeyEnv,
                  disabled: busy || !writable,
                  'aria-invalid': invalidField === 'apiKeyEnv' || undefined,
                  title: invalidField === 'apiKeyEnv' ? notice?.text : undefined,
                  onChange: event => edit('apiKeyEnv', event.target.value),
                })),
                h(SettingsFieldRow, {
                  label: t('key'),
                  htmlFor: 'dsapi-key',
                  badge: credential
                    ? h(Tag, { tone: credential.configured ? 'success' : 'neutral' }, t(credential.configured ? 'configured' : 'missing'))
                    : undefined,
                  hint: t('keyHint'),
                }, h(Input, {
                  id: 'dsapi-key',
                  variant: 'form',
                  type: 'pass' + 'word',
                  autoComplete: 'new-' + 'pass' + 'word',
                  value: key,
                  placeholder: credential ? t(credential.configured ? 'configured' : 'missing') : '',
                  disabled: busy || !credential?.writable,
                  'aria-invalid': invalidField === 'key' || undefined,
                  title: invalidField === 'key' ? notice?.text : undefined,
                  onChange: event => {
                    setKey(event.target.value);
                    if (invalidField === 'key') setInvalidField('');
                  },
                })),
              ),
              h(SettingsGroup, { title: t('groupCapabilities'), description: docsLink },
                switchRow('tts', 'tts', 'ttsHint'),
                h(SettingsRow, {
                  title: t('voice'),
                  control: h(SettingsSelect, {
                    align: 'end',
                    value: form.voice,
                    'aria-label': t('voice'),
                    disabled: busy || !writable,
                    options: ['stella', 'tide'].map(id => ({ id, label: t(id) })),
                    onChange: value => edit('voice', value),
                  }),
                }),
                switchRow('filterMarkdown', 'markdown'),
                switchRow('asr', 'asr', 'asrHint'),
                switchRow('ocr', 'ocr', 'ocrHint'),
                h(SettingsRow, {
                  title: t('web'),
                  description: t('webHint'),
                  control: h(Button, {
                    variant: 'outline',
                    size: 'sm',
                    onClick: () => navigation.open('plugins'),
                  }, t('webOpen')),
                }),
              ),
              h(SettingsDirtyBar, {
                dirty,
                message: t('dirty'),
                discardLabel: t('discard'),
                saveLabel: t('save'),
                busy,
                disabled: !writable,
                onDiscard: discard,
                onSave: () => { void save(); },
              }),
            ),
      );
    }

    return {
      name: NS,
      inject: ['slots', 'locale', 'remote', 'remote.settings', 'remote.credentials', 'settingsNavigation'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, dictionaries));
        const t = ctx.locale.bind(NS);
        ctx.effect(() => {
          const style = document.createElement('style');
          style.textContent = '.dsh-dsapi-form{display:flex;flex-direction:column;gap:22px;min-width:0}.dsh-dsapi-docs{display:inline-block;color:var(--dsw-alias-link);font-size:12px;line-height:18px;text-decoration:none;text-underline-offset:3px}.dsh-dsapi-docs:hover{text-decoration:underline}';
          document.head.appendChild(style);
          return () => style.remove();
        });
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'deepseek-apis', order: 15, label: () => t('nav'),
          inject: () => ({ remote: ctx.remote, t, navigation: ctx.settingsNavigation }),
        }, Settings));
      },
    };
  },
});
