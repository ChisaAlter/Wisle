import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createMemoryFtsAccess,
  syncDocumentToFts,
} from '../lib/bots/memory-fts.js';

function createFakeFtsDb({ failMatch = false, emptyMatch = false } = {}) {
  const meta = new Map();
  const fts = new Map();
  const calls = { matchQueries: [], likeQueries: [], inserts: 0, deletes: 0 };

  function matchesScope(row, sql, scopeParams) {
    let idx = 0;
    const checks = [];
    if (sql.includes("m.scope = 'bot' AND m.scope_id = ?")) {
      const id = scopeParams[idx++];
      checks.push(row.scope === 'bot' && row.scope_id === id);
    } else if (sql.includes("m.scope = 'bot'")) {
      checks.push(row.scope === 'bot');
    }
    if (sql.includes("m.scope = 'team' AND m.scope_id = ?")) {
      const id = scopeParams[idx++];
      checks.push(row.scope === 'team' && row.scope_id === id);
    } else if (sql.includes("m.scope = 'team'")) {
      checks.push(row.scope === 'team');
    }
    if (sql.includes("m.scope = 'project' AND m.scope_id = ?")) {
      const id = scopeParams[idx++];
      checks.push(row.scope === 'project' && row.scope_id === id);
    } else if (sql.includes("m.scope = 'project'")) {
      checks.push(row.scope === 'project');
    }
    if (checks.length === 0) return true;
    return sql.includes(' OR ') ? checks.some(Boolean) : checks.every(Boolean);
  }

  return {
    meta,
    fts,
    calls,
    exec() {},
    prepare(sql) {
    if (sql.startsWith('SELECT DISTINCT source_file FROM memory_index_meta')) {
      return {
        all: (scopeId) => [...new Set([...meta.values()].filter((r) => r.scope === 'bot' && r.scope_id === scopeId).map((r) => r.source_file))].map((source_file) => ({ source_file })),
      };
    }
    if (sql.startsWith('SELECT entry_id, line_hash FROM memory_index_meta')) {
        return {
          all: (scope, scopeId, sourceFile) => [...meta.values()]
            .filter((r) => r.scope === scope && r.scope_id === scopeId && r.source_file === sourceFile)
            .map((r) => ({ entry_id: r.entry_id, line_hash: r.line_hash })),
        };
      }
      if (sql.startsWith('DELETE FROM memory_index_meta')) {
        return { run: (entryId) => { meta.delete(entryId); calls.deletes += 1; } };
      }
      if (sql.startsWith('DELETE FROM memory_fts')) {
        return { run: (entryId) => { fts.delete(entryId); } };
      }
      if (sql.startsWith('INSERT INTO memory_index_meta')) {
        return {
          run: (entry_id, scope, scope_id, bot_id, source_file, line_hash, fact_date, updated_at) => {
            meta.set(entry_id, { entry_id, scope, scope_id, bot_id, source_file, line_hash, fact_date, updated_at });
            calls.inserts += 1;
          },
        };
      }
      if (sql.startsWith('INSERT INTO memory_fts')) {
        return {
          run: (entry_id, scope, scope_id, bot_id, source_file, fact_date, body) => {
            fts.set(entry_id, { entry_id, scope, scope_id, bot_id, source_file, fact_date, body });
          },
        };
      }
      if (sql.includes('memory_fts MATCH ?')) {
        return {
          all: (matchExpr, ...rest) => {
            calls.matchQueries.push(matchExpr);
            if (failMatch) throw new Error('fts5: syntax error');
            if (emptyMatch) return [];
            const limit = rest.at(-1);
            const scopeParams = rest.slice(0, -1);
            const tokens = [...matchExpr.matchAll(/"([^"]+)"\*/g)].map((m) => m[1].toLowerCase());
            const rows = [];
            for (const m of meta.values()) {
              const f = fts.get(m.entry_id);
              if (!f || !matchesScope(m, sql, scopeParams)) continue;
              const hay = f.body.toLowerCase();
              if (tokens.every((tok) => hay.includes(tok))) {
                rows.push({ ...m, body: f.body, rank: -2.0 });
              }
            }
            return rows.slice(0, limit);
          },
        };
      }
      if (sql.includes('f.body LIKE ?')) {
        return {
          all: (...args) => {
            const likeCount = (sql.match(/f\.body LIKE \?/g) ?? []).length;
            const likePatterns = args.slice(0, likeCount).map((p) => String(p).replace(/^%|%$/g, '').toLowerCase());
            const limit = args.at(-1);
            const scopeParams = args.slice(likeCount, -1);
            calls.likeQueries.push(likePatterns);
            const rows = [];
            for (const m of meta.values()) {
              const f = fts.get(m.entry_id);
              if (!f || !matchesScope(m, sql, scopeParams)) continue;
              const hay = f.body.toLowerCase();
              if (likePatterns.every((p) => hay.includes(p))) {
                rows.push({ ...m, body: f.body, rank: -1.0 });
              }
            }
            return rows.slice(0, limit);
          },
        };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
}

test('syncDocumentToFts handles null db, deduplication, and incremental rebuilds', () => {
  assert.deepEqual(
    syncDocumentToFts(null, { scope: 'bot', scopeId: 'b1', botId: 'b1', sourceFile: 'MEMORY.md', content: '- a', at: 1 }),
    { inserted: 0, deleted: 0, total: 0 },
  );

  const db = createFakeFtsDb();
  const initial = syncDocumentToFts(db, {
    scope: 'bot',
    scopeId: 'b1',
    botId: 'b1',
    sourceFile: 'MEMORY.md',
    content: [
      '# Heading ignored',
      '',
      '- 2026-12-01 Likes dark mode',
      '- 2026-12-01 Likes dark mode',
      '- 2026-12-02 Prefers concise logs',
    ].join('\n'),
    at: 1000,
  });
  assert.deepEqual(initial, { inserted: 2, deleted: 0, total: 2 });

  // Incremental rebuild: keep 1 unchanged, remove 1, add 1
  const rebuilt = syncDocumentToFts(db, {
    scope: 'bot',
    scopeId: 'b1',
    botId: 'b1',
    sourceFile: 'MEMORY.md',
    content: [
      '- 2026-12-01 Likes dark mode',
      '- 2026-12-05 Uses Node 22',
    ].join('\n'),
    at: 2000,
  });
  assert.deepEqual(rebuilt, { inserted: 1, deleted: 1, total: 2 });
  assert.equal(db.meta.size, 2);
});

test('createMemoryFtsAccess sanitizes queries, falls back to LIKE on malformed MATCH syntax, applies time-decay, and indexes bot/team/project memory', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-mem-fts-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const homeDir = path.join(tmpDir, 'bot-home');
  const projectDir = path.join(tmpDir, 'proj');
  fs.mkdirSync(path.join(homeDir, 'memory', 'journal'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, 'reports'), { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(homeDir, 'memory', '2026-10-10.md'), '- Release checklist alpha\n', 'utf8');
  fs.writeFileSync(path.join(homeDir, 'memory', '2026-12-09.md'), '- Release checklist alpha\n', 'utf8');
  fs.writeFileSync(path.join(homeDir, 'memory', 'journal', '2026-12.md'), '- 2026-12-08 | item #12 | done | Journal nested entry\n', 'utf8');
  fs.writeFileSync(path.join(homeDir, 'reports', 'summary.md'), '- 2026-12-09 Report nested entry\n', 'utf8');
  fs.writeFileSync(path.join(homeDir, 'memory', 'archive.md'), '- Release checklist archived\n', 'utf8');
  fs.writeFileSync(path.join(projectDir, 'PROJECT_MEMORY.md'), '- Project release guide\n', 'utf8');

  const nowMs = Date.parse('2026-12-09T00:00:00Z');
  const db = createFakeFtsDb();
  const access = createMemoryFtsAccess({
    db,
    metaRoot: tmpDir,
    readNotesRaw: () => '- Bot root notes entry\n',
    readTeamMemoryFile: () => '- Team release schedule\n',
    now: () => nowMs,
  });

  const botIdx = access.indexBotMemory({ botId: 'bot-1', homeDir });
  assert.equal(botIdx.files, 5); // NOTES.md + 2 daily + 1 journal + 1 report (archive.md skipped)
  assert.equal(botIdx.total, 5);
  access.indexTeamMemory({ groupId: 'grp-1' });
  access.indexProjectMemory({ projectId: 'proj-1', content: '- Project release guide\n' });

  // Punctuation-only query returns empty array without querying DB
  assert.deepEqual(access.searchMemory({ query: '*** ( ) : +- "' }), []);

  // Sanitized FTS5 MATCH + time-decay scoring (2026-12-09 beats 2026-10-10 ~60 days older -> ~0.5x decay)
  const hits = access.searchMemory({ botId: 'bot-1', scope: 'bot', query: 'Release: (checklist)* +alpha' });
  assert.equal(db.calls.matchQueries[0], '"Release"* "checklist"* "alpha"*');
  assert.equal(hits.length, 2);
  assert.equal(hits[0].factDate, '2026-12-09');
  assert.equal(hits[1].factDate, '2026-10-10');
  assert.ok(hits[0].decay > 0.99);
  assert.ok(hits[1].decay > 0.45 && hits[1].decay < 0.55);
  assert.ok(hits[0].score > hits[1].score);

  // Scope isolation for team and project
  const teamHits = access.searchMemory({ groupId: 'grp-1', scope: 'team', query: 'release' });
  assert.equal(teamHits.length, 1);
  assert.equal(teamHits[0].scope, 'team');

  const projHits = access.searchMemory({ projectId: 'proj-1', scope: 'project', query: 'release' });
  assert.equal(projHits.length, 1);
  assert.equal(projHits[0].scope, 'project');

  // Malformed FTS5 MATCH syntax throws -> graceful fallback to LIKE search
  const fallbackDb = createFakeFtsDb({ failMatch: true });
  syncDocumentToFts(fallbackDb, {
    scope: 'bot',
    scopeId: 'bot-1',
    botId: 'bot-1',
    sourceFile: 'MEMORY.md',
    content: '- 2026-12-09 Fallback token search works\n',
    at: nowMs,
  });
  const fallbackAccess = createMemoryFtsAccess({
    db: fallbackDb,
    metaRoot: tmpDir,
    readMemoryRaw: () => '',
    readTeamMemoryFile: () => '',
    now: () => nowMs,
  });
  const fallbackHits = fallbackAccess.searchMemory({ botId: 'bot-1', query: 'Fallback token' });
  assert.equal(fallbackDb.calls.matchQueries.length, 1);
  assert.equal(fallbackDb.calls.likeQueries.length, 1);
  assert.equal(fallbackHits.length, 1);
  assert.match(fallbackHits[0].body, /Fallback token search works/);
});
