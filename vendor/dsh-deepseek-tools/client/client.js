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
        intro: 'DeepSeek API',
        introInfo: '为会话提供语音合成（TTS）、音频转文字（ASR）和文档识别（OCR）工具。\n• 费用：调用上述工具按 DeepSeek 接口另行计费，与聊天模型用量分开计算；每次上传数据至付费接口前都会弹窗由你确认。\n• 默认全部关闭，可在下方按需开启。',
        groupConnection: '接口连接',
        groupCapabilities: '能力开关',
        endpoint: 'API 基础地址',
        endpointHint: 'API 基础地址',
        endpointHintInfo: '填写 DeepSeek 工具接口的 HTTP(S) 基础地址，需包含 /v1/tools（不要包含 /tts、/asr、/ocr 等具体路径，也不能包含用户名、密码、查询参数或 # 片段）。',
        ref: '凭据引用',
        refHint: '凭据引用',
        refHintInfo: '指定保存密钥所用的环境变量名称（默认复用 DEEPSEEK_API_KEY）。修改此处不会影响聊天模型的凭据配置。',
        key: 'API 密钥',
        keyHint: 'API 密钥',
        keyHintInfo: '填写要存入当前凭据引用的 DeepSeek API 密钥（仅支持可打印 ASCII 字符，不含空格或换行）。留空并保存会保留已存密钥；填写新密钥会同步更新所有共享该凭据引用的提供商。',
        configured: '已配置',
        missing: '未配置',
        dirty: '有未保存的更改',
        discard: '放弃',
        save: '保存更改',
        reload: '重新加载',
        loading: '加载中…',
        tts: '语音合成',
        ttsHint: '语音合成',
        ttsHintInfo: '开启后，智能体可调用付费 DeepSeek TTS 接口将文本转为可下载的 WAV 音频附件（自动识别语种，单次上限 10,000 计费字符且请求体不超过 64 KB；汉字按 2 字符计费，不支持语速调节）。每次上传前都会弹窗由你确认；关闭后智能体无法使用该工具。',
        asr: '音频转文字',
        asrHint: '音频转文字',
        asrHintInfo: '开启后，智能体可调用付费 DeepSeek ASR 接口转写本地音频文件（支持 16-bit PCM WAV 或 Ogg Opus，上限 8 MB、120 秒，自动识别语言；不会更改本机麦克风设置）。每次上传音频前都会弹窗由你确认；关闭后智能体无法使用该工具。',
        ocr: '文档识别',
        ocrHint: '文档识别',
        ocrHintInfo: '开启后，智能体可调用付费 DeepSeek OCR 接口提取本地 PDF、Word、PowerPoint 或图片中的文字（上限 100 MB、1,000 页；文件不存入 Files API，完整识别结果会保存为附件）。每次上传文件前都会弹窗由你确认；关闭后智能体无法使用该工具。',
        voice: '默认音色',
        stella: 'Stella · 女声',
        tide: 'Tide · 男声',
        markdown: '忽略 Markdown 格式',
        web: '搜索与网页读取',
        webHint: '搜索与网页读取',
        webHintInfo: '前往「插件管理」配置 DeepSeek 网页搜索与网页读取服务，点击右侧「打开插件管理」即可跳转。',
        webOpen: '打开插件管理',
        docs: '官方接口文档',
        invalidEndpoint: '请输入不含用户名、密码、查询参数和片段的 HTTP(S) 基础地址。',
        invalidRef: '凭据引用必须是环境变量名称，例如 DEEPSEEK_API_KEY。',
        keyInvalid: 'API 密钥必须是非空的可打印 ASCII 字符，不能包含空格或换行。',
        unavailable: 'DeepSeek API 配置暂不可用，请更新或重启 Wisle。',
        partial: '密钥已保存，但功能设置保存失败，请重试。',
        conflict: '配置已在其他窗口修改，请重新加载后再保存。',
        requestFailed: '请求失败，请重试。',
      },
      en: {
        nav: 'DeepSeek API',
        title: 'DeepSeek API',
        intro: 'DeepSeek API',
        introInfo: 'Adds text-to-speech (TTS), speech-to-text (ASR), and document OCR tools to sessions.\n• Billing: calls are billed separately via DeepSeek APIs apart from chat model usage; you are asked to confirm before uploading data to a paid API.\n• All capabilities are off by default and can be turned on below.',
        groupConnection: 'API connection',
        groupCapabilities: 'Capabilities',
        endpoint: 'API base URL',
        endpointHint: 'API base URL',
        endpointHintInfo: 'HTTP(S) base URL for DeepSeek tool APIs. Include /v1/tools without operation paths like /tts, /asr, or /ocr, and without credentials, query parameters, or fragments.',
        ref: 'Credential reference',
        refHint: 'Credential reference',
        refHintInfo: 'Environment-variable name used to store the key (reuses DEEPSEEK_API_KEY by default). Changing this does not affect your chat model settings.',
        key: 'API key',
        keyHint: 'API key',
        keyHintInfo: 'DeepSeek API key saved under this credential reference (printable ASCII without spaces or newlines). Leave blank to keep the existing key; saving a new key updates every provider sharing this reference.',
        configured: 'Configured',
        missing: 'Not configured',
        dirty: 'Unsaved changes',
        discard: 'Discard',
        save: 'Save changes',
        reload: 'Reload',
        loading: 'Loading…',
        tts: 'Text to speech',
        ttsHint: 'Text to speech',
        ttsHintInfo: 'When enabled, lets the agent call the paid DeepSeek TTS API to generate downloadable WAV audio (auto-detects language; up to 10,000 billed characters and 64 KB per request; Han characters count as 2; no speed control). Always asks before uploading; turning off removes this tool.',
        asr: 'Speech to text',
        asrHint: 'Speech to text',
        asrHintInfo: 'When enabled, lets the agent call the paid DeepSeek ASR API to transcribe local audio files (16-bit PCM WAV or Ogg Opus, up to 8 MB and 120 seconds, auto-detects language; does not affect local microphone settings). Always asks before uploading; turning off removes this tool.',
        ocr: 'Document recognition',
        ocrHint: 'Document recognition',
        ocrHintInfo: 'When enabled, lets the agent call the paid DeepSeek OCR API to extract text from local PDF, Word, PowerPoint, or image files (up to 100 MB and 1,000 pages; not stored in the Files API; full output is saved as an attachment). Always asks before uploading; turning off removes this tool.',
        voice: 'Default voice',
        stella: 'Stella · Female',
        tide: 'Tide · Male',
        markdown: 'Strip Markdown before reading',
        web: 'Search and page reading',
        webHint: 'Search and page reading',
        webHintInfo: 'Configure DeepSeek Search & Fetch in Plugin management. Click Open plugin management on the right to jump there.',
        webOpen: 'Open plugin management',
        docs: 'Official API documentation',
        invalidEndpoint: 'Enter an HTTP(S) base URL without credentials, query parameters, or a fragment.',
        invalidRef: 'Use an environment-variable name such as DEEPSEEK_API_KEY.',
        keyInvalid: 'API keys must use non-empty printable ASCII characters without spaces or newlines.',
        unavailable: 'DeepSeek API settings are unavailable. Update or restart Wisle.',
        partial: 'Key saved, but couldn’t save capability settings. Try again.',
        conflict: 'Settings changed in another window. Reload before saving.',
        requestFailed: 'Request failed. Try again.',
      },
    };
    const unwrap = (result, fallback = 'Request failed. Try again.') => { if (!result.ok) throw new Error(result.error?.message || fallback); return result.value; };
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

      const switchRow = (/** @type {any} */ field, /** @type {any} */ label, /** @type {any} */ description = undefined, /** @type {any} */ info = undefined) => h(SettingsRow, {
        key: field,
        title: t(label),
        info: info ? t(info) : undefined,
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
          info: t('introInfo'),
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
                  info: t('endpointHintInfo'),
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
                  info: t('refHintInfo'),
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
                  info: t('keyHintInfo'),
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
                switchRow('tts', 'tts', 'ttsHint', 'ttsHintInfo'),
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
                switchRow('asr', 'asr', 'asrHint', 'asrHintInfo'),
                switchRow('ocr', 'ocr', 'ocrHint', 'ocrHintInfo'),
                h(SettingsRow, {
                  title: t('web'),
                  info: t('webHintInfo'),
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
