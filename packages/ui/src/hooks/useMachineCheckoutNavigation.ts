import React from 'react';
import { create } from 'zustand';
import { captureRuntimeInstance } from '@/lib/runtime-switch';
import { useSessionDisplayStore } from '@/stores/useSessionDisplayStore';
import { useUIStore } from '@/stores/useUIStore';

type CheckoutReveal = {
  projectId: string;
  isCurrentRuntime: () => boolean;
};

const useMachineCheckoutReveal = create<{ request: CheckoutReveal | null }>(() => ({ request: null }));

export const revealMachineCheckout = (project: { id: string }, _checkout: string): void => {
  const display = useSessionDisplayStore.getState();
  if (display.sidebarViewMode === 'timeline') display.setSidebarViewMode('projects');
  if (display.projectDisplayMode === 'single') display.setSingleProjectId(project.id);
  useUIStore.getState().setSidebarOpen(true);
  useUIStore.getState().setSettingsDialogOpen(false);
  useMachineCheckoutReveal.setState({ request: { projectId: project.id, isCurrentRuntime: captureRuntimeInstance() } });
};

export const useOnMachineCheckoutReveal = (onReveal: () => void): void => {
  const handle = React.useRef(onReveal);
  handle.current = onReveal;
  React.useEffect(() => useMachineCheckoutReveal.subscribe(({ request }) => {
    if (request?.isCurrentRuntime()) handle.current();
  }), []);
};
