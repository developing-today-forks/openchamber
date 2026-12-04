import { toast } from '@/components/ui';
import type { useI18n } from '@/lib/i18n';
import { applyChatRoute } from '@/lib/routing/chatRoute';
import type { MessageModelAttribution } from '@/lib/routing/modelRoutesApi';
import { useConfigStore } from '@/stores/useConfigStore';

type Translate = ReturnType<typeof useI18n>['t'];

export const modelChangeText = (t: Translate, from: string, to: string, attribution: MessageModelAttribution | undefined): string => {
    const reason = attribution?.failover
        ? (attribution.failover.errorMessage || attribution.failover.errorTag || undefined)
        : (attribution?.selection?.reason ?? undefined);
    return reason
        ? t('chat.messageBody.modelChanged.noticeWithReason', { from, to, reason })
        : t('chat.messageBody.modelChanged.notice', { from, to });
};

export const previousModelOf = (from: string): string => from.split('#')[0];

export const preferPreviousModel = async (t: Translate, model: string): Promise<void> => {
    try {
        const outcome = await applyChatRoute(`prefer ${model}`, useConfigStore.getState().providers);
        if (outcome.status === 'applied') {
            toast.success(t('chat.chatInput.toast.routeApplied', { summary: outcome.summary }));
        } else if (outcome.status === 'needs-choice') {
            toast.info(t('chat.chatInput.toast.routeNeedsChoice'));
        } else {
            toast.error(t('chat.chatInput.toast.routeUnknown', { reason: outcome.reason }));
        }
    } catch {
        toast.error(t('chat.chatInput.toast.routeFailed'));
    }
};
