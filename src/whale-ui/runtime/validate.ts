import { createParser, createStore, evaluateRoot, type OpenUIError, type EvaluationContext } from '../language/index.ts';
import { genuiSchema } from './genui-adapter.tsx';
import { specialized } from './genui-definitions.ts';
import { unifiedLibrary } from './guide.ts';
import { compileGenuiDocument, validateSpecializedNodes } from './validate-genui.ts';
import type { SourceLanguage } from '../viewer/protocol.ts';

const MAX_SIGNATURE_HINTS = 3;
const schema = unifiedLibrary.toJSONSchema();
const parser = createParser(schema, 'Col');
const functions = Object.fromEntries(Object.entries(schema.functions ?? {}).map(([name, declaration]) => [name, { ...declaration, fn: unifiedLibrary.functions[name]!.fn }]));

function formatSpecializedSignature(name: string, type: string): string | undefined {
  const entry = genuiSchema[type];
  if (!entry) return undefined;
  const fields = Object.entries(entry.fields)
    .filter(([field]) => field !== 'type' && field !== 'span')
    .map(([field, fieldType]) => `${field}${entry.required.includes(field) ? '' : '?'}:${entry.enums[field] ? entry.enums[field].join('|') : fieldType}`)
    .join(', ');
  return `${name}(options: {${fields}})`;
}

function buildSignatureCatalog(): { signatures: Map<string, string>; byLower: Map<string, string>; names: string[] } {
  const signatures = new Map<string, string>();
  const byLower = new Map<string, string>();
  const spec = unifiedLibrary.toSpec();
  for (const [name, info] of Object.entries(spec.components)) {
    signatures.set(name, info.signature);
    byLower.set(name.toLowerCase(), name);
  }
  for (const [name, type] of specialized) {
    const detailed = formatSpecializedSignature(name, type);
    if (detailed) signatures.set(name, detailed);
    byLower.set(name.toLowerCase(), name);
    byLower.set(type.toLowerCase(), name);
  }
  return { signatures, byLower, names: [...signatures.keys()] };
}

const catalog = buildSignatureCatalog();

function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const val = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
      curr.push(val);
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > max) return max + 1;
    prev = curr;
  }
  return prev[b.length]!;
}

function closestComponent(token: string): string | undefined {
  const lower = token.toLowerCase();
  const exact = catalog.byLower.get(lower);
  if (exact) return exact;
  if (lower.length < 3) return undefined;
  let best: string | undefined;
  let bestDist = 3;
  for (const name of catalog.names) {
    const dist = editDistance(lower, name.toLowerCase(), 2);
    if (dist < bestDist) { bestDist = dist; best = name; }
  }
  return best;
}

type ErrorLike = { path?: string; message: string };

function buildSignatureHints(errors: readonly string[], rawErrors: readonly ErrorLike[]): string[] {
  if (errors.length === 0) return [];
  const matched = new Set<string>();
  const addMatch = (name: string | undefined) => {
    if (name && catalog.signatures.has(name) && matched.size < MAX_SIGNATURE_HINTS) matched.add(name);
  };
  const scanText = (text: string) => {
    const unknownMatch = /unknown component(?:\s+name)?[:\s"'`]+([A-Za-z][A-Za-z0-9_-]*)/i.exec(text);
    if (unknownMatch?.[1]) addMatch(closestComponent(unknownMatch[1]));
    for (const tokenMatch of text.matchAll(/\b([A-Za-z][A-Za-z0-9_-]*)\b/g)) {
      const token = tokenMatch[1]!;
      if (catalog.signatures.has(token)) addMatch(token);
      else if (token.includes('-') || catalog.byLower.has(token.toLowerCase())) {
        const canonical = catalog.byLower.get(token.toLowerCase());
        // Avoid noisy matches on ordinary English words like "text", "link", "list", "code", "image", "line", "path" unless clearly component-scoped.
        if (canonical && (token[0] === token[0]!.toUpperCase() || /^(?:echart|mermaid|scene3d|file-tree|keyvalue|plot|diagram|quiz|tabs|accordion|genui)$/i.test(token))) {
          addMatch(canonical);
        }
      }
      if (matched.size >= MAX_SIGNATURE_HINTS) return;
    }
  };
  for (const err of rawErrors) {
    if (err.path) scanText(err.path);
    scanText(err.message);
    if (matched.size >= MAX_SIGNATURE_HINTS) break;
  }
  for (const msg of errors) {
    if (matched.size >= MAX_SIGNATURE_HINTS) break;
    scanText(msg);
  }
  return [...matched].map(name => `Hint: ${catalog.signatures.get(name)!}`);
}

/** Parse and evaluate complete programs against the same registry and budgets as the viewer. */
export function validateWhaleDocument(program: string, language: SourceLanguage) {
  const compiled = compileGenuiDocument(program, language);
  const parsed = parser.parse(compiled.program);
  const rawErrors: ErrorLike[] = parsed.meta.errors.filter(error => error.severity !== 'warning');
  const errors = [...compiled.errors, ...rawErrors.map(error => error.message)];
  if (parsed.meta.incomplete) errors.push('The program is incomplete.');
  if (parsed.meta.unresolved.length) errors.push(`Undefined references: ${parsed.meta.unresolved.join(', ')}.`);
  if (!parsed.root && !parsed.rootExpression) errors.push('The program has no renderable root.');
  if (parsed.queryStatements.length || parsed.mutationStatements.length) errors.push('This interface has no business-tool provider. Obtain data using the conversation tools first.');
  if (!errors.length) {
    const store = createStore();
    try {
      store.initialize(parsed.stateDeclarations, {});
      const runtime: OpenUIError[] = [];
      const context: EvaluationContext = { getState: store.get, resolveRef: () => null, functions, actions: schema.actions };
      const evaluated = evaluateRoot(parsed, { ctx: context, library: unifiedLibrary, store, errors: runtime });
      const runtimeFailures = runtime.filter(error => error.severity !== 'warning');
      rawErrors.push(...runtimeFailures);
      errors.push(...runtimeFailures.map(error => error.message));
      if (!evaluated) errors.push('The program has no renderable root.');
      else errors.push(...validateSpecializedNodes(evaluated));
    } catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
    finally { store.dispose(); }
  }
  const hints = buildSignatureHints(errors, rawErrors);
  if (hints.length) errors.push(...hints);
  return { complete: errors.length === 0, errors };
}
