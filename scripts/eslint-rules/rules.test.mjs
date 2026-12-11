import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Linter, RuleTester } from 'eslint';
import eslintConfig from '../../eslint.config.mjs';
import plugin from './index.mjs';

RuleTester.describe = describe;
RuleTester.it = it;

const cjs = { ecmaVersion: 'latest', sourceType: 'commonjs' };
const page = { ecmaVersion: 'latest', sourceType: 'script' };

const ipcTester = new RuleTester({ languageOptions: cjs });
ipcTester.run('whaleisle/ipc-handler-reads-event', plugin.rules['ipc-handler-reads-event'], {
  valid: [
    "ipcMain.handle('ch', (event) => assertIpcSender(event));",
    "ipcMain.handle('ch', async (event, arg) => { assertIpcSender(event); return arg; });",
    "ipcMain.on('ch', (event, value) => { owned(event); sink(value); });",
    "ipcMain.once('ch', function (event) { return owned(event); });",
    "ipcMain.handleOnce('ch', ({ sender }) => check(sender));",
    "ipcMain.handle('ch', namedHandler);",
    "ipcMain.handle('ch', (event) => () => read(event));",
    "ipcMain.handle('ch');",
  ],
  invalid: [
    { code: "ipcMain.handle('ch', () => presentation);", errors: [{ messageId: 'missingEventCheck' }] },
    { code: "ipcMain.on('ch', function () { return 1; });", errors: [{ messageId: 'missingEventCheck' }] },
    { code: "ipcMain.handle('ch', (event, id) => id + 1);", errors: [{ messageId: 'missingEventCheck' }] },
    { code: "ipcMain.once('ch', (_event) => report());", errors: [{ messageId: 'missingEventCheck' }] },
  ],
});

const viaRegisterTester = new RuleTester({ languageOptions: cjs });
viaRegisterTester.run('whaleisle/ipc-via-register', plugin.rules['ipc-via-register'], {
  valid: [
    "register({ channel: 'ch', roles, validate: noArgs, handler });",
    "createRegisterIpc(ipcMain)({ channel: 'ch', authorize, validate, handler });",
    "ipcMain.removeHandler('ch');",
    "ipcRenderer.invoke('ch', payload);",
    "sender.on('did-navigate', reap);",
    "protocol.handle('pet', petHandler);",
  ],
  invalid: [
    { code: "ipcMain.handle('ch', (event) => work(event));", errors: [{ messageId: 'useRegisterIpc' }] },
    { code: "ipcMain.on('ch', (event) => work(event));", errors: [{ messageId: 'useRegisterIpc' }] },
    { code: "ipcMain.once('ch', (event) => work(event));", errors: [{ messageId: 'useRegisterIpc' }] },
    { code: "ipcMain.handleOnce('ch', (event) => work(event));", errors: [{ messageId: 'useRegisterIpc' }] },
    { code: "const ipcMain = require('electron').ipcMain; ipcMain.handle('ch', () => {});", errors: [{ messageId: 'useRegisterIpc' }] },
  ],
});

const externalTester = new RuleTester({ languageOptions: cjs });
externalTester.run('whaleisle/open-external-http', plugin.rules['open-external-http'], {
  valid: [
    "shell.openExternal('https://example.com/release');",
    "shell.openExternal('https://example.com/a', { activate: true });",
    "menu.click = () => shell.openExternal('https://docs.example/');",
    "openExternal(url);",
    "shell.open('https://example.com');",
  ],
  invalid: [
    { code: 'shell.openExternal(url);', errors: [{ messageId: 'requireHttpLiteral' }] },
    { code: "shell.openExternal('http://example.com');", errors: [{ messageId: 'requireHttpLiteral' }] },
    { code: "shell.openExternal('file:///etc/passwd');", errors: [{ messageId: 'requireHttpLiteral' }] },
    { code: 'shell.openExternal(`https://example.com/${id}`);', errors: [{ messageId: 'requireHttpLiteral' }] },
    { code: 'shell.openExternal();', errors: [{ messageId: 'requireHttpLiteral' }] },
  ],
});

