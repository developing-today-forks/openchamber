import React from 'react';
import {
    ChatColumnActionsContext,
    ChatColumnIdentityContext,
    ChatColumnSessionContext,
    ChatColumnTakesPromptsContext,
    type ChatColumnActions,
    type ChatColumnSession,
} from '../chatColumnSession';
import { useColumnComposerReferenceCleanup } from '@/hooks/useColumnComposerReferenceCleanup';
import { MobileCommentComposerContext, type useMobileCommentComposerOwner } from '../composer/comment/MobileCommentComposerContext';
import { ChatGuestMachine } from './ChatGuestMachine';
import { DraftTitleProvider } from './DraftTitleProvider';
import { ChatQuoteHighlightContext, type useChatQuoteHighlightStore } from '../hooks/chatQuoteHighlightStore';
import { ContinueWithModelContext } from '../continueWithModelContext';

export const ChatColumnProviders: React.FC<{
    session: ChatColumnSession;
    actions: ChatColumnActions;
    mobileCommentComposer: ReturnType<typeof useMobileCommentComposerOwner>;
    quoteHighlights: ReturnType<typeof useChatQuoteHighlightStore>;
    takesPrompts: boolean;
    openContinueWithModel: (() => void) | null;
    children: React.ReactNode;
}> = ({ session, actions, mobileCommentComposer, quoteHighlights, takesPrompts, openContinueWithModel, children }) => {
    const columnId = React.useId();
    useColumnComposerReferenceCleanup(columnId);
    return (
        <ChatColumnIdentityContext.Provider value={columnId}>
            <ChatColumnSessionContext.Provider value={session}>
                <ChatColumnActionsContext.Provider value={actions}>
                    <ChatColumnTakesPromptsContext.Provider value={takesPrompts}>
                        <MobileCommentComposerContext.Provider value={mobileCommentComposer}>
                            <ChatQuoteHighlightContext.Provider value={quoteHighlights}>
                                <ContinueWithModelContext.Provider value={openContinueWithModel}>
                                    <DraftTitleProvider><ChatGuestMachine>{children}</ChatGuestMachine></DraftTitleProvider>
                                </ContinueWithModelContext.Provider>
                            </ChatQuoteHighlightContext.Provider>
                        </MobileCommentComposerContext.Provider>
                    </ChatColumnTakesPromptsContext.Provider>
                </ChatColumnActionsContext.Provider>
            </ChatColumnSessionContext.Provider>
        </ChatColumnIdentityContext.Provider>
    );
};
