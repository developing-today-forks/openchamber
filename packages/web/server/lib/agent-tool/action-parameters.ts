import type { ControlInput } from '../openchamber-control/contracts.js';
import { squadActions } from '../pools/actions.js';
import { SCHEDULE_PARAMETER_NAMES } from './schedule-parameters.js';

export const LINK_PARAMETER = {
  type: 'object',
  properties: {
    url: { type: 'string' },
    title: { type: 'string' },
    kind: { type: 'string', enum: ['change', 'issue'], description: 'change: pull, merge or change request. issue: task or ticket' },
    identifier: { type: 'string', description: 'Short label such as !42 or OPS-7' },
  },
  required: ['url', 'title', 'kind'],
  additionalProperties: true,
};

const project = ['projectId', 'directory'];
const session = [...project, 'sessionId'];
const dispatch = ['prompt', 'model', 'agent', 'variant', 'goal', 'goalTokenBudget', 'returnResult', 'answerNow', 'wakeOnDone'];
const checkout = ['worktree', 'branch', 'startRef', 'existingBranch', 'folder'];
const task = [...project, 'taskId', 'target'];
const target = ['ref', 'selector'];
const browser = ['tabId', 'dialog'];
const model = ['model', 'providerId', 'modelId'];
const cost = ['costInput', 'costOutput', 'costCacheRead', 'costCacheWrite'];
const setup = ['projectId', 'setupTarget'];
const toggle = ['directory', 'name', 'disabled', 'configScope'];
const gitlabAccount = ['instance', 'accountId'];

export const SECRET_RUN_FIELDS = ['program', 'args', 'reason', 'inputs', 'timeoutMs'];