const htmlTester = new RuleTester({ languageOptions: page });
htmlTester.run('whaleisle/no-raw-html', plugin.rules['no-raw-html'], {
  valid: [
    'el.textContent = label;',
    'el.replaceChildren(build());',
    'const markup = el.innerHTML;',
    'list.innerHTML; ',
    "insertAdjacentHTML('beforeend', html);",
  ],
  invalid: [
    { code: 'el.innerHTML = html;', errors: [{ messageId: 'noRawHtml' }] },
    { code: "el.outerHTML = '';", errors: [{ messageId: 'noRawHtml' }] },
    { code: "el['innerHTML'] = html;", errors: [{ messageId: 'noRawHtml' }] },
    { code: "node.insertAdjacentHTML('beforeend', html);", errors: [{ messageId: 'noRawHtml' }] },
  ],
});

const secretTester = new RuleTester({ languageOptions: cjs });
secretTester.run('whaleisle/no-secret-compare', plugin.rules['no-secret-compare'], {
  valid: [
    // 字面量 / null / undefined / typeof 结果的比较不受限。
    "if (token === '') close();",
    "if (marker.token !== null) keep();",
    'if (prevToken === undefined) forget();',
    "if (typeof value.token === 'string') accept();",
    'if (token === void 0) forget();',
    "if (merged.githubToken === '********') mask();",
    "if (element.type === 'password') mark();",
    "if (url.password !== '') sanitize();",
    "if (key === 'remoteRelayToken') apply();",
    "if (item === '--host-token') parse();",
    'if (exec?.token !== undefined) resume();',
    "if (token === typeof probe) check();",
    // 复数或只是包含凭据词的名字不是凭据：LLM 用量计数、掩码常量照常比较。
    'if (next.tokensSeen !== before) mark();',
    'if (dayTokens.day !== today) roll();',
    'if (outputTokens !== prevSeen) flush();',
    'if (stats.tokens !== saved.tokens) diff();',
    'if (value === ENV_SECRET_MASK) keep();',
    'if (kept !== MASKED_ENV_VALUE) drop();',
    // 没有凭据名操作数的比较不在规则范围。
    'if (kind === feed) dispatch();',
    'if (authHeader === expectedHeader) allow();',
    // 统一的等值比较写法本身。
    'if (constantTimeEqual(a, b)) allow();',
  ],
  invalid: [
    { code: 'if (this.token === token) same();', errors: [{ messageId: 'useConstantTimeEqual' }] },
    { code: 'if (muxCookie === cookie) reuse();', errors: [{ messageId: 'useConstantTimeEqual' }] },
    { code: "if (auth !== `Bearer ${token}`) deny();", errors: [{ messageId: 'useConstantTimeEqual' }] },
    { code: 'if (marker.token === ownershipToken) own();', errors: [{ messageId: 'useConstantTimeEqual' }] },
    { code: 'if (ctx[authMethod] === secret) accept();', errors: [{ messageId: 'useConstantTimeEqual' }] },
    { code: 'if (heldGuardToken === token) release();', errors: [{ messageId: 'useConstantTimeEqual' }] },
    { code: 'if (next?.token === this.account?.token) reuse();', errors: [{ messageId: 'useConstantTimeEqual' }] },
    { code: "if (req.headers.authorization === `Bearer ${token}`) allow();", errors: [{ messageId: 'useConstantTimeEqual' }] },
    // 以单数凭据词结尾的成员属性名同样命中。
    { code: 'if (sessionSecret === secret) accept();', errors: [{ messageId: 'useConstantTimeEqual' }] },
    { code: 'if (form.password === password) deny();', errors: [{ messageId: 'useConstantTimeEqual' }] },
    { code: "if (req.headers['x-dshd-git-token'] === token) deny();", errors: [{ messageId: 'useConstantTimeEqual' }] },
  ],
});

