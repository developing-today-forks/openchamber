import { describe, expect, test } from 'bun:test';

import { draftWorkflowArgs, readWorkflowArgs, workflowArgsSpecSchema } from './args';

describe('workflow argument reserved names (#3381)', () => {
  test('spec parsing preserves a __proto__ string argument through draft and read', () => {
    const spec = workflowArgsSpecSchema.parse(JSON.parse('{"__proto__":{"type":"string","required":true},"name":{"type":"string"}}'));
    expect(Object.hasOwn(spec, '__proto__')).toBe(true);

    const draft = draftWorkflowArgs(spec, JSON.parse('{"__proto__":"kept","name":"n"}'));
    expect(Object.hasOwn(draft.text, '__proto__')).toBe(true);
    expect(draft.text['__proto__']).toBe('kept');

    const result = readWorkflowArgs(spec, draft);
    expect(result.problem).toBeNull();
    expect(result.args && Object.hasOwn(result.args, '__proto__')).toBe(true);
    expect(result.args?.['__proto__']).toBe('kept');
    expect(JSON.stringify(result.args)).toContain('"__proto__":"kept"');
  });

  test('a __proto__ boolean argument round-trips as a flag', () => {
    const spec = workflowArgsSpecSchema.parse(JSON.parse('{"__proto__":{"type":"boolean"}}'));
    const draft = draftWorkflowArgs(spec, JSON.parse('{"__proto__":true}'));
    expect(Object.hasOwn(draft.flags, '__proto__')).toBe(true);
    expect(draft.flags['__proto__']).toBe(true);

    const result = readWorkflowArgs(spec, draft);
    expect(result.args?.['__proto__']).toBe(true);
  });

  test('a missing required __proto__ argument is reported, not silently dropped', () => {
    const spec = workflowArgsSpecSchema.parse(JSON.parse('{"__proto__":{"type":"string","required":true}}'));
    const result = readWorkflowArgs(spec, draftWorkflowArgs(spec));
    expect(result.args).toBeNull();
    expect(result.problem).toEqual({ name: '__proto__', kind: 'required' });
  });

  test('malformed __proto__ spec entries are still rejected', () => {
    expect(workflowArgsSpecSchema.safeParse(JSON.parse('{"__proto__":{"type":"nope"}}')).success).toBe(false);
  });
});
