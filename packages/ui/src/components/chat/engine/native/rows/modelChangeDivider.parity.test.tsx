import { afterAll, afterEach, expect, test } from 'bun:test';
import React from 'react';
import type { AssistantMessage } from '@/lib/opencode/model';
import type { MessageModelAttributionMap } from '../../../hooks/useMessageModelAttribution';
import type { ChatMessageEntry } from '../../../lib/turns/types';
import { installDom } from '../testing/dom';
import type { NativeContext } from '../types';

const dom = installDom();
const { ParityHarness, parityHtml } = await import('../testing/parity');
const { useConfigStore } = await import('@/stores/useConfigStore');
const { projectTurnRecords } = await import('../../../lib/turns/projectTurnRecords');
const { ModelAttributionProvider } = await import('../../../context/ModelAttributionContext');
const { default: ModelChangeDivider } = await import('../../../components/ModelChangeDivider');
const { TurnItemView } = await import('./turnItem');

const sessionID = 'parity-session';
const time = { created: 1_700_000_000_000, completed: 1_700_000_000_100 };
const FROM = 'github-copilot/gemini-parity#high';
const TO = 'openai/model-parity#max';
const user: ChatMessageEntry = {
    info: { id: 'prompt', role: 'user', sessionID, time },
    parts: [{ type: 'text', id: 'prompt-text', sessionID, messageID: 'prompt', text: 'Go on.' }],
};
const answer = (extra: Partial<AssistantMessage> = {}): ChatMessageEntry => ({
    info: { id: 'answer', role: 'assistant', sessionID, time, agent: 'build', providerID: 'openai', modelID: 'model-parity', variant: 'max', finish: 'stop', ...extra },
    parts: [{ type: 'text', id: 'answer-text', sessionID, messageID: 'answer', text: 'Done.', time: { start: time.created, end: time.completed } }],
});
const noop = () => {};
const failover: MessageModelAttributionMap = { answer: {
    providerID: 'openai', modelID: 'model-parity', variant: 'max', routeID: 'strong-pool', selection: { mode: 'weighted', reason: 'round-robin' },
    failover: { providerID: 'github-copilot', modelID: 'gemini-parity', variant: 'high', errorTag: 'rate_limit', errorMessage: 'Too many requests' },
} };

let harness: InstanceType<typeof ParityHarness> | undefined;
let view: InstanceType<typeof TurnItemView> | undefined;
const config = useConfigStore.getState();

afterEach(async () => {
    view?.dispose();
    view = undefined;
    await harness?.dispose();
    harness = undefined;
    useConfigStore.setState({ currentProviderId: config.currentProviderId, currentModelId: config.currentModelId });
});
afterAll(async () => { await dom.restore(); });

async function drawTurn(previousAssistantModel: string | undefined, attribution: MessageModelAttributionMap, assistant = answer()) {
    harness = new ParityHarness();
    const oracle = <ModelAttributionProvider value={attribution}>
        <ModelChangeDivider from={FROM} to={TO} assistantMessageId="answer" />
    </ModelAttributionProvider>;
    const base = await harness.render(oracle);
    const context: NativeContext = { ...base, routing: { attribution, poolSelected: base.routing?.poolSelected ?? false } };
    const turn = projectTurnRecords([user, assistant]).turns[0];
    await harness.commit(() => {
        view = new TurnItemView({ turn, gapBelow: false, sessionPrompt: false, previousAssistantModel,
            animateUserOnMount: () => false, onUserAnimationConsumed: noop }, context);
        harness?.native.replaceChildren(view.element);
    });
    return harness;
}

const dividerHtml = (root: Element) => {
    const divider = root.querySelector('[data-model-changed-divider]');
    if (!divider) throw new Error('Expected a model-changed divider');
    const copy = document.createElement('div');
    copy.append(divider.cloneNode(true));
    return parityHtml(copy);
};

for (const [label, attribution] of [['without routing detail', {}], ['with a failover reason', failover]] as const) {
    for (const poolSelected of [false, true]) {
        test(`a turn on a new real model opens with the React divider ${label}${poolSelected ? ', offering the previous model' : ''}`, async () => {
            useConfigStore.setState({ currentProviderId: poolSelected ? 'opencode-route' : 'openai', currentModelId: poolSelected ? 'strong-pool' : 'model-parity' });
            const drawn = await drawTurn(FROM, attribution);
            const oracle = document.querySelector('[data-parity-oracle]');
            if (!oracle) throw new Error('The oracle did not mount');
            expect(dividerHtml(drawn.native)).toBe(dividerHtml(oracle));
            expect(view?.element.firstElementChild?.hasAttribute('data-model-changed-divider')).toBe(true);
            expect(drawn.native.querySelector('[data-model-changed-prefer]') !== null).toBe(poolSelected);
        });
    }
}

test('a turn on the same real model, or after no known model, has no divider', async () => {
    for (const previous of [TO, undefined]) {
        const drawn = await drawTurn(previous, failover);
        expect(drawn.native.querySelector('[data-model-changed-divider]')).toBeNull();
        view?.dispose();
        view = undefined;
        await drawn.dispose();
        harness = undefined;
    }
});

test('a turn without a model yet has no divider until its answer names one', async () => {
    const drawn = await drawTurn(FROM, {}, answer({ providerID: '', modelID: '' }));
    expect(drawn.native.querySelector('[data-model-changed-divider]')).toBeNull();
    const turn = projectTurnRecords([user, answer()]).turns[0];
    await drawn.commit(() => view?.update({ turn, gapBelow: false, sessionPrompt: false, previousAssistantModel: FROM,
        animateUserOnMount: () => false, onUserAnimationConsumed: noop }, drawn.context()));
    expect(drawn.native.querySelector('[data-model-changed-divider] span[title]')?.textContent).toBe(`Model changed: ${FROM} → ${TO}`);
});
