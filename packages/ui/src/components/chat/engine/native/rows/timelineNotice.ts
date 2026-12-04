import type { IconName } from '@/components/icon/icons';
import { buttonVariants } from '@/components/ui/button-variants';
import { readShellCompletion } from '@/lib/opencode/background-shell';
import { readDispatchedSessionResult } from '@/lib/opencode/dispatched-session';
import type { Message } from '@/lib/opencode/model';
import type { PromptOrigin } from '@/lib/opencode/prompt-origin';
import { readSessionNotice, sessionNoticePart } from '@/lib/opencode/session-notices';
import { isRunningSubagentRunMessage, readSubagentRun } from '@/lib/opencode/subagent-run';
import { readShareAnswer } from '@/lib/share-pages/answer';
import { MESSAGING_USER, isMessagingSession, readMessagingNotice, type MessagingNotice } from '@/lib/opencode/messaging';
import { isVSCodeRuntime } from '@/lib/desktop';
import { useGlobalSessionsStore } from '@/stores/useGlobalSessionsStore';
import { useMessagingStore } from '@/stores/useMessagingStore';
import { useUIStore } from '@/stores/useUIStore';
import { cn } from '@/lib/utils';
import { readWorkflowReport } from '@/lib/workflows/report';
import { isBackgroundReportEntry, isTimelineNoticeRole } from '../../../lib/timelineRoles';
import { getFullText } from '../../../lib/messagePreview';
import type { ChatMessageEntry } from '../../../lib/turns/types';
import { shellCommandOf } from '../../../message/shellCommandOf';
import { toShellRow, toSubagentToolPart } from '../../../message/timelineNoticeToolParts';
import { NAME_SLOT, readWake } from '../../../message/wake';
import { createSessionNotice } from '../assistant/sessionNotice';
import { el, iconElement, syncAttribute, syncChildren, syncClass, syncText } from '../dom';
import { createExpandableToolRow } from '../tools';
import { createEntryTimes } from '../entryTimesDom';
import type { NativeContext } from '../types';
import { createNoticeDisclosure } from './noticeDisclosure';

const ACTION_CLASS = 'h-6 w-6 text-muted-foreground bg-transparent hover:text-foreground hover:!bg-transparent active:!bg-transparent focus-visible:!bg-transparent focus-visible:ring-2 focus-visible:ring-ring';
const QUIET_CLASS = 'inline-flex h-6 items-center gap-1.5 whitespace-nowrap typography-meta text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:text-foreground';
const SESSION_ID = /ses_[A-Za-z0-9_-]+/g;
const WORKFLOW_ICONS = { completed: 'flow-chart', failed: 'error-warning', stopped: 'stop', declined: 'close-circle' } satisfies Record<string, IconName>;

type NoticeInput = { message: ChatMessageEntry; isFirstRow?: boolean; origin?: PromptOrigin };

export function isNoticeEntry({ info }: ChatMessageEntry): boolean {
    return isTimelineNoticeRole(info.role) || Boolean(readSessionNotice(info) || readShellCompletion(info) || isBackgroundReportEntry(info));
}

function readNotice(info: Message) {
    const notice = readSessionNotice(info);
    if (notice) return { kind: 'session' as const, notice, part: sessionNoticePart(info, notice, info.id, 'before') };
    if (info.role === 'compaction') return { kind: 'compaction' as const, info };
    if (info.role === 'shell') return { kind: 'shell' as const, ...toShellRow(info) };
    if (info.role !== 'synthetic') return;
    const run = readSubagentRun(info);
    if (run) return run.called ? { kind: 'called' as const, run } : { kind: 'subagent' as const, run, info };
    const dispatched = readDispatchedSessionResult(info);
    if (dispatched) return { kind: 'dispatched' as const, dispatched };
    const workflow = readWorkflowReport(info);
    if (workflow) return { kind: 'workflow' as const, workflow };
    const share = readShareAnswer(info);
    if (share) return { kind: 'share' as const, share };
    const messaging = readMessagingNotice(info);
    if (messaging) return { kind: 'messaging' as const, messaging };
    const shell = readShellCompletion(info);
    if (shell) return { kind: 'wake' as const, shell, command: shellCommandOf(info) };
}

