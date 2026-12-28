'use strict';

/**
 * Shared Environment Client entrypoint (`src/shared/env-client/`).
 *
 * Pure browser + Node compatible CJS barrel (zero `zod`, zero Node-only deps).
 */

const {
  FetchSseError,
  createSseParser,
  parseSseChunk,
  streamFetchSse,
  openFetchSse,
} = require('./fetch-sse');
const {
  HydrationError,
  extractCandidateModelId,
  catalogContainsModel,
  awaitHydrated,
} = require('./hydration-barrier');
const {
  EnvClientError,
  createEnvironmentRegistry,
} = require('./environment-registry');

module.exports = {
  FetchSseError,
  createSseParser,
  parseSseChunk,
  streamFetchSse,
  openFetchSse,
  HydrationError,
  extractCandidateModelId,
  catalogContainsModel,
  awaitHydrated,
  EnvClientError,
  createEnvironmentRegistry,
};