export const ACTION_PARAMETER_NAMES = new Map(Object.entries({
  ...Object.fromEntries(squadActions.map(({ action }) => [action, action === 'squad.list' ? [] : ['squadId', 'squad']])),
  'squad.create': ['squad', 'wakeOnDone'],
  'squad.enqueue': ['squadId', 'squad', 'wakeOnDone'],
  'projects.list': ['target'],
  'projects.add': ['directory', 'create', 'projectLabel'],
  'projects.update': ['projectId', 'projectSettings'],
  'projects.remove': ['projectId'],
  'projects.setup': ['projectId'],
  'projects.setup.set': [...setup, 'setupWorktree', 'teardownWorktree', 'setupWorktreeWait'],
  'projects.actions.create': [...setup, 'projectAction'],
  'projects.actions.update': [...setup, 'actionId', 'projectAction'],
  'projects.actions.remove': [...setup, 'actionId'],
  'models.choices': ['limit'],
  'providers.list': project,
  'providers.toggle': ['providerId', 'disabled'],
  'models.available': [...project, 'providerId', 'enabledOnly'],
  'models.toggle': [...project, ...model, 'disabled', 'modelToggleLevel', 'configScope'],
  'models.default': [...project, 'model', 'variant', 'agent', 'writeOpenCodeDefault', 'configScope'],
  'provider.models.add': [...project, 'providerId', 'modelId', 'name', 'contextLimit', 'outputLimit', 'variants', ...cost, 'configScope'],
  'provider.models.remove': [...project, 'providerId', 'modelId', 'configScope'],
  'models.cost': [...project, ...model, ...cost, 'configScope'],
  'settings.keys': [],
  'settings.devices': [],
  'settings.get': ['surface', 'settingKey'],
  'settings.set': ['surface', 'settingKey', 'settingValue', 'settings', 'confirm'],
  'opencode.config.get': ['directory', 'configScope', 'configPath'],
  'opencode.config.set': ['directory', 'configScope', 'configPath', 'configValue', 'configDelete'],
  'opencode.reload': [],
  'openchamber.restart': [],
  'mcp.list': ['directory'],
  'mcp.toggle': [...toggle, 'policy'],
  'skills.list': ['directory'],
  'skills.toggle': [...toggle, 'autoInvoke'],
  'tools.list': ['directory'],
  'tools.toggle': ['directory', 'toolName', 'disabled', 'configScope', 'confirm'],
  'integrations.list': ['directory'],
  'github.status': [],
  'github.activate': ['accountId'],
  'github.addFromVault': ['tokenReference'],
  'github.remove': ['accountId', 'confirm'],
  'github.cli': ['disabled'],
  'gitlab.status': ['instance'],
  'gitlab.activate': gitlabAccount,
  'gitlab.addFromVault': ['instance', 'tokenReference'],
  'gitlab.remove': [...gitlabAccount, 'confirm'],
  'gitlab.cli': ['instance', 'disabled'],
  'linear.status': [],
  'linear.activate': ['workspaceId'],
  'linear.disconnect': ['confirm'],
  'linear.mapping': ['linearMapping'],
  'linear.preferences': ['sessionComments'],
  'binding.get': ['directory'],
  'binding.set': ['directory', 'bindingOperation', 'bindingIntent', 'confirm'],
  'extensions.list': [],
  'extensions.get': ['extensionId'],
  'extensions.toggle': ['extensionId', 'disabled'],
  'extensions.settings': ['extensionId', 'extensionSettings'],
  'extensions.disconnect': ['extensionId', 'confirm'],
  'environment.get': ['projectId'],
  'environment.set': ['projectId', 'environmentVariables'],
  'models.list': ['target'],
  'models.search': ['directory', 'query', 'provider', 'all', 'limit', 'offset', 'target'],
  'machines.list': [],
  'session.list': [...project, 'limit', 'cursor', 'allProjects', 'all', 'query', 'inWork', 'busy', 'mine', 'peers', 'leads', 'children', 'withStatus', 'target'],
  'session.stop': ['sessionId'],
  'session.archive': session,
  'session.unarchive': session,
  'session.rename': [...session, 'title'],
  'session.subagentPolicy': [...session, 'subagentPolicy'],
  'session.model': [...session, 'model', 'variant'],
  'session.agent': [...session, 'agent'],
  'session.goal': [...session, 'goalAction', 'objective', 'goalTokenBudget'],
  'session.retry': [...session, 'messageId'],
  'session.pin': [...session, 'messageId', 'pinned', 'pinKind', 'pinId'],
  'session.abort': session,
  'session.markDone': ['sessionId'],
  'session.track': ['sessionId'],
  'session.create': [...project, ...dispatch, ...checkout, 'title', 'setUpstream', 'pullRequest', 'ownWork', 'outcome', 'authority', 'lead', 'target', 'newWorktree', 'worktreeNameModel', 'branchOff', 'subagentPolicy'],
  'session.send': [...session, ...dispatch],
  'session.fork': [...session, ...dispatch, 'messageId'],
  'session.status': session,
  'session.messages': [...session, 'lastAssistant', 'all', 'last', 'limit', 'offset', 'role'],
  'session.moveToWorktree': [...session, ...checkout, 'carry'],
  'session.link': [...session, 'link', 'url', 'title', 'kind', 'identifier'],
  'session.unlink': [...session, 'link', 'url', 'title', 'kind', 'identifier'],
  'wait.list': [],
  'watch.start': ['watchId', 'mode', 'childIds', 'minutes', 'providerId', 'window', 'remainingPercent', 'reset'],
  'watch.list': [],
  'watch.read': ['watchId', 'cursor', 'limit'],
  'watch.stop': ['watchId', 'all'],
  'wait.start': ['source', 'args', 'waitId'],
  'wait.stop': ['waitId', 'url', 'all'],
  'work.name': ['sessionId', 'title', 'branch'],
  'lead.brief': [],
  'lead.publish': ['text'],
  'lead.board': ['item', 'judged'],
  'lead.wake': ['item', 'wakeOnDone'],
  'lead.team': [],
  'lead.decisions': ['topic', 'decision', 'reason', 'supersedes', 'before'],
  'lead.digest': ['questions', 'suggestions'],
  'file.open': ['path', 'directory'],
  'folder.list': project,
  'folder.create': [...project, 'name', 'parentId'],
  'folder.move': [...session, 'folder'],
  'schedule.list': [...project, 'target'],
  'schedule.create': SCHEDULE_PARAMETER_NAMES.filter((name) => name !== 'taskId'),
  'schedule.update': SCHEDULE_PARAMETER_NAMES,
  'schedule.get': task,
  'schedule.run': task,
  'schedule.delete': task,
  'schedule.toggle': [...task, 'disabled'],
  'browser.open': [...browser, 'url', 'viewport'],
  'browser.snapshot': [...browser, 'selector'],
  'browser.click': [...browser, ...target, 'text'],
  'browser.hover': [...browser, ...target, 'text'],
  'browser.type': [...browser, ...target, 'value', 'submit'],
  'browser.press': [...browser, ...target, 'key'],
  'browser.select': [...browser, ...target, 'label', 'value'],
  'browser.drag': [...browser, ...target, 'to', 'toSelector'],
  'browser.upload': [...browser, ...target, 'paths'],
  'browser.dialog': ['tabId', 'accept', 'value'],
  'browser.wait': [...browser, ...target, 'text', 'gone', 'timeoutMs'],
  'browser.scroll': [...browser, ...target, 'direction'],
  'browser.back': browser,
  'browser.forward': browser,
  'browser.inspect': [...browser, ...target],
  'browser.capture': [...browser, 'label', 'directory'],
  'browser.resize': [...browser, 'viewport'],
  'browser.close': browser,
  'memory.read': ['scope', 'memoryId', 'title'],
  'memory.list': ['scope'],
  'memory.save': ['scope', 'memoryId', 'title', 'body', 'type', 'sessionId'],
  'memory.delete': ['scope', 'memoryId'],
  'knowledge.list': [...project, 'kind', 'planId', 'ready'],
  'knowledge.save': [...project, 'kind', 'id', 'body', 'completed', 'planId', 'dependsOn', 'sessionId', 'expected'],
  'knowledge.delete': [...project, 'kind', 'id'],
  'knowledge.show': [...project, 'kind', 'id'],
  'notify.send': ['title', 'body', 'showWhenFocused'],
  'render.page': ['ui', 'html', 'title', 'awaitAnswer', 'answerLater', 'share'],
  'render.tierChooser': ['tiers', 'title'],
  'render.quotaFallback': ['tiers', 'currentTier', 'currentProvider', 'resetAt', 'title', 'message'],
  'image.generate': ['prompt', 'images', 'aspect', 'resolution', 'count', 'path'],
  'secret.run': SECRET_RUN_FIELDS,
  'secret.request': ['label', 'reason', 'placeholder'],
  'secret.forget': ['saved'],
  'secret.list': [],
  'usage.read': ['providerId', 'target'],
  'terminal.list': ['directory'],
  'terminal.read': ['sessionId', 'maxBytes'],
  'actions.list': [],
  'actions.run': ['name'],
  'actions.logs': ['name', 'maxBytes'],
  'actions.stop': ['name'],
  'workflow.check': ['script', 'name', 'roundPlan'],
  'workflow.run': ['script', 'name', 'args', 'roundPlan'],
  'workflow.advance': ['runId', 'args'],
  'workflow.status': ['runId'],
  'workflow.result': ['runId', 'agent'],
  'workflow.stop': ['runId'],
  'workflow.resume': ['runId'],
  'workflow.save': ['script', 'overwrite'],
  'workflow.list': [],
  'workflow.answer': ['answer'],
  'report.send': ['state', 'summary', 'waitingFor', 'waitingOn', 'minutes', 'question', 'waitOver'],
}));

