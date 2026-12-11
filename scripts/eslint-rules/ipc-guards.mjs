const PASSTHROUGH_VALIDATOR_NAMES = new Set(['firstArg', 'firstTwoArgs', 'firstThreeArgs']);
const VALID_IPC_ERROR_MODES = new Set(['result', 'reject', 'nullable']);

/** @param {any} node @returns {string | null} */
function memberPropertyName(node) {
  if (!node || node.type !== 'MemberExpression') return null;
  if (!node.computed && node.property?.type === 'Identifier') return node.property.name;
  if (node.computed && node.property?.type === 'Literal' && typeof node.property.value === 'string') {
    return node.property.value;
  }
  return null;
}

/** @param {any} prop @returns {string | null} */
function objectPropertyKeyName(prop) {
  if (!prop || prop.type !== 'Property') return null;
  if (!prop.computed && prop.key?.type === 'Identifier') return prop.key.name;
  if (prop.key?.type === 'Literal' && typeof prop.key.value === 'string') return prop.key.value;
  return null;
}

/** @param {any} node @returns {boolean} */
function isPassthroughArgElement(node) {
  return node?.type === 'MemberExpression'
    && node.computed === true
    && node.object?.type === 'Identifier'
    && node.property?.type === 'Literal'
    && typeof node.property.value === 'number';
}

/** @param {any} node @returns {boolean} */
function isPurePassthroughValidator(node) {
  if (!node || (node.type !== 'ArrowFunctionExpression' && node.type !== 'FunctionExpression')) {
    return false;
  }
  const param = node.params[0];
  if (!param || param.type !== 'Identifier') return false;
  const returned = node.body?.type === 'ArrayExpression'
    ? node.body
    : node.body?.type === 'BlockStatement' && node.body.body.length === 1
      && node.body.body[0].type === 'ReturnStatement'
      ? node.body.body[0].argument
      : null;
  if (!returned || returned.type !== 'ArrayExpression' || returned.elements.length === 0) {
    return false;
  }
  return returned.elements.every(
    /** @param {any} el */
    (el) => isPassthroughArgElement(el) && el.object.name === param.name,
  );
}

/** @type {import('eslint').Rule.RuleModule} */
export const noManualIpcSenderError = {
  meta: {
    type: 'problem',
    docs: {
      description: 'disallow manual ERR_DSH_IPC_SENDER error construction outside ipc-register.js and ipc-authorization.js',
    },
    schema: [],
    messages: {
      useUnauthorizedError:
        '禁止手写 ERR_DSH_IPC_SENDER 错误对象；请复用 src/main/ipc-register.js 导出的 unauthorizedError()。',
    },
  },
  /** @param {any} context */
  create(context) {
    return {
      /** @param {any} node */
      AssignmentExpression(node) {
        if (node.left?.type === 'MemberExpression'
          && memberPropertyName(node.left) === 'code'
          && node.right?.type === 'Literal'
          && node.right.value === 'ERR_DSH_IPC_SENDER') {
          context.report({ node, messageId: 'useUnauthorizedError' });
        }
      },
      /** @param {any} node */
      Property(node) {
        if (objectPropertyKeyName(node) === 'code'
          && node.value?.type === 'Literal'
          && node.value.value === 'ERR_DSH_IPC_SENDER') {
          context.report({ node, messageId: 'useUnauthorizedError' });
        }
      },
    };
  },
};

/** @type {import('eslint').Rule.RuleModule} */
export const noPassthroughIpcValidator = {
  meta: {
    type: 'problem',
    docs: {
      description: 'disallow pass-through IPC validators and require errorMode on invoke contract rows',
    },
    schema: [],
    messages: {
      passthroughValidator:
        '禁止在 IPC 契约中使用透传校验器（firstArg / firstTwoArgs / firstThreeArgs 或未检查类型的 (args) => [args[i]]）；请改用 src/shared/ipc-validators.js 中的类型校验器。',
      missingErrorMode:
        'IPC invoke 契约条目必须显式声明 errorMode（\'result\' | \'reject\' | \'nullable\'）。',
    },
  },
  /** @param {any} context */
  create(context) {
    return {
      /** @param {any} node */
      Identifier(node) {
        if (PASSTHROUGH_VALIDATOR_NAMES.has(node.name)) {
          context.report({ node, messageId: 'passthroughValidator' });
        }
      },
      /** @param {any} node */
      ArrowFunctionExpression(node) {
        if (isPurePassthroughValidator(node)) {
          context.report({ node, messageId: 'passthroughValidator' });
        }
      },
      /** @param {any} node */
      FunctionExpression(node) {
        if (isPurePassthroughValidator(node)) {
          context.report({ node, messageId: 'passthroughValidator' });
        }
      },
      /** @param {any} node */
      ObjectExpression(node) {
        let isInvoke = false;
        let hasChannel = false;
        let hasValidErrorMode = false;
        for (const prop of node.properties) {
          const key = objectPropertyKeyName(prop);
          if (key === 'channel' && prop.value?.type === 'Literal' && typeof prop.value.value === 'string') {
            hasChannel = true;
          } else if (key === 'kind' && prop.value?.type === 'Literal' && prop.value.value === 'invoke') {
            isInvoke = true;
          } else if (key === 'errorMode' && prop.value?.type === 'Literal' && VALID_IPC_ERROR_MODES.has(prop.value.value)) {
            hasValidErrorMode = true;
          }
        }
        if (hasChannel && isInvoke && !hasValidErrorMode) {
          context.report({ node, messageId: 'missingErrorMode' });
        }
      },
    };
  },
};
