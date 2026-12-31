import React from 'react';
import { useShallow } from 'zustand/react/shallow';

import { useDeviceInfo } from '@/lib/device';
import { useI18n } from '@/lib/i18n';
import { useUIStore } from '@/stores/useUIStore';
import { useConfigStore } from '@/stores/useConfigStore';
import { MODEL_ROUTE_PROVIDER_ID } from '@/lib/sessionErrorRecovery';
import type { MessageModelAttributionMap } from '../../hooks/useMessageModelAttribution';
import { selectConfigAgentsForDirectory } from '@/stores/config/selectors';
import type { IslandHub } from './islandHub';
import type { NativeContext } from './types';
import { useNativeToolRowsEnvironment } from './tools/useNativeToolRowsEnvironment';
import { useNativeUserEnvironment } from './user/userEnvironment';
import { useNativeAssistantEnvironment } from './assistant/assistantEnvironment';
import { useNoticeEnvironment } from './rows/noticeEnvironment';
import { CONVERSATION_ONLY_REWIND_CAPABILITY } from '@/lib/opencode/server-capabilities';
import { useServerCapability } from '@/lib/opencode/useServerCapability';

const NO_ATTRIBUTION: MessageModelAttributionMap = {};

export const useNativeContext = (
    hub: IslandHub,
    sessionId: string,
    directory: string | undefined,
    attribution: MessageModelAttributionMap = NO_ATTRIBUTION,
): NativeContext => {
    const i18n = useI18n();
    const device = useDeviceInfo();
    const toolRows = useNativeToolRowsEnvironment(sessionId, directory);
    const user = useNativeUserEnvironment(directory);
    const assistant = useNativeAssistantEnvironment(sessionId);
    const notices = useNoticeEnvironment();
    const poolSelected = useConfigStore((state) => state.currentProviderId === MODEL_ROUTE_PROVIDER_ID);
    const routing = React.useMemo(() => ({ attribution, poolSelected }), [attribution, poolSelected]);
    const agents = useConfigStore((state) => selectConfigAgentsForDirectory(state, directory ?? null));
    const conversationOnlyRewind = useServerCapability(CONVERSATION_ONLY_REWIND_CAPABILITY, directory);
    const settings = useUIStore(useShallow((state) => ({
        showToolFileIcons: state.showToolFileIcons,
        showReasoningTraces: state.showReasoningTraces,
        collapsibleThinkingBlocks: state.collapsibleThinkingBlocks,
        showSplitAssistantMessageActions: state.showSplitAssistantMessageActions,
        collapsibleUserMessages: state.collapsibleUserMessages,
        userMessageRenderingMode: state.userMessageRenderingMode,
        timeFormatPreference: state.timeFormatPreference,
        stickyUserHeader: state.stickyUserHeader,
    })));
    return React.useMemo<NativeContext>(() => ({
        islands: hub,
        overlays: hub,
        i18n,
        device,
        directory,
        sessionId,
        agents,
        conversationOnlyRewind,
        settings,
        toolRows,
        user,
        assistant,
        notices,
        routing,
    }), [agents, assistant, conversationOnlyRewind, device, directory, hub, i18n, notices, routing, sessionId, settings, toolRows, user]);
};
