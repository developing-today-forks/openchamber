import { buttonVariants } from '@/components/ui/button-variants';
import { isVSCodeRuntime } from '@/lib/desktop';
import { cn } from '@/lib/utils';
import { modelChangeText, preferPreviousModel, previousModelOf } from '../../../components/modelChangeNotice';
import { el, syncAttribute, syncChildren, syncText } from '../dom';
import type { NativeContext } from '../types';

export type ModelChange = {
    readonly from: string;
    readonly to: string;
    readonly assistantMessageId?: string;
};

const rule = () => el('span', 'h-px min-w-4 flex-1 bg-border/60', { 'aria-hidden': 'true' });

export function createModelChangeDivider() {
    const element = el('div', 'my-2 flex items-center gap-2 px-1 text-xs text-muted-foreground', { 'data-model-changed-divider': 'true' });
    const leading = rule();
    const trailing = rule();
    const text = el('span', 'min-w-0 select-text whitespace-normal text-center font-mono [overflow-wrap:anywhere]', { dir: 'auto' });
    const prefer = el('button', cn(buttonVariants({ variant: 'link', size: 'sm' })), {
        type: 'button', 'data-slot': 'button', 'data-size': 'sm', 'data-model-changed-prefer': 'true',
    });
    const preferText = document.createTextNode('');
    prefer.append(preferText);
    let change: ModelChange | undefined;
    let context: NativeContext | undefined;
    prefer.onclick = () => {
        if (!change || !context) return;
        prefer.disabled = true;
        void preferPreviousModel(context.i18n.t, previousModelOf(change.from)).then(() => { prefer.disabled = false; });
    };
    return {
        element,
        update(next: ModelChange, nextContext: NativeContext) {
            change = next;
            context = nextContext;
            const { t } = nextContext.i18n;
            const attribution = next.assistantMessageId ? nextContext.routing?.attribution[next.assistantMessageId] : undefined;
            const sentence = modelChangeText(t, next.from, next.to, attribution);
            syncText(text, sentence);
            syncAttribute(text, 'title', sentence);
            const offerPrefer = nextContext.routing?.poolSelected === true && !isVSCodeRuntime();
            if (offerPrefer) {
                const previousModel = previousModelOf(next.from);
                syncAttribute(prefer, 'title', t('chat.messageBody.modelChanged.preferPreviousTitle', { model: previousModel }));
                syncText(preferText, t('chat.messageBody.modelChanged.preferPrevious'));
            }
            syncChildren(element, offerPrefer ? [leading, text, prefer, trailing] : [leading, text, trailing]);
        },
        dispose() {
            prefer.onclick = null;
        },
    };
}
