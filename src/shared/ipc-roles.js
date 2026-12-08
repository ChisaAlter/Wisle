'use strict';

/**
 * Top-level desktop IPC sender roles shared across the IPC contract table
 * (`src/shared/ipc-contract.js`) and main-process authorization checks.
 */
const IPC_ROLES = Object.freeze({
  BOOT: 'boot',
  HARNESS: 'harness',
  LAUNCHER: 'launcher',
});

module.exports = {
  IPC_ROLES,
};