const bodyTester = new RuleTester({ languageOptions: cjs });
bodyTester.run('whaleisle/no-request-body-accumulate', plugin.rules['no-request-body-accumulate'], {
  valid: [
    "socket.on('data', (chunk) => forward(chunk));",
    "process.stdin.on('data', (chunk) => feed(chunk));",
    "response.on('data', (chunk) => count(chunk));",
    "res.on('data', (chunk) => chunks.push(chunk));",
    "req.on('end', () => done());",
    "req.on('error', (error) => fail(error));",
    "req.off('data', onData);",
    'readBodyLimited(req, 4096).then((raw) => parse(raw));',
  ],
  invalid: [
    { code: "req.on('data', (chunk) => chunks.push(chunk));", errors: [{ messageId: 'useReadBodyLimited' }] },
    { code: "req.once('data', (chunk) => first(chunk));", errors: [{ messageId: 'useReadBodyLimited' }] },
    { code: 'req.on("data", handler);', errors: [{ messageId: 'useReadBodyLimited' }] },
  ],
});

const markerTester = new RuleTester({ languageOptions: cjs });
markerTester.run('whaleisle/temp-marker-issue', plugin.rules['temp-marker-issue'], {
  valid: [
    '// plain description, no marker at all',
    "const todo = 'task name';",
    'hint("暂时无法连接");',
    '// 临时回退路径，随 #123 一起移除',
    '// HACK: keep the shim until #42 lands',
    '// workaround for the upstream crash: https://github.com/example/repo/issues/87',
    '/* TODO #7: replace once upstream exports the hook */',
    '/* TODO #7: multi-line block\n   details continue on the next line */',
    '// row roles: `todo`, `changes`, `meta`',
    '// 回归：设置页当时只显示 "远程暂时不可用"',
  ],
  invalid: [
    { code: '// TODO: remove this shim', errors: [{ messageId: 'missingIssueRef' }] },
    { code: '// hack to keep ordering', errors: [{ messageId: 'missingIssueRef' }] },
    { code: '// FIXME reopen the dialog', errors: [{ messageId: 'missingIssueRef' }] },
    { code: '// XXX: why is this here', errors: [{ messageId: 'missingIssueRef' }] },
    { code: '// workaround until the next upstream sync', errors: [{ messageId: 'missingIssueRef' }] },
    { code: '// 临时绕过签名校验', errors: [{ messageId: 'missingIssueRef' }] },
    { code: '// 暂时跳过远端探测', errors: [{ messageId: 'missingIssueRef' }] },
    { code: '// TODO #TBD: placeholder waiting for the tracking issue', errors: [{ messageId: 'missingIssueRef' }] },
    { code: '/* fixme on one line\n   #12 lives on the next */', errors: [{ messageId: 'missingIssueRef' }] },
    { code: '/* #12 lives up here\n   TODO: marker line carries no ref */', errors: [{ messageId: 'missingIssueRef' }] },
  ],
});

const contractTester = new RuleTester({ languageOptions: cjs });
contractTester.run('whaleisle/ipc-channel-contract', plugin.rules['ipc-channel-contract'], {
  valid: [
    "register({ channel: 'shell:get-config', handler });",
    "registerIpc({ channel: 'shell:theme', authorize, handler });",
    "handle('shell:get-config', () => payload());",
    "register({ channel: IPC.changed, handler });",
    'register({ channel: channel, handler });',
    "const spec = { channel: 'shell:not-declared', handler };",
    "emit('ready', { channel: 'shell:get-config', nested: true });",
    "handle('not a channel', listener);",
    "obj.handle('shell:not-declared', listener);",
    "win.webContents.send('shell:not-declared', payload);",
    "ipcRenderer.invoke('shell:get-config');",
    "ipcRenderer.send('shell:native-theme', value);",
    "ipcRenderer.sendSync('dsh-welcome:locale');",
    "ipcRenderer.on('shell:theme', receive);",
    "ipcRenderer.invoke(CHANNELS.state);",
  ],
  invalid: [
    { code: "register({ channel: 'shell:not-declared', handler });", errors: [{ messageId: 'undeclaredChannel' }] },
    { code: "registerIpc({ channel: 'shell:not-declared', authorize, handler });", errors: [{ messageId: 'undeclaredChannel' }] },
    { code: "handle('shell:not-declared', (event) => work(event));", errors: [{ messageId: 'undeclaredChannel' }] },
    { code: "mount({ channel: 'dsh-platform:not-declared', handler });", errors: [{ messageId: 'undeclaredChannel' }] },
    { code: "ipcRenderer.invoke('shell:not-declared');", errors: [{ messageId: 'undeclaredChannel' }] },
    { code: "ipcRenderer.send('magpie:not-declared', arg);", errors: [{ messageId: 'undeclaredChannel' }] },
    { code: "ipcRenderer.sendSync('dsh-platform:not-declared');", errors: [{ messageId: 'undeclaredChannel' }] },
    { code: "ipcRenderer.on('shell:not-declared', receive);", errors: [{ messageId: 'undeclaredChannel' }] },
    { code: "ipcRenderer.once('shell:not-declared', receive);", errors: [{ messageId: 'undeclaredChannel' }] },
  ],
});

