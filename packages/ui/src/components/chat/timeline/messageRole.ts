import type { ChatMessageEntry } from '../lib/turns/types';

export const resolveMessageRole = (message: ChatMessageEntry): string | null => {
    const info = message.info as { clientRole?: string | null; role?: string | null };
    return (typeof info.clientRole === 'string' ? info.clientRole : null)
        ?? (typeof info.role === 'string' ? info.role : null)
        ?? null;
};
