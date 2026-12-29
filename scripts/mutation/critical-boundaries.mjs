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
      { id: 'registered-risky-root', before: 'return !isFilesystemRoot(real) && !isHighRiskWorkspaceRoot(real, anchors) ? [raw] : [];', after: 'return !isFilesystemRoot(real) ? [raw] : [];' },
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
  {
    file: 'src/main/guest-network-policy.js',
    test: 'src/main/guest-network-policy.test.js',
    mutations: [
      { id: 'localhost-subdomain', before: "if (raw === 'localhost' || raw.endsWith('.localhost')) return true;", after: "if (raw === 'localhost') return true;" },
      { id: 'unspecified-and-ipv6-loopback', before: "if (raw === '0.0.0.0' || raw === '::1' || raw === '::') return true;", after: "if (raw === '::1') return true;" },
      { id: 'ipv4-loopback-range', before: 'return IPV4_LOOPBACK_RE.test(raw) || IPV6_MAPPED_LOOPBACK_RE.test(raw);', after: "return raw === '127.0.0.1' || IPV6_MAPPED_LOOPBACK_RE.test(raw);" },
      { id: 'ipv4-mapped-loopback', before: 'return IPV4_LOOPBACK_RE.test(raw) || IPV6_MAPPED_LOOPBACK_RE.test(raw);', after: 'return IPV4_LOOPBACK_RE.test(raw);' },
      { id: 'default-http-port', before: "if (parsed.protocol === 'http:' || parsed.protocol === 'ws:') return '80';", after: "if (parsed.protocol === 'ws:') return '80';" },
      { id: 'default-https-port', before: "if (parsed.protocol === 'https:' || parsed.protocol === 'wss:') return '443';", after: "if (parsed.protocol === 'wss:') return '443';" },
      { id: 'port-check', before: 'if (effectivePort(url) !== effectivePort(host)) return false;', after: '' },
      { id: 'loopback-both-sides', before: 'return left === right || (isLoopbackHost(left) && isLoopbackHost(right));', after: 'return left === right || (isLoopbackHost(left) || isLoopbackHost(right));' },
      { id: 'loopback-alias-match', before: 'return left === right || (isLoopbackHost(left) && isLoopbackHost(right));', after: 'return left === right;' },
      { id: 'caller-blocked-origins', before: '...(Array.isArray(options?.blockedOrigins) ? options.blockedOrigins : []),', after: '' },
      { id: 'harness-origin-option', before: 'if (origin) origins.push(origin);', after: '' },
    ],
  },
  {
    file: 'src/main/qa-gate.js',
    test: 'src/main/qa-gate.test.js',
    mutations: [
      { id: 'packaged-bypass', before: 'if (!isPackaged) {\n    return true;\n  }', after: 'return true;' },
      { id: 'source-allowed', before: 'if (!isPackaged) {\n    return true;\n  }', after: 'if (!isPackaged) {\n    return false;\n  }' },
      { id: 'packaged-strict-allow', before: "return env.DSHD_ALLOW_PACKAGED_QA === '1';", after: 'return Boolean(env.DSHD_ALLOW_PACKAGED_QA);' },
      { id: 'flag-strict-one', before: "if (env[name] !== '1') {\n    return false;\n  }", after: 'if (!env[name]) {\n    return false;\n  }' },
      { id: 'flag-packaged-gate', before: 'return qaDriversAllowed({ isPackaged, env });', after: 'return true;' },
      { id: 'remote-valid-values', before: "if (raw !== '1' && raw !== 'cold') {\n    return null;\n  }", after: 'if (!raw) {\n    return null;\n  }' },
      { id: 'remote-packaged-gate', before: 'if (!qaDriversAllowed({ isPackaged, env })) {\n    return null;\n  }', after: '' },
      { id: 'remote-mode-cold', before: "return raw === 'cold' ? 'cold' : 'full';", after: "return 'full';" },
      { id: 'remote-mode-full', before: "return raw === 'cold' ? 'cold' : 'full';", after: "return 'cold';" },
    ],
  },
];