const confirmTester = new RuleTester({ languageOptions: page });
confirmTester.run('whaleisle/no-window-confirm', plugin.rules['no-window-confirm'], {
  valid: [
    'appConfirm({ title: "确认" });',
    'function prompt(msg) { return msg; } prompt("local");',
    'const confirm = (x) => Boolean(x); confirm(true);',
    'obj.confirm("custom");',
  ],
  invalid: [
    { code: 'window.confirm("ok?");', errors: [{ messageId: 'noNativeDialog' }] },
    { code: 'window.alert("hi");', errors: [{ messageId: 'noNativeDialog' }] },
    { code: 'globalThis.prompt("input");', errors: [{ messageId: 'noNativeDialog' }] },
    { code: 'confirm("bare");', errors: [{ messageId: 'noNativeDialog' }] },
    { code: 'alert("bare");', errors: [{ messageId: 'noNativeDialog' }] },
  ],
});

const dshHomeEnvTester = new RuleTester({ languageOptions: cjs });
dshHomeEnvTester.run('whaleisle/no-process-env-dsh-home', plugin.rules['no-process-env-dsh-home'], {
  valid: [
    'const home = process.env.DSHD_HOME;',
    'const next = { ...process.env, DSH_HOME: desktopHome };',
    'next.DSH_HOME = getDesktopDshHome();',
    'const { PATH } = process.env;',
  ],
  invalid: [
    { code: 'const x = process.env.DSH_HOME;', errors: [{ messageId: 'noProcessEnvDshHome' }] },
    { code: "process.env['DSH_HOME'] = '/tmp/a';", errors: [{ messageId: 'noProcessEnvDshHome' }] },
    { code: 'delete process.env.DSH_HOME;', errors: [{ messageId: 'noProcessEnvDshHome' }] },
    { code: "if ('DSH_HOME' in process.env) use();", errors: [{ messageId: 'noProcessEnvDshHome' }] },
    { code: 'Object.assign(process.env, { DSH_HOME: "/tmp/a" });', errors: [{ messageId: 'noProcessEnvDshHome' }] },
    { code: 'const { DSH_HOME } = process.env;', errors: [{ messageId: 'noProcessEnvDshHome' }] },
    { code: '({ DSH_HOME: alias } = process.env);', errors: [{ messageId: 'noProcessEnvDshHome' }] },
  ],
});

