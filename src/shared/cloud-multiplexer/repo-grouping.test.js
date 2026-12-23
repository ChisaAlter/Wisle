'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  extractGitRemoteUrlFromConfigText,
  normalizeGitRemoteUrl,
} = require('./repo-grouping.js');

test('normalizeGitRemoteUrl canonicalizes SSH, HTTPS, ssh://, credentials, ports, and trailing suffixes', () => {
  assert.equal(normalizeGitRemoteUrl('git@github.com:Owner/Repo.git'), 'github.com/owner/repo');
  assert.equal(normalizeGitRemoteUrl('https://github.com/Owner/Repo.git'), 'github.com/owner/repo');
  assert.equal(normalizeGitRemoteUrl('ssh://git@github.com/Owner/Repo'), 'github.com/owner/repo');
  assert.equal(normalizeGitRemoteUrl('https://oauth2:ghp_secret@github.com/Owner/Repo.git/'), 'github.com/owner/repo');
  assert.equal(normalizeGitRemoteUrl('ssh://git@github.com:22/Owner/Repo.GIT'), 'github.com/owner/repo');
  assert.equal(normalizeGitRemoteUrl('https://github.com:443/Owner/Repo/'), 'github.com/owner/repo');
  assert.equal(normalizeGitRemoteUrl('http://git.internal:8080/Team/SubGroup/App.git'), 'git.internal:8080/team/subgroup/app');
  assert.equal(normalizeGitRemoteUrl('git@gitlab.com:Group/SubGroup/Project.git'), 'gitlab.com/group/subgroup/project');
  assert.equal(normalizeGitRemoteUrl('git+https://github.com/Owner/Repo.git?ref=main'), 'github.com/owner/repo');

  // Rejects local filesystem paths and invalid/empty inputs.
  assert.equal(normalizeGitRemoteUrl('C:\\AI\\Deepseek-Harness-Desktop'), '');
  assert.equal(normalizeGitRemoteUrl('C:/AI/Deepseek-Harness-Desktop'), '');
  assert.equal(normalizeGitRemoteUrl('/Users/alice/projects/wisle'), '');
  assert.equal(normalizeGitRemoteUrl('file:///tmp/bare.git'), '');
  assert.equal(normalizeGitRemoteUrl(''), '');
  assert.equal(normalizeGitRemoteUrl(null), '');
  assert.equal(normalizeGitRemoteUrl('not a url with spaces'), '');
});

test('extractGitRemoteUrlFromConfigText prefers origin remote and falls back to first remote', () => {
  const withOrigin = `
[core]
\trepositoryformatversion = 0
[remote "upstream"]
\turl = https://github.com/Upstream/App.git
[remote "origin"]
\turl = git@github.com:MyOrg/App.git # inline comment
\tfetch = +refs/heads/*:refs/remotes/origin/*
`;
  assert.equal(extractGitRemoteUrlFromConfigText(withOrigin), 'git@github.com:MyOrg/App.git');
  assert.equal(normalizeGitRemoteUrl(extractGitRemoteUrlFromConfigText(withOrigin)), 'github.com/myorg/app');

  const withoutOrigin = `
[remote "gitlab"]
\turl = "https://gitlab.example.com/Team/Repo.git"
`;
  assert.equal(extractGitRemoteUrlFromConfigText(withoutOrigin), 'https://gitlab.example.com/Team/Repo.git');
  assert.equal(extractGitRemoteUrlFromConfigText('[core]\n\tbare = false\n'), '');
});
