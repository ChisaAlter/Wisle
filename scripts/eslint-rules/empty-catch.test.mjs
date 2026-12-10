import { describe, it } from 'node:test';
import path from 'node:path';
import { RuleTester } from 'eslint';
import { noEmptyPromiseCatch } from './empty-catch.mjs';
import baselineData from '../empty-catch-baseline.json' with { type: 'json' };

RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester();
const sampleBaselinedPromiseFile = Object.keys(baselineData.promiseCatch)[0];
const sampleBaselinedPromiseCount = baselineData.promiseCatch[sampleBaselinedPromiseFile];
const sampleBaselinedTryFile = Object.keys(baselineData.tryCatch)[0];
const sampleBaselinedTryCount = baselineData.tryCatch[sampleBaselinedTryFile];

tester.run('no-empty-promise-catch', noEmptyPromiseCatch, {
  valid: [
    'work.catch(error => log.debug("expected", error));',
    'work.catch(error => ignoreExpectedError("scope", "benign race", error));',
    'work.catch(onFailure);',
    'work.finally(() => {});',
    'try { work(); } catch (error) { ignoreExpectedError("scope", "optional", error); }',
    ...(sampleBaselinedPromiseFile ? [{
      filename: path.resolve(process.cwd(), sampleBaselinedPromiseFile),
      code: Array.from(
        { length: sampleBaselinedPromiseCount },
        () => 'work.catch(() => { /* The original promise is returned to its caller; this only releases its tracking entry. */ });',
      ).join('\n'),
    }] : []),
    ...(sampleBaselinedTryFile ? [{
      filename: path.resolve(process.cwd(), sampleBaselinedTryFile),
      code: Array.from(
        { length: sampleBaselinedTryCount },
        () => 'try { work(); } catch { /* legacy ignored error */ }',
      ).join('\n'),
    }] : []),
  ],
  invalid: [
    { code: 'work.catch(() => {});', errors: [{ messageId: 'unexplained' }] },
    { code: 'work?.catch?.(function(error) {});', errors: [{ messageId: 'unexplained' }] },
    { code: "work['catch'](() => { /* ignore */ });", errors: [{ messageId: 'unexplained' }] },
    {
      code: 'work.catch(() => { /* New comment-only promise catch without debug logging must be rejected. */ });',
      errors: [{ messageId: 'commentOnlyPromiseCatch' }],
    },
    {
      code: 'try { work(); } catch { /* New comment-only try/catch without debug logging must be rejected. */ }',
      errors: [{ messageId: 'commentOnlyTryCatch' }],
    },
    ...(sampleBaselinedPromiseFile ? [{
      filename: path.resolve(process.cwd(), sampleBaselinedPromiseFile),
      code: Array.from(
        { length: sampleBaselinedPromiseCount + 1 },
        () => 'work.catch(() => { /* The original promise is returned to its caller; this only releases its tracking entry. */ });',
      ).join('\n'),
      errors: [{ messageId: 'commentOnlyPromiseCatch' }],
    }] : []),
    ...(sampleBaselinedTryFile ? [{
      filename: path.resolve(process.cwd(), sampleBaselinedTryFile),
      code: Array.from(
        { length: sampleBaselinedTryCount + 1 },
        () => 'try { work(); } catch { /* legacy ignored error */ }',
      ).join('\n'),
      errors: [{ messageId: 'commentOnlyTryCatch' }],
    }] : []),
  ],
});
