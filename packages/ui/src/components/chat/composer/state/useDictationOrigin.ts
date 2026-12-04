import React from 'react';

import { getChatDraftIdentityKey, type ChatDraftIdentity } from '@/lib/chatDraftPersistence';
import type { ComposerDraftControls } from './useComposerDraft';

export type DictationOrigin = { newSessionDraftId: number | null; identity: ChatDraftIdentity | null };

export interface DictationOriginOptions {
    originRef: React.RefObject<DictationOrigin | null>;
    newSessionDraftId: number | null;
    identity: ChatDraftIdentity | null;
    restoreDraft: ComposerDraftControls['restoreDraft'];
    onKeptForOrigin?: () => void;
}

export type DictationChannel = 'streaming' | 'facade';

export interface DictationOriginControls {
    markDictationStart: (channel?: DictationChannel) => void;
    markDictationSendConfirmed: () => void;
    keepTranscriptForOrigin: (text: string, channel?: DictationChannel) => boolean;
    hasSendTargetMoved: () => boolean;
}

const isSameIdentity = (left: ChatDraftIdentity, right: ChatDraftIdentity | null): boolean => (
    right !== null && getChatDraftIdentityKey(left) === getChatDraftIdentityKey(right)
);

const isSameNewSessionDraft = (origin: DictationOrigin, current: DictationOrigin): boolean => (
    origin.newSessionDraftId !== null
    && origin.newSessionDraftId === current.newSessionDraftId
    && origin.identity?.runtimeKey === current.identity?.runtimeKey
);

export function followMovedNewSessionDraft(originRef: React.RefObject<DictationOrigin | null>, moved: DictationOrigin): void {
    if (originRef.current && isSameNewSessionDraft(originRef.current, moved)) originRef.current = moved;
}

export function useDictationOrigin(options: DictationOriginOptions): DictationOriginControls {
    const { originRef, newSessionDraftId, identity, restoreDraft, onKeptForOrigin } = options;
    // Each capture path keeps its OWN origin, so an overlapping streaming and
    // facade capture cannot consume each other's origin and land a transcript
    // in the wrong draft. The streaming origin lives in the shared originRef
    // (a moved new-session draft is followed there); the facade one is local.
    const facadeOriginRef = React.useRef<DictationOrigin | null>(null);
    const originRefFor = React.useCallback(
        (channel: DictationChannel) => (channel === 'facade' ? facadeOriginRef : originRef),
        [originRef],
    );
    const sendTargetRef = React.useRef<{ origin: DictationOrigin | null; identity: ChatDraftIdentity } | null>(null);
    const onKeptForOriginRef = React.useRef(onKeptForOrigin);
    onKeptForOriginRef.current = onKeptForOrigin;

    const markDictationStart = React.useCallback((channel: DictationChannel = 'streaming') => {
        originRefFor(channel).current = { newSessionDraftId, identity };
        if (channel === 'streaming') sendTargetRef.current = null;
    }, [identity, newSessionDraftId, originRefFor]);

    const markDictationSendConfirmed = React.useCallback(() => {
        sendTargetRef.current = identity && { origin: originRef.current, identity };
    }, [identity, originRef]);

    const keepTranscriptForOrigin = React.useCallback((text: string, channel: DictationChannel = 'streaming') => {
        const channelRef = originRefFor(channel);
        const origin = channelRef.current;
        channelRef.current = null;
        if (!origin?.identity || !text.trim()) return false;

        if (isSameNewSessionDraft(origin, { newSessionDraftId, identity })) return false;
        if (isSameIdentity(origin.identity, identity)) return false;

        restoreDraft(origin.identity, text.trim(), new Set());
        onKeptForOriginRef.current?.();
        return true;
    }, [identity, newSessionDraftId, originRefFor, restoreDraft]);

    const hasSendTargetMoved = React.useCallback(() => (
        sendTargetRef.current !== null
        && (sendTargetRef.current.origin !== originRef.current || !isSameIdentity(sendTargetRef.current.identity, identity))
    ), [identity, originRef]);

    return { markDictationStart, markDictationSendConfirmed, keepTranscriptForOrigin, hasSendTargetMoved };
}
