// Child process: run the REAL importer (importSessions -> copyDirAtomic ->
// replaceDirJournaled -> commitStagedDir) and crash at a chosen transaction
// checkpoint. Crash knobs:
//   crashAfterRenames — exit after the Nth fs.promises.rename
//     (1=dest->bak, 2=tmp->dest): models a crash mid directory swap.
//   crashAfterJournal — exit after a transaction journal reaches the named
//     state ('staging', 'staged', 'replacing', 'committed').
//   configPoint — config transaction crash point ('staging', 'partial', 'committed').
//   crashMidCopy — exit after copying a file into staging ('session' or 'attachments').
// Leaves journal + staged tmp/bak on disk exactly as a mid-transaction
// crash would. Parent recovers in a separate process.
const fs = require('fs');
const path = require('path');

const [ , , sourceHome, destHome, userDataDir, crashAfterRenames, crashAfterJournal ] = process.argv;
const renameLimit = Number(crashAfterRenames || '0');
const journalState = crashAfterJournal && crashAfterJournal !== '0' ? crashAfterJournal : '';
const configPoint = process.argv[7] || '';
const crashMidCopy = process.argv[8] || '';

// Exercise the real synchronous publication path, not an artificial journal.
if (configPoint) {
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    rename(from, to);
    if (configPoint === 'partial' && to === path.join(destHome, 'settings.yaml')) process.exit(9);
    if (to === path.join(userDataDir, 'import-journal.json')) {
      const { configTxn } = JSON.parse(fs.readFileSync(to, 'utf8'));
      if (configTxn?.phase === configPoint) process.exit(9);
    }
  };
}

if (journalState) {
  const realRenameSync = fs.renameSync.bind(fs);
  fs.renameSync = (a, b) => {
    const out = realRenameSync(a, b);
    // Match only transaction-journal writes by recorded state name.
    if (String(b).includes('.import-txn-')) {
      const parsed = JSON.parse(fs.readFileSync(b, 'utf8'));
      if (parsed && parsed.state === journalState) process.exit(9);
    }
    return out;
  };
}
if (renameLimit > 0) {
  const realRename = fs.promises.rename.bind(fs.promises);
  let renames = 0;
  fs.promises.rename = async (a, b) => {
    const out = await realRename(a, b);
    renames += 1;
    if (renames >= renameLimit) process.exit(9);
    return out;
  };
}
if (crashMidCopy === 'txn-tmp') {
  const realRenameSync = fs.renameSync.bind(fs);
  fs.renameSync = (from, to) => {
    if (String(to).includes('.import-txn-') && String(from).endsWith('.tmp')) {
      process.exit(9);
    }
    return realRenameSync(from, to);
  };
}
if (crashMidCopy === 'session' || crashMidCopy === 'attachments') {
  const realCopyFile = fs.promises.copyFile.bind(fs.promises);
  const needle = crashMidCopy === 'attachments' ? 'attachments.import-tmp-' : 'sess-a.import-tmp-';
  fs.promises.copyFile = async (src, dst, ...rest) => {
    const out = await realCopyFile(src, dst, ...rest);
    if (String(dst).includes(needle)) process.exit(9);
    return out;
  };
}

const { setDesktopDshHome } = require('../../shared/dsh-home');
setDesktopDshHome(destHome);
const { importSessions, runImport } = require('../data-import');

(async () => {
  try {
    const run = configPoint ? runImport : importSessions;
    const result = await run({
      selectedSettingIds: ['llm-deepseek'],
      agentsSkillsRoot: path.join(sourceHome, 'no-agent-skills'),
      sourceHome,
      destHome,
      selectedRels: ['proj/sess-a'],
      userDataDir,
      importAttachments: true,
      overwrite: true,
    });
    process.stdout.write(JSON.stringify({ exit: 'completed', ok: result.ok }));
    process.exit(result.ok ? 0 : 1);
  } catch (error) {
    process.stdout.write(JSON.stringify({ exit: 'threw', error: error.message }));
    process.exit(2);
  }
})();