describe('eslint.config.mjs webPreferences security & scope guards', () => {
  const linter = new Linter({ configType: 'flat' });
  const lintFile = (code, filename) => linter.verify(code, eslintConfig, { filename });

  it('allows hardened Electron webPreferences', () => {
    const msgs = lintFile(
      'module.exports = { sandbox: true, nodeIntegration: false, contextIsolation: true, webSecurity: true };\n',
      'src/main/window-example.js',
    );
    assert.deepEqual(msgs, []);
  });

  it('rejects sandbox: false, nodeIntegration: true, contextIsolation: false, and webSecurity: false', () => {
    const cases = [
      ['module.exports = { sandbox: false };\n', /沙箱/],
      ['module.exports = { "sandbox": false };\n', /沙箱/],
      ['module.exports = { nodeIntegration: true };\n', /nodeIntegration/],
      ['module.exports = { "nodeIntegration": true };\n', /nodeIntegration/],
      ['module.exports = { contextIsolation: false };\n', /contextIsolation/],
      ['module.exports = { "contextIsolation": false };\n', /contextIsolation/],
      ['module.exports = { webSecurity: false };\n', /webSecurity/],
      ['module.exports = { "webSecurity": false };\n', /webSecurity/],
    ];
    for (const [code, pattern] of cases) {
      const msgs = lintFile(code, 'src/main/window-example.js');
      assert.equal(msgs.length, 1, `expected 1 error for: ${code}`);
      assert.equal(msgs[0].ruleId, 'no-restricted-syntax');
      assert.match(msgs[0].message, pattern);
    }
  });

  it('enforces @eslint/js recommended no-undef, no-unused-vars, and no-redeclare across checked scopes', () => {
    const scopes = [
      'src/main/example.js',
      'scripts/example.mjs',
      'mobile/web/example.js',
      'tools/example.mjs',
    ];
    for (const file of scopes) {
      const undefMsgs = lintFile('console.log(notDefinedAnywhere);\n', file);
      assert.ok(
        undefMsgs.some((m) => m.ruleId === 'no-undef'),
        `expected no-undef error in ${file}`,
      );

      const unusedMsgs = lintFile('const unusedValue = 42;\n', file);
      assert.ok(
        unusedMsgs.some((m) => m.ruleId === 'no-unused-vars'),
        `expected no-unused-vars error in ${file}`,
      );

      const redeclareMsgs = lintFile('var dup = 1;\nvar dup = 2;\nconsole.log(dup);\n', file);
      assert.ok(
        redeclareMsgs.some((m) => m.ruleId === 'no-redeclare'),
        `expected no-redeclare error in ${file}`,
      );

      const ignoredMsgs = lintFile('const _ignored = 1;\nfunction _fn(_arg) { return 0; }\n', file);
      assert.deepEqual(ignoredMsgs, [], `expected _-prefixed unused vars to be allowed in ${file}`);
    }
  });

  it('enforces no-process-env-dsh-home in src/host/** and ipc-channel-contract in src/main-launcher/** and src/preload/**', () => {
    const hostMsgs = lintFile('const h = process.env.DSH_HOME;\n', 'src/host/install-example.mjs');
    assert.ok(hostMsgs.some((m) => m.ruleId === 'whaleisle/no-process-env-dsh-home'));

    const launcherMsgs = lintFile("handle('shell:not-declared', () => {});\n", 'src/main-launcher/ipc-example.js');
    assert.ok(launcherMsgs.some((m) => m.ruleId === 'whaleisle/ipc-channel-contract'));

    const preloadMsgs = lintFile("ipcRenderer.invoke('shell:not-declared');\n", 'src/preload/example.js');
    assert.ok(preloadMsgs.some((m) => m.ruleId === 'whaleisle/ipc-channel-contract'));

    const usageRmMsgs = lintFile("fs.rmSync(destDir, { recursive: true, force: true });\n", 'src/main/usage-panel-preset.js');
    assert.ok(usageRmMsgs.some((m) => m.ruleId === 'no-restricted-syntax' && /safeRemove/.test(m.message)));

    const lstatMsgs = lintFile('try { fs.lstatSync(p); } catch { return null; }\n', 'src/main/example.js');
    assert.ok(lstatMsgs.some((m) => m.ruleId === 'whaleisle/no-silent-lstat-catch'));

    const bareErrMsgs = lintFile('assert.throws(() => run(), Error);\n', 'src/shared/example.test.js');
    assert.ok(bareErrMsgs.some((m) => m.ruleId === 'whaleisle/no-bare-error-assert'));

    const manualSenderErrMsgs = lintFile("const e = new Error('x'); e.code = 'ERR_DSH_IPC_SENDER';\n", 'src/main/example.js');
    assert.ok(manualSenderErrMsgs.some((m) => m.ruleId === 'whaleisle/no-manual-ipc-sender-error'));

    const allowedSenderErrMsgs = lintFile("const e = new Error('x'); e.code = 'ERR_DSH_IPC_SENDER';\n", 'src/main/ipc-register.js');
    assert.equal(allowedSenderErrMsgs.some((m) => m.ruleId === 'whaleisle/no-manual-ipc-sender-error'), false);

    const contractMsgs = lintFile("const row = { channel: 'shell:x', kind: 'invoke', validate: firstArg };\n", 'src/shared/ipc-contract.js');
    assert.ok(contractMsgs.some((m) => m.ruleId === 'whaleisle/no-passthrough-ipc-validator'));
  });
});