function wakeTitle(title: string, name: string): (Node | string)[] {
    const [before, after] = title.split(NAME_SLOT);
    if (after === undefined) return [title];
    const label = el('bdi');
    label.style.color = 'var(--tools-title)';
    label.textContent = name;
    return [before, label, after];
}

function noticeAction(icon: IconName, listener: () => void, external = false) {
    const button = el('button', external ? QUIET_CLASS : cn(buttonVariants({ variant: 'ghost', size: 'icon', className: ACTION_CLASS })), {
        type: 'button', 'data-slot': external ? undefined : 'tooltip-trigger', 'data-size': external ? undefined : 'icon',
    });
    const text = document.createTextNode('');
    button.append(iconElement(icon, external ? 'size-3.5 shrink-0' : 'h-3 w-3'));
    if (external) button.append(text);
    button.onclick = (event) => { if (external) event.stopPropagation(); listener(); };
    if (external) button.onpointerdown = (event) => event.stopPropagation();
    return {
        button,
        update(label: string, tooltip: string) {
            syncAttribute(button, 'aria-label', external ? undefined : label);
            syncAttribute(button, 'data-row-tooltip', tooltip);
            if (external) syncText(text, label);
        },
        dispose() { button.onclick = null; button.onpointerdown = null; },
    };
}

export class TimelineNoticeView {
    readonly element = el('div', undefined, { 'data-notice-row': '' });
    private readonly column = el('div', 'chat-message-column');
    private readonly times = createEntryTimes();
    private context: NativeContext;
    private input: NoticeInput;
    private data: ReturnType<typeof readNotice>;
    private kind: NonNullable<ReturnType<typeof readNotice>>['kind'] | 'prompt' | undefined;
    private details?: ReturnType<typeof createNoticeDisclosure>;
    private sessionNotice?: ReturnType<typeof createSessionNotice>;
    private tool?: ReturnType<typeof createExpandableToolRow>;
    private group?: HTMLElement;
    private actions?: HTMLElement;
    private external?: ReturnType<typeof noticeAction>;
    private revert?: ReturnType<typeof noticeAction>;
    private fork?: ReturnType<typeof noticeAction>;
    private compactionLine?: HTMLElement;
    private modelTitle?: string;
    private compactionError?: HTMLElement;
    private topicAction?: ReturnType<typeof noticeAction>;
    private messagingActions?: HTMLElement;
    private notForAgent?: HTMLElement;

    constructor(input: NoticeInput, context: NativeContext) {
        this.input = input;
        this.context = context;
        this.element.append(this.column);
        this.draw(input, context);
    }

    update(input: NoticeInput, context: NativeContext) {
        const { origin } = this.input;
        if (this.input.message === input.message && this.input.isFirstRow === input.isFirstRow && this.context === context
            && origin?.sessionID === input.origin?.sessionID && origin?.title === input.origin?.title) return;
        this.draw(input, context);
    }

    get visible() { return this.kind !== undefined; }

