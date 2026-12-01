import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import ts from 'typescript';

// Development-only source oracle. Execute selected functions in fixtures,
// never the native entrypoint. Pin the reviewed target before parsing it.
// Desktop 4.1.2 reviewed on 1 December 2026; semantic scope and limits are in
// the component case. Fixtures execute behavior rather than accepting a digest alone.
export function nativeReference() {
  const source = readFileSync(process.env.ZCODE_NATIVE_REFERENCE_SOURCE ?? '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs', 'utf8');
  assert.equal(createHash('sha256').update(source).digest('hex'), '4d21a0e0fce9d961c80de5f11045cf56d7ccc890aae76f513f3437901e284b1d');
  const ast = ts.createSourceFile('native.js', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const functions = new Map();
  function visit(n) {
    if (ts.isFunctionDeclaration(n) && n.name) functions.set(n.name.text, source.slice(n.getStart(ast), n.end));
    ts.forEachChild(n, visit);
  }
  visit(ast);
  return {source, fn(name) { assert.ok(functions.has(name), name); return functions.get(name); }};
}
