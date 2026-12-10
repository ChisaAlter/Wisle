// Enforce non-silent error handling for both Promise .catch() callbacks and
// comment-only try/catch blocks. Existing legacy comment-only sites are tracked
// per-file in scripts/empty-catch-baseline.json as a ratchet so no new silent
// catch handlers can be added without debug logging or ignoreExpectedError().
import { relative } from 'node:path';
import baselineData from '../empty-catch-baseline.json' with { type: 'json' };

const baseline = /** @type {{ tryCatch: Record<string, number>, promiseCatch: Record<string, number> }} */ (baselineData);

/** @type {import('eslint').Rule.RuleModule} */
export const noEmptyPromiseCatch = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      unexplained: '不要静默吞掉 Promise 错误：向调用方返回失败、使用共享 logger.debug/ignoreExpectedError，或显式处理异常。',
      commentOnlyPromiseCatch: '禁止新增仅写注释的 Promise .catch() 静默处理（存量上限 {{max}}，当前第 {{actual}} 处）：请改用 logger.debug(...) 或 ignoreExpectedError(scope, reason, error)。',
      commentOnlyTryCatch: '禁止新增仅写注释的空 catch 块（存量上限 {{max}}，当前第 {{actual}} 处）：请改用 logger.debug(...) 或 ignoreExpectedError(scope, reason, error)。',
    },
  },
  create(context) {
    const file = relative(process.cwd(), context.filename).replaceAll('\\', '/');
    const tryLimit = baseline.tryCatch[file] ?? 0;
    const promiseLimit = baseline.promiseCatch[file] ?? 0;
    let seenTryCatch = 0;
    let seenPromiseCatch = 0;

    return {
      CatchClause(node) {
        if (node.body.body.length !== 0) return;
        // Truly empty catch {} without comments is already reported by core no-empty.
        if (context.sourceCode.getCommentsInside(node.body).length === 0) return;
        seenTryCatch += 1;
        if (seenTryCatch <= tryLimit) return;
        context.report({
          node,
          messageId: 'commentOnlyTryCatch',
          data: { max: String(tryLimit), actual: String(seenTryCatch) },
        });
      },
      CallExpression(node) {
        const callee = node.callee;
        if (callee.type !== 'MemberExpression') return;
        if (callee.computed) {
          if (callee.property.type !== 'Literal' || callee.property.value !== 'catch') return;
        } else if (callee.property.type !== 'Identifier' || callee.property.name !== 'catch') return;
        const handler = node.arguments[0];
        if (!handler || (handler.type !== 'ArrowFunctionExpression' && handler.type !== 'FunctionExpression')) return;
        const body = handler.body;
        if (body.type !== 'BlockStatement' || body.body.length !== 0) return;
        const hasExplanationComment = context.sourceCode
          .getCommentsInside(body)
          .some((comment) => comment.value.trim().length >= 12);
        if (!hasExplanationComment) {
          context.report({ node: handler, messageId: 'unexplained' });
          return;
        }
        seenPromiseCatch += 1;
        if (seenPromiseCatch <= promiseLimit) return;
        context.report({
          node: handler,
          messageId: 'commentOnlyPromiseCatch',
          data: { max: String(promiseLimit), actual: String(seenPromiseCatch) },
        });
      },
    };
  },
};
