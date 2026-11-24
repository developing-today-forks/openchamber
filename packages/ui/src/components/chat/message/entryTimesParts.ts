import type { Part } from '@/lib/opencode/model';
import { isInvisibleText } from '@/lib/invisibleText';

export const partShowsOwnTimes = (part: Part): boolean => (
  part.type === 'tool'
  || ((part.type === 'text' || part.type === 'reasoning') && !isInvisibleText(part.text))
);
