import { isInvisibleText } from '@/lib/invisibleText';
import type {
    ChatMessageEntry,
    TurnActivityRecord,
    TurnPartRecord,
} from './types';

interface PartEndTimeView {
    state?: { time?: { end?: number } };
    time?: { end?: number };
}

const getPartEndTime = (part: ChatMessageEntry['parts'][number]): number | undefined => {
    // SAFETY: the part union does not expose state/time windows uniformly; this named view names the fields read here, and each value is typeof-checked before use.
    const view = part as PartEndTimeView;
    const stateEnd = view.state?.time?.end;
    if (typeof stateEnd === 'number') {
        return stateEnd;
    }
    const timeEnd = view.time?.end;
    return typeof timeEnd === 'number' ? timeEnd : undefined;
};

interface PartTextView {
    text?: string;
    content?: string;
}

const getPartText = (part: ChatMessageEntry['parts'][number]): string | undefined => {
    // SAFETY: same named-view read as getPartEndTime; each value is typeof-checked before use.
    const view = part as PartTextView;
    const text = view.text;
    if (typeof text === 'string' && !isInvisibleText(text)) {
        return text;
    }
    const content = view.content;
    if (typeof content === 'string' && !isInvisibleText(content)) {
        return content;
    }
    return undefined;
};

const buildTurnPartRecord = (
    turnId: string,
    messageId: string,
    part: ChatMessageEntry['parts'][number],
    partIndex: number,
): TurnPartRecord => {
    return {
        id: part.id ?? `${messageId}-part-${partIndex}-${part.type}`,
        turnId,
        messageId,
        part,
        partIndex,
        endedAt: getPartEndTime(part),
    };
};

interface ProjectActivityInput {
    turnId: string;
    assistantMessages: ChatMessageEntry[];
}

interface ProjectActivityResult {
    activityParts: TurnActivityRecord[];
    hasTools: boolean;
    hasReasoning: boolean;
}

export const projectTurnActivity = (input: ProjectActivityInput): ProjectActivityResult => {
    const activityParts: TurnActivityRecord[] = [];
    let hasTools = false;
    let hasReasoning = false;

    input.assistantMessages.forEach((message) => {
        message.parts.forEach((part, partIndex) => {
            let kind: TurnActivityRecord['kind'];
            if (part.type === 'tool') {
                hasTools = true;
                kind = 'tool';
            } else if (part.type === 'reasoning' && getPartText(part)) {
                hasReasoning = true;
                kind = 'reasoning';
            } else {
                return;
            }

            activityParts.push({
                ...buildTurnPartRecord(input.turnId, message.info.id, part, partIndex),
                kind,
            });
        });
    });

    return {
        activityParts,
        hasTools,
        hasReasoning,
    };
};