    private draw(input: NoticeInput, context: NativeContext) {
        const info = input.message.info;
        if (info !== this.input.message.info || !this.data) this.data = readNotice(info);
        const data = this.data;
        const kind = input.origin ? 'prompt' : data?.kind;
        if (kind !== this.kind || info.id !== this.input.message.info.id) this.dispose();
        this.input = input;
        this.context = context;
        this.kind = kind;
        if (!kind) return;
        this.times.update({ message: info }, context);
        const mobile = context.notices?.mobile ?? context.device.isMobile;
        const { t } = context.i18n;
        syncClass(this.element, cn('w-full', kind === 'compaction' ? 'pt-1' : 'pb-2', kind === 'shell' && input.isFirstRow && (mobile ? 'pt-2' : 'pt-4')));

        if (input.origin) {
            const title = context.notices?.session(input.origin.sessionID)?.title?.trim() || input.origin.title;
            const details = this.disclosure({
                text: getFullText(input.message.parts), icon: 'chat-ai-3',
                title: () => title ? wakeTitle(t('chat.message.userText.promptedBy', { title: NAME_SLOT }), title) : [t('chat.message.userText.promptedByUnknown')],
                expand: t('chat.sessionNotice.showDetails'), collapse: t('chat.sessionNotice.hideDetails'),
                action: this.openAction(),
            });
            this.drawGroup(details, false, info.id);
        } else if (data?.kind === 'session') {
            this.sessionNotice ??= createSessionNotice(data.part.id);
            this.sessionNotice.update(data.part, data.notice, context);
            const block = this.sessionNotice.element;
            this.fill(block ? [block] : []);
        } else if (data?.kind === 'shell' || data?.kind === 'subagent') {
            const childStart = data.kind === 'subagent' ? context.notices?.session(data.run.childSessionID)?.created : undefined;
            if (data.kind === 'shell') this.drawTool(data);
            else {
                const part = toSubagentToolPart(data.info, data.run, childStart ?? info.time.created);
                this.drawGroup(this.drawTool({ part }), !isRunningSubagentRunMessage(info.id));
            }
        } else if (data?.kind === 'compaction') this.drawCompaction(data.info);
        else if (data?.kind === 'messaging') this.drawMessaging(data.messaging, mobile);
        else if (data) {
            const wake = readWake(info, t);
            if (!wake) return;
            const answer = data.kind === 'dispatched' || data.kind === 'called';
            const workflow = data.kind === 'workflow';
            const share = data.kind === 'share' ? data.share : undefined;
            const summary = share && (share.summary?.replace(/\s+/g, ' ') ?? share.title.trim());
            const text = data.kind === 'dispatched' ? data.dispatched.output : data.kind === 'called' ? data.run.output
                : data.kind === 'workflow' ? data.workflow.output : data.kind === 'share' ? data.share.output
                : `${data.shell.output}\n\n\`\`\`\`sh\n${data.command}\n\`\`\`\``;
            const disclosure = this.disclosure({
                text, icon: data.kind === 'workflow' ? WORKFLOW_ICONS[data.workflow.state] : wake.icon, failed: wake.failed,
                title: () => share ? [summary ? t('chat.sharePage.answer.title', { label: share.label, summary })
                    : t('chat.sharePage.answer.titleUntitled', { label: share.label })] : data.kind === 'wake' ? [wake.title]
                    : wakeTitle(data.kind === 'called' && data.run.state === 'running' ? t('chat.exchange.subagentFinished', { title: NAME_SLOT }) : wake.title, wake.name),
                expand: t(answer ? 'chat.dispatchedSession.showAnswer' : workflow ? 'chat.workflow.report.show' : share ? 'chat.sharePage.answer.show' : 'chat.sessionNotice.showDetails'),
                collapse: t(answer ? 'chat.dispatchedSession.hideAnswer' : workflow ? 'chat.workflow.report.hide' : share ? 'chat.sharePage.answer.hide' : 'chat.sessionNotice.hideDetails'),
                action: answer ? this.openAction() : undefined,
            });
            this.fill(disclosure ? [disclosure] : []);
        }
    }

    private drawTool(input: Parameters<typeof createExpandableToolRow>[0]) {
        const context = this.context;
        const toolContext = context.notices && context.notices.mobile !== context.device.isMobile
            ? { ...context, device: { ...context.device, isMobile: context.notices.mobile } } : context;
        if (this.tool) this.tool.update(input, toolContext);
        else this.tool = createExpandableToolRow(input, toolContext);
        if (this.kind === 'shell') this.fill([this.tool.element]);
        return this.tool.element;
    }

