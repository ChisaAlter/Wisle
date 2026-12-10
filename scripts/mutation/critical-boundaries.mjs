// Deliberate policy faults for #450. Each edit must match exactly once
// (templates use LF; mutate() follows the source's line endings). A mutant
// may survive only with an `equivalent` reason explaining why no behavior
// can observe it; every other survivor fails `npm run check:mutation`.
/** @type {import('../mutation-critical.mjs').MutationModule[]} */
export const modules = [
  {
    file: 'src/main/ipc-authorization.js',
    test: 'src/main/ipc-authorization.test.js',
    mutations: [
      { id: 'destroyed-sender', before: "|| (typeof sender.isDestroyed === 'function' && sender.isDestroyed())", after: '' },
      { id: 'child-frame', before: '|| frame !== sender.mainFrame', after: '' },
      { id: 'boot-identity', before: 'sender === surfaces.boot && bootUrl(frame.url)', after: 'bootUrl(frame.url)' },
      { id: 'harness-identity', before: 'sender === surfaces.harness && harnessUrl(frame.url, surfaces.harnessOrigin)', after: 'harnessUrl(frame.url, surfaces.harnessOrigin)' },
      { id: 'launcher-identity', before: 'sender === surfaces.launcher && launcherUrl(frame.url)', after: 'launcherUrl(frame.url)' },
      { id: 'boot-url', before: 'sender === surfaces.boot && bootUrl(frame.url)', after: 'sender === surfaces.boot' },
      { id: 'harness-origin', before: 'sender === surfaces.harness && harnessUrl(frame.url, surfaces.harnessOrigin)', after: 'sender === surfaces.harness' },
      { id: 'launcher-url', before: 'sender === surfaces.launcher && launcherUrl(frame.url)', after: 'sender === surfaces.launcher' },
      { id: 'role-allowlist', before: '!isRoleAllowed(allowedRoles, role)', after: '!role' },
      { id: 'unknown-sender', before: '\n  return null;\n}', after: '\n  return IPC_ROLES.HARNESS;\n}' },
    ],
  },
  {
    file: 'src/main/workspace-authority.js',
    test: 'src/main/workspace-authority.test.js',
    mutations: [
      { id: 'directory-only', before: 'if (!fs.statSync(resolved).isDirectory()) return null;', after: 'fs.statSync(resolved);' },
      { id: 'cwd-realpath', before: 'real = logicalRealpathSync(resolved);', after: 'real = resolved;', occurrence: 0 },
      { id: 'cwd-containment', before: 'if (!containedIn(root, real)) continue;', after: 'if (false) continue;' },
      { id: 'cwd-git-metadata', before: 'if (hasGitMetadataTarget(real)) return null;', after: '' },
      { id: 'relative-traversal', before: 'if (escapesBase(fromBase)) return null;', after: '',
        equivalent: 'defense in depth: the realpath walk (workspace-authority.js resolveInsidePair) refuses every escaping target via containedIn(base, nodeReal)' },
      { id: 'spelled-git-directory', before: 'if (hasGitDirSegment(fromBase)) return null;', after: '' },
      { id: 'target-containment', before: 'if (!containedIn(base, nodeReal)) return null;', after: '' },
      { id: 'target-git-metadata', before: 'if (hasGitDirSegment(path.relative(base, nodeReal)) || hasGitMetadataTarget(nodeReal)) return null;', after: '' },
      { id: 'dangling-link', before: 'if (!isAbsentNode(node)) return null;', after: '' },
      { id: 'registered-risky-root', before: 'return !isFilesystemRoot(real) && !isHighRiskWorkspaceRoot(real, anchors);', after: 'return !isFilesystemRoot(real);' },
    ],
  },
  {
    file: 'src/main/local-url.js',
    test: 'src/main/local-url.test.js',
    mutations: [
      { id: 'loopback-protocol', before: "if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;", after: '' },
      { id: 'loopback-userinfo', before: "if (parsed.username !== '' || parsed.password !== '') return false;", after: '' },
      { id: 'loopback-host', before: 'return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());', after: 'return true;' },
      { id: 'exact-origin', before: 'new URL(String(raw)).origin === new URL(String(expected)).origin', after: 'new URL(String(raw)).hostname === new URL(String(expected)).hostname' },
      { id: 'expected-loopback', before: '!isLoopbackHttpUrl(raw) || !isLoopbackHttpUrl(expected)', after: '!isLoopbackHttpUrl(raw)' },
      { id: 'rewrite-wildcard', before: "parsed.hostname = '127.0.0.1';", after: "parsed.hostname = '0.0.0.0';" },
      { id: 'external-scheme', before: "return parsed.protocol === 'http:' || parsed.protocol === 'https:';", after: 'return true;' },
      { id: 'packaged-full-path', before: 'return sameFilePath(candidate, packagedRendererPath(relativeFromRenderer, options.resolvePath));', after: 'return true;' },
      { id: 'same-document-only', before: "return typeof nextUrl === 'string' && nextUrl === currentUrl;", after: "return typeof nextUrl === 'string';" },
      { id: 'redirect-policy', before: 'return allowUrl(nextUrl);', after: 'return true;' },
    ],
  },
];
