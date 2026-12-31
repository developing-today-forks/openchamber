import type { DesktopSettings } from '@/lib/settings/registry';

export interface ProjectEntry {
  id: string;
  path: string;
  membershipVersion?: number;
  label?: string;
  labelSource?: 'auto' | 'manual';
  icon?: string | null;
  iconImage?: {
    mime: string;
    updatedAt: number;
    source: 'custom' | 'auto';
  } | null;
  iconBackground?: string | null;
  color?: string | null;
  defaultAgent?: string;
  defaultModel?: string;
  defaultVariant?: string;
  addedAt?: number;
  lastOpenedAt?: number;
  sidebarCollapsed?: boolean;
  /** Keeps this project's sessions out of the In work zone. Absent means shown. */
  hiddenFromWork?: boolean;
  /** Keeps this project out of the List view's All sessions. Absent means shown. */
  hiddenFromAllSessions?: boolean;
}

export type SettingsUpdatePayload = Partial<DesktopSettings> & {
  removedProjectIds?: string[];
  projectAdditions?: Record<string, number>;
  projectRemovals?: Record<string, number>;
};