const DISPATCH_ACTIONS = new Set(['session.create', 'session.send', 'session.fork']);

export const agentOnlyUsageError = (action: string, input: ControlInput) => {
  if (!action.startsWith('session.')) return null;
  if (input.wait === true || input.timeout !== undefined) {
    return action === 'session.messages'
      ? 'session.messages does not wait: it returns the current messages and sessionStatus. To get a session\'s answer when it finishes, dispatch the prompt with returnResult'
      : 'wait is not available to agents: a dispatch returns at once. Set returnResult to have the session\'s final answer delivered to you when it finishes';
  }
  if (input.lastAssistant === true && DISPATCH_ACTIONS.has(action)) {
    return 'lastAssistant belongs to session.messages. To get a dispatched session\'s answer when it finishes, set returnResult';
  }
  return null;
};

export interface ParameterSchema {
  // Absent for a value of any JSON type (settings.set settingValue, opencode.config.set configValue).
  type?: string | string[];
  description?: string;
  enum?: readonly string[];
  properties?: Record<string, ParameterSchema>;
  items?: ParameterSchema;
  required?: string[];
  additionalProperties?: boolean;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  maxLength?: number;
}

type ParameterEntry = readonly [name: string | number, value: unknown];
type ParameterGuards = Pick<typeof import('../shared/guards.js'), 'isRecord' | 'isString'>;

export const unknownParameterError = (
  input: ControlInput,
  names: readonly string[],
  schemas: Readonly<Record<string, ParameterSchema>>,
  action: string,
  guards: ParameterGuards,
  placeholderNames: readonly string[] = [],
) => {
  const fieldError = (scope: string, field: string, allowed: readonly string[]) => (
    `${scope} has no field ${JSON.stringify(field)}. ${allowed.length ? `Expected fields: ${allowed.join(', ')}.` : 'This action takes no parameters.'}`
  );

  const nestedError = ([name, value]: ParameterEntry, schema: ParameterSchema, parent = ''): string | null => {
    const path = Number.isInteger(name) ? `${parent}[${name}]` : [parent, name].filter(Boolean).join('.');
    let list = value;
    if (schema.items?.properties && guards.isString(list)) {
      try { list = JSON.parse(list); } catch { return null; }
    }
    if (Array.isArray(list) && schema.items) {
      for (const entry of list.entries()) {
        const error = nestedError(entry, schema.items, path);
        if (error) return error;
      }
    }
    if (!schema.properties || !guards.isRecord(value)) return null;
    for (const entry of Object.entries(value)) {
      const [key, child] = entry;
      if (child === undefined) continue;
      if (action === 'lead.digest' && /^questions\[\d+\]$/.test(path) && key === 'recommended') continue;
      const property = Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined;
      if (!property) {
        const expected = Object.keys(schema.properties).map((name) => schema.required?.includes(name) ? name : `${name}?`);
        return fieldError(path, key, expected);
      }
      const error = nestedError(entry, property, path);
      if (error) return error;
    }
    return null;
  };

  for (const entry of Object.entries(input)) {
    const [key, value] = entry;
    if (key === 'action' || value === undefined) continue;
    if (action === 'lead.digest' && key === 'news') continue;
    if (!names.includes(key)) {
      const placeholder = value === null || value === '' || value === false
        || (Array.isArray(value) && value.length === 0)
        || (guards.isRecord(value) && Object.keys(value).length === 0);
      if (placeholder && placeholderNames.includes(key)) continue;
      return fieldError(action, key, names);
    }
    const schema = Object.hasOwn(schemas, key) ? schemas[key] : undefined;
    if (!schema) continue;
    const error = nestedError(entry, schema);
    if (error) return error;
  }
  return null;
};
