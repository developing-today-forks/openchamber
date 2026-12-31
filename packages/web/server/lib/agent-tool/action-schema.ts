import { bareActionAliases } from '../openchamber-control/actions.js';

export const CONTROL_TOOL_DESCRIPTION = "OpenChamber projects, sessions, worktrees, model/provider discovery (models.list, models.search), and background waits (wait.start). One action per call; projectId or directory scope it, default this session's directory. "
  + "Delegate with outcome and authority. Smaller pieces go to the subagent tool. A dispatch returns at once. Use returnResult for a reply from someone else’s session. Leads read lead.board and wake once per assignment unless wakeOnDone:false. Other owners can defer reports with watch.start. "
  + "session.create puts a new session of a Git project in a new worktree unless newWorktree is false; keep that default when requested or to prevent independent edits overwriting each other. A pullRequest session always gets its own worktree, and a fork stays in its source's directory. Say when you create one. session.moveToWorktree takes this session and carry files to a new branch from the default branch (or where the user's Settings start agents' worktrees). "
  + "This tool cannot delete sessions or worktrees.";

export interface ActionDefinition {
  action: string;
  description: string;
}

export const multiActionSchema = (definitions: readonly ActionDefinition[]) => {
  const actions = definitions.map((entry) => entry.action);
  const aliases = bareActionAliases(actions);
  return {
    property: {
      type: 'string',
      ...(!actions.includes('session.create') && { enum: [...actions, ...Object.keys(aliases)] }),
      description: `OpenChamber action to perform (${definitions.map((entry) => `${entry.action}: ${entry.description}`).join('; ')})`,
    },
    required: ['action'],
    normalize: String.raw`        const actionAliases = ${JSON.stringify(aliases)}
        if (Object.hasOwn(actionAliases, args.action)) args.action = actionAliases[args.action]
${actions.includes('session.status') ? `        if (args.action === "status" && args.sessionId) args.action = "session.status"` : ''}
`,
  };
};

export const singleActionSchema = (definition: ActionDefinition) => ({
  property: { type: 'string', description: `${definition.action}: ${definition.description}` },
  required: [],
  normalize: String.raw`        if (typeof args.action === "string" && args.action.trim().startsWith("{")) {
          try {
            const revived = JSON.parse(args.action)
            if (revived !== null && typeof revived === "object" && !Array.isArray(revived)) {
              const { action: _revivedAction, parameters: revivedParameters, ...revivedFields } = revived
              const nested = revivedParameters !== null && typeof revivedParameters === "object" && !Array.isArray(revivedParameters) ? revivedParameters : {}
              for (const [field, value] of Object.entries({ ...revivedFields, ...nested })) {
                if (!Object.hasOwn(args, field)) args[field] = value
              }
            }
          } catch {}
        }
        args.action = ${JSON.stringify(definition.action)}
`,
});