const manualSenderErrTester = new RuleTester({ languageOptions: cjs });
manualSenderErrTester.run('whaleisle/no-manual-ipc-sender-error', plugin.rules['no-manual-ipc-sender-error'], {
  valid: [
    'throw unauthorizedError();',
    "if (err.code === 'ERR_DSH_IPC_SENDER') return;",
    "const e = Object.assign(new Error('x'), { code: 'OTHER_CODE' });",
  ],
  invalid: [
    { code: "error.code = 'ERR_DSH_IPC_SENDER';", errors: [{ messageId: 'useUnauthorizedError' }] },
    { code: "Object.assign(new Error('x'), { code: 'ERR_DSH_IPC_SENDER' });", errors: [{ messageId: 'useUnauthorizedError' }] },
  ],
});

const passthroughValidatorTester = new RuleTester({ languageOptions: cjs });
passthroughValidatorTester.run('whaleisle/no-passthrough-ipc-validator', plugin.rules['no-passthrough-ipc-validator'], {
  valid: [
    "const row = { channel: 'shell:x', kind: 'invoke', errorMode: 'result', validate: requiredString };",
    "const row = { channel: 'shell:x', kind: 'send', validate: noArgs };",
    "const row = { channel: 'shell:x', kind: 'event' };",
    'const stringArg = (args) => [asString(args[0])];',
  ],
  invalid: [
    { code: 'const firstArg = (args) => [args[0]];', errors: [{ messageId: 'passthroughValidator' }, { messageId: 'passthroughValidator' }] },
    { code: 'const v = firstTwoArgs;', errors: [{ messageId: 'passthroughValidator' }] },
    { code: 'const v = firstThreeArgs;', errors: [{ messageId: 'passthroughValidator' }] },
    { code: 'const v = (args) => [args[0], args[1]];', errors: [{ messageId: 'passthroughValidator' }] },
    { code: "const row = { channel: 'shell:x', kind: 'invoke', validate: noArgs };", errors: [{ messageId: 'missingErrorMode' }] },
    { code: "const row = { channel: 'shell:x', kind: 'invoke', errorMode: 'invalid', validate: noArgs };", errors: [{ messageId: 'missingErrorMode' }] },
  ],
});

const bareErrorTester = new RuleTester({ languageOptions: cjs });
bareErrorTester.run('whaleisle/no-bare-error-assert', plugin.rules['no-bare-error-assert'], {
  valid: [
    'assert.throws(() => run(), /invalid payload/);',
    'assert.throws(() => run(), { code: "ENOENT" });',
    'assert.throws(() => run(), TypeError);',
    'assert.throws(() => run(), RangeError);',
    'assert.throws(() => run(), (err) => err.message.includes("bad"));',
    'assert.rejects(() => run(), /denied/);',
    'assert.rejects(async () => run(), { code: "EACCES" });',
  ],
  invalid: [
    { code: 'assert.throws(() => run(), Error);', errors: [{ messageId: 'bareErrorMatcher' }] },
    { code: 'assert.rejects(() => run(), Error);', errors: [{ messageId: 'bareErrorMatcher' }] },
    { code: 'assert.rejects(promise, Error, "msg");', errors: [{ messageId: 'bareErrorMatcher' }] },
  ],
});

const silentLstatTester = new RuleTester({ languageOptions: cjs });
silentLstatTester.run('whaleisle/no-silent-lstat-catch', plugin.rules['no-silent-lstat-catch'], {
  valid: [
    'try { fs.lstatSync(target); } catch (err) { if (err.code !== "ENOENT") throw err; return null; }',
    'try { return linkInfo(target); } catch { return false; }',
    'try { fs.readFileSync(target, "utf8"); } catch { return ""; }',
    'try { if (fs.lstatSync(p).isSymbolicLink() || fs.realpathSync(p) !== p) return null; } catch { return null; }',
  ],
  invalid: [
    { code: 'try { return fs.lstatSync(target); } catch { return null; }', errors: [{ messageId: 'silentLstatCatch' }] },
    { code: 'try { fs.lstatSync(target); return true; } catch { return false; }', errors: [{ messageId: 'silentLstatCatch' }] },
    { code: 'try { st = lstatSync(dir); } catch { return false; }', errors: [{ messageId: 'silentLstatCatch' }] },
  ],
});