    private disclosure(input: Parameters<ReturnType<typeof createNoticeDisclosure>['update']>[0]) {
        this.details ??= createNoticeDisclosure(this.input.message.info.id);
        return this.details.update(input, this.context) ? this.details.element : undefined;
    }

    // Fork (5d18532e31): a message another session or the person sent through
    // OpenCode messaging. One collapsed line naming the writer and topic; a
    // message to the person opens by default and says when the agent does not see it.
    private drawMessaging(notice: MessagingNotice, mobile: boolean) {
        const { t } = this.context.i18n;
        const sessions = useGlobalSessionsStore.getState().entityById;
        const fromSession = isMessagingSession(notice.from);
        const senderName = (fromSession ? this.context.notices?.session(notice.from)?.title?.trim() || sessions.get(notice.from)?.title.trim() : undefined)
            || notice.fromTitle || notice.from;
        const topic = notice.topic.replace(SESSION_ID, (id) => sessions.get(id)?.title.trim() || id);
        const title = notice.toYou ? t('chat.messaging.toYou', { sender: senderName })
            : notice.from === MESSAGING_USER ? t('chat.messaging.fromYou', { topic }) : t('chat.messaging.from', { sender: senderName, topic });
        if (fromSession) {
            this.external ??= noticeAction('external-link', () => {
                if (this.data?.kind === 'messaging') this.context.notices?.open(this.data.messaging.from);
            }, true);
            this.external.update(t('chat.messaging.openSender'), t('chat.messaging.openSender'));
        }
        const details = this.disclosure({
            text: notice.body, icon: 'mail', title: () => [title], defaultExpanded: notice.toYou,
            expand: t('chat.messaging.show'), collapse: t('chat.messaging.hide'),
            action: fromSession ? this.external?.button : undefined,
        });
        const nodes: HTMLElement[] = details ? [details] : [];
        // The Messages surface lives in the desktop and web context panel only.
        const directory = sessions.get(this.input.message.info.sessionID)?.directory ?? null;
        if (!mobile && !isVSCodeRuntime() && directory) {
            this.topicAction ??= noticeAction('mail', () => {
                const dir = useGlobalSessionsStore.getState().entityById.get(this.input.message.info.sessionID)?.directory;
                if (this.data?.kind !== 'messaging' || !dir) return;
                useMessagingStore.getState().openTopicAt(this.data.messaging.topic, this.data.messaging.seq);
                useUIStore.getState().openContextPanelTab(dir, { mode: 'messages' });
            }, true);
            this.topicAction.update(t('chat.messaging.openTopic'), t('chat.messaging.openTopic'));
            this.messagingActions ??= el('div', 'ps-5 flex items-center gap-1.5');
            syncChildren(this.messagingActions, [this.topicAction.button]);
            nodes.push(this.messagingActions);
        }
        if (!notice.agentSees) {
            this.notForAgent ??= el('div', 'ps-5 typography-meta text-muted-foreground');
            syncText(this.notForAgent, t('chat.messaging.notForAgent'));
            nodes.push(this.notForAgent);
        }
        this.fill(nodes);
    }

