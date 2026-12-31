import type { Session } from '@/lib/opencode/model';
import { isBtwSession, wasPromotedBtwSession } from '@/lib/sessionBtwMetadata';
import { isReviewSession } from '@/lib/sessionReviewMetadata';
import { isWorkflowAgentSession } from '@/lib/sessionWorkflowMetadata';
import type { SessionNode } from './types';

const isSubagentSession = (session: Session): boolean => Boolean(
  session.parentID && !isReviewSession(session) && !isBtwSession(session) && !wasPromotedBtwSession(session),
);

const shownAsChildRow = (child: SessionNode, showSubagentSessions: boolean): boolean => (
  !child.unlisted
  && !isWorkflowAgentSession(child.session)
  && (showSubagentSessions || !isSubagentSession(child.session))
);

export const listedChildren = (node: SessionNode, showSubagentSessions = true): readonly SessionNode[] => (
  node.children.some((child) => !shownAsChildRow(child, showSubagentSessions))
    ? node.children.filter((child) => shownAsChildRow(child, showSubagentSessions))
    : node.children
);
