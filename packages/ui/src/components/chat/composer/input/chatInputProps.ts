import type { GoalSubmitChoice } from '@/lib/goalWriter';
import type { SpaceSendModel } from '@/lib/spaces/space-send';
import type { PendingQueueItem, QueuedMessageSendConfig } from '@/stores/messageQueueStore';

export interface ChatInputProps {
    onOpenSettings?: () => void;
    scrollToBottom?: () => void;
    active?: boolean;
    draftPresentationExiting?: boolean;
}

export type SubmitOptions = {
    queuedOnly?: boolean;
    spaceSendModel?: SpaceSendModel;
    queuedMessageId?: string;
    pendingQueueItem?: PendingQueueItem & { sendConfig?: QueuedMessageSendConfig };
    delivery?: 'steer';
    presetText?: string;
    /** The goal writer's outcome for this send; set when the writer dialog sends again. */
    goal?: GoalSubmitChoice;
    onDispatched?: (settled: Promise<void>) => void;
    startedInDraft?: string | null;
    composerTextAtStart?: string;
    panelAsked?: boolean;
};