    private drawCompaction(info: Extract<Message, { role: 'compaction' }>) {
        const { t } = this.context.i18n;
        const running = info.status === 'running';
        const failed = info.status === 'failed';
        const summary = info.summary.trim();
        const model = info.status === 'completed' && info.model ? `${info.model.providerID}/${info.model.id}` : undefined;
        const label = t(running ? 'chat.compaction.running' : failed ? 'chat.compaction.failed' : 'chat.compaction.completed');
        const icon = failed ? 'error-warning' : 'scissors';
        const title = () => {
            if (!model) return [label];
            const name = el('bdi', 'font-normal break-all', { title: model });
            name.style.color = 'var(--tools-description)';
            name.textContent = ` · ${model}`;
            return [label, name];
        };
        const details = this.disclosure({ text: summary, title, icon, failed, streaming: running,
            expand: t('chat.compaction.showSummary'), collapse: t('chat.compaction.hideSummary') });
        const nodes: HTMLElement[] = details ? [details] : [];
        if (!running && !summary) {
            this.compactionLine ??= el('div', 'flex items-center gap-1.5 py-1.5 sm:py-1 ps-px typography-meta');
            this.compactionLine.style.color = 'var(--tools-description)';
            const glyph = iconElement(icon, cn('h-3.5 w-3.5 shrink-0', failed && 'text-[var(--status-error)]'));
            if (!failed) glyph.style.color = 'var(--tools-icon)';
            const text = el('span');
            text.append(...title());
            const signature = `${icon}:${label}:${model ?? ''}`;
            if (this.modelTitle !== signature) {
                this.modelTitle = signature;
                this.compactionLine.replaceChildren(glyph, text);
            }
            nodes.push(this.compactionLine);
        }
        if (info.error) {
            this.compactionError ??= el('div', 'ps-5 typography-meta text-[var(--status-error)] break-words');
            syncText(this.compactionError, info.error.message);
            nodes.push(this.compactionError);
        }
        this.fill(nodes);
    }

    private drawGroup(content: Node | undefined, canCut: boolean, messageId?: string) {
        const { notices, i18n: { t } } = this.context;
        this.group ??= el('div', 'group/subagent-run relative');
        syncAttribute(this.group, 'data-message-id', messageId);
        const nodes = content ? [content] : [];
        if (canCut && notices?.surface !== 'peek') {
            this.actions ??= el('div');
            this.revert ??= noticeAction('arrow-go-back', () => {
                const { sessionID, id } = this.input.message.info;
                this.context.notices?.revert(sessionID, id);
            });
            this.revert.update(t('chat.messageBody.actions.revertAria'), t('chat.messageBody.actions.revert'));
            const buttons = [this.revert.button];
            if (notices?.surface !== 'mini-chat') {
                this.fork ??= noticeAction('git-branch', () => {
                    const { sessionID, id } = this.input.message.info;
                    this.context.notices?.fork(sessionID, id);
                });
                this.fork.update(t('chat.messageBody.actions.forkAria'), t('chat.messageBody.actions.fork'));
                buttons.push(this.fork.button);
            }
            syncClass(this.actions, cn('flex items-center justify-end gap-1.5', (notices?.mobile ?? this.context.device.isMobile) ? 'opacity-100'
                : 'absolute end-0 top-0.5 bg-background ps-2 pointer-events-none opacity-0 transition-opacity duration-150 group-hover/subagent-run:pointer-events-auto group-hover/subagent-run:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100'));
            syncChildren(this.actions, buttons);
            nodes.push(this.actions);
        }
        syncChildren(this.group, nodes);
        this.fill([this.group]);
    }

    private fill(nodes: readonly Node[]) {
        syncChildren(this.column, [this.times.element, ...nodes]);
    }

    private openAction() {
        this.external ??= noticeAction('external-link', () => {
            const id = this.input.origin?.sessionID ?? (this.data?.kind === 'dispatched' ? this.data.dispatched.sessionID
                : this.data?.kind === 'called' ? this.data.run.childSessionID : undefined);
            if (id) this.context.notices?.open(id);
        }, true);
        const { t } = this.context.i18n;
        this.external.update(t('chat.dispatchedSession.open'), t('contextTooltips.chat.dispatchedOpen'));
        return this.external.button;
    }

    dispose() {
        this.details?.dispose();
        this.details = undefined;
        this.sessionNotice?.dispose();
        this.sessionNotice = undefined;
        this.tool?.dispose();
        this.tool = undefined;
        this.external?.dispose();
        this.revert?.dispose();
        this.fork?.dispose();
        this.topicAction?.dispose();
        this.external = this.revert = this.fork = this.topicAction = undefined;
        this.messagingActions = this.notForAgent = undefined;
        this.group = this.actions = this.compactionLine = this.compactionError = undefined;
        this.modelTitle = undefined;
        this.column.replaceChildren();
    }
}
