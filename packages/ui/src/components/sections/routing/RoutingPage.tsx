import React from 'react';
import { ModelSelector } from '@/components/sections/agents/ModelSelector';
import { AgentSelector } from '@/components/sections/commands/AgentSelector';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ProseTextarea } from '@/components/ui/prose-field';
import { Switch } from '@/components/ui/switch';
import { Icon } from '@/components/icon/Icon';
import { cn } from '@/lib/utils';
import {
  SETTINGS_DESCRIPTION_CLASS,
  SETTINGS_FIELDS_STACK_CLASS,
  SETTINGS_HELPER_CLASS,
  SETTINGS_OPTION_STACK_CLASS,
  SettingsCheckboxRow,
  SettingsFieldRow,
  SettingsSection,
  SettingsStackedField,
  SettingsTwoColumn,
} from '@/components/sections/shared/SettingsSection';
import { SettingsPageLayout } from '@/components/sections/shared/SettingsPageLayout';
import { isPrimaryMode } from '@/components/chat/mobileControlsUtils';
import { useI18n } from '@/lib/i18n';
import { reportSettingsSaveState } from '@/lib/persistence';
import { getRuntimeKey } from '@/lib/runtime-switch';
import type { RoutingCategory, RoutingConfig } from '@/lib/routing/routingApi';
import { useConfigStore } from '@/stores/useConfigStore';
import { modelVariantNames } from '@/lib/modelVariants';
import { useRoutingStore } from '@/stores/useRoutingStore';
import { JevAccessNote } from '@/components/sections/classification/JevAccessNote';
import { ModelPoolsSection } from '@/components/sections/routing/ModelPoolsSection';
import { PlansSection } from '@/components/sections/routing/PlansSection';
import { RouteRulesSection } from '@/components/sections/routing/RouteRulesSection';
import { useRoutingPageViewStore, type RoutingTab } from '@/components/sections/routing/routingTabs';
import { SortableTabsStrip, type SortableTabsStripItem } from '@/components/ui/sortable-tabs-strip';
import { useUIStore } from '@/stores/useUIStore';
import { useFallbackPrefill } from '@/hooks/useFallbackPrefill';

const SAVE_DEBOUNCE_MS = 500;


const isStoredFormOf = (server: RoutingConfig, draft: RoutingConfig): boolean => {
  const trimmed = (config: RoutingConfig) => JSON.stringify({
    ...config,
    categories: config.categories.map((category) => ({ ...category, name: category.name.trim(), description: category.description.trim() })),
  });
  return trimmed(server) === trimmed(draft);
};

const slugify = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64);

const useModelVariants = (providerID: string | null | undefined, modelID: string | null | undefined): string[] => {
  const providers = useConfigStore((state) => state.providers);
  return React.useMemo(() => {
    if (!providerID || !modelID) return [];
    const provider = providers.find((entry) => entry.id === providerID);
    const model = provider?.models.find((entry) => entry.id === modelID);
    return modelVariantNames(model);
  }, [modelID, providerID, providers]);
};

const knownVariant = (value: string | null | undefined, variants: string[]): string | null => (
  value && (variants.length === 0 || variants.includes(value)) ? value : null
);


const CategoryRow: React.FC<{
  category: RoutingCategory;
  expanded: boolean;
  onToggle: () => void;
  onChange: (patch: Partial<RoutingCategory>) => void;
  onReset: (() => void) | null;
  onRemove: () => void;
}> = ({ category, expanded, onToggle, onChange, onReset, onRemove }) => {
  const { t } = useI18n();
  const variants = useModelVariants(category.model?.providerID, category.model?.modelID);
  const shownVariant = knownVariant(category.variant, variants);
  const modelLabel = category.model
    ? `${category.model.modelID}${shownVariant ? ` / ${shownVariant}` : ''}`
    : t('settings.routing.model.useFallback');
  const summary = [modelLabel, category.agent].filter(Boolean).join(' · ');
  return (
    <div className={cn('py-1', !category.enabled && 'opacity-60')}>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1 py-1.5 text-start [&_svg]:hover:text-foreground oc-control-focus outline-none"
        >
          <Icon name="arrow-down-s" className={cn('size-4 flex-shrink-0 text-muted-foreground transition-[color,transform] duration-150 motion-reduce:transition-none', !expanded && '-rotate-90 rtl:rotate-90')} />
          <span className="typography-ui-label font-medium text-foreground truncate">{category.name || category.id}</span>
          <span className="typography-meta text-muted-foreground truncate">{summary}</span>
        </button>
        <Switch
          checked={category.enabled}
          onCheckedChange={(checked) => onChange({ enabled: checked })}
          aria-label={t('settings.routing.category.enabledAria', { name: category.name })}
        />
      </div>
      {expanded ? (
        <div className="space-y-4 px-1 pb-4 pt-2">
          <SettingsTwoColumn>
            <SettingsStackedField label={t('settings.routing.category.name')} controlClassName="max-w-none">
              <Input
                value={category.name}
                onChange={(event) => onChange({ name: event.target.value })}
                aria-label={t('settings.routing.category.name')}
                className="w-full"
                maxLength={60}
              />
            </SettingsStackedField>
            <SettingsStackedField label={t('settings.routing.category.agent')} info={t('settings.routing.category.agentInfo')} controlClassName="max-w-none">
              <AgentSelector
                agentName={category.agent ?? ''}
                onChange={(agentName) => onChange({ agent: agentName || null })}
                filter={(agent) => isPrimaryMode(agent.mode)}
              />
            </SettingsStackedField>
            <SettingsStackedField label={t('settings.routing.category.model')} info={t('settings.routing.category.modelInfo')} controlClassName="max-w-none">
              <ModelSelector
                providerId={category.model?.providerID ?? ''}
                modelId={category.model?.modelID ?? ''}
                onChange={(providerID, modelID) => onChange({ model: providerID && modelID ? { providerID, modelID } : null, variant: null })}
                variant={category.variant}
                onVariantChange={(variant) => onChange({ variant: variant ?? null })}
                placeholder={t('settings.routing.model.useFallback')}
              />
            </SettingsStackedField>
          </SettingsTwoColumn>
          <SettingsStackedField
            label={t('settings.routing.category.description')}
            info={t('settings.routing.category.descriptionInfo')}
            controlClassName="max-w-none"
          >
            <ProseTextarea
              value={category.description}
              onChange={(event) => onChange({ description: event.target.value })}
              aria-label={t('settings.routing.category.description')}
              rows={5}
              maxLength={2000}
              className="w-full"
            />
          </SettingsStackedField>
          <div className="flex flex-wrap items-center gap-2">
            {onReset ? (
              <Button size="sm" variant="outline" onClick={onReset}>{t('settings.routing.category.reset')}</Button>
            ) : null}
            <Button size="sm" variant="ghost" onClick={onRemove}>{t('settings.routing.category.remove')}</Button>
          </div>
        </div>
      ) : null}
    </div>
  );
};

const DEFAULT_STICKINESS = { enabled: true, enterTurns: 2, exitTurns: 3, strongConfidence: 0.9 };

/**
 * The sections as tabs, and the choice to show them all on one page. Tabs
 * jump to their section on the one page, so both shapes are one control.
 */
const RoutingSectionTabs: React.FC = () => {
  const { t } = useI18n();
  const tab = useRoutingPageViewStore((state) => state.tab);
  const setTab = useRoutingPageViewStore((state) => state.setTab);
  const showAllOnOnePage = useRoutingPageViewStore((state) => state.showAllOnOnePage);
  const setShowAllOnOnePage = useRoutingPageViewStore((state) => state.setShowAllOnOnePage);
  // Five labels do not fit a phone's width, and fitting them cut each to a
  // few letters, so there the strip scrolls with every label whole.
  const isMobile = useUIStore((state) => state.isMobile);
  const items = React.useMemo<SortableTabsStripItem[]>(() => [
    { id: 'auto', label: t('settings.routing.auto.title') },
    { id: 'rules', label: t('settings.rules.title') },
    { id: 'pools', label: t('settings.pools.title') },
    { id: 'plans', label: t('settings.routing.plans.title') },
    { id: 'categories', label: t('settings.routing.categories.title') },
  ], [t]);
  const select = (id: RoutingTab) => {
    setTab(id);
    if (showAllOnOnePage) document.getElementById(`routing-${id}`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  };
  const onSelectTab = (id: string) => {
    // SAFETY: the strip only reports the ids of the items this page gave it, all of them RoutingTab.
    select(id as RoutingTab);
  };
  return (
    <div className="mb-6 space-y-3">
      <SortableTabsStrip
        items={items}
        activeId={tab}
        onSelect={onSelectTab}
        layoutMode={isMobile ? 'scrollable' : 'fit'}
        variant="active-pill"
      />
      <SettingsCheckboxRow
        checked={showAllOnOnePage}
        onChange={setShowAllOnOnePage}
        label={t('settings.routing.view.showAll')}
        ariaLabel={t('settings.routing.view.showAll')}
      />
    </div>
  );
};

const TURNS_COMMIT_DELAY_MS = 600;

/**
 * A whole number of prompts, 1 to 10. The field keeps the text being typed, so it can be cleared
 * and retyped. A valid number is saved once typing pauses, so "1" on the way to "10" is never saved,
 * and leaving the field restores the saved number if what is shown was not valid.
 */
const TurnsInput: React.FC<{ value: number; ariaLabel: string; onChange: (turns: number) => void }> = ({ value, ariaLabel, onChange }) => {
  const [text, setText] = React.useState(String(value));
  const editingRef = React.useRef(false);
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const onChangeRef = React.useRef(onChange);
  onChangeRef.current = onChange;
  const valueRef = React.useRef(value);
  valueRef.current = value;
  React.useEffect(() => {
    if (!editingRef.current) setText(String(value));
  }, [value]);
  React.useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);
  const commit = (raw: string) => {
    const turns = Number(raw);
    if (raw !== '' && Number.isInteger(turns) && turns >= 1 && turns <= 10 && turns !== valueRef.current) onChangeRef.current(turns);
  };
  return (
    <Input
      type="number"
      min={1}
      max={10}
      step={1}
      value={text}
      aria-label={ariaLabel}
      className="h-8 w-24 rounded-md px-3"
      onFocus={() => { editingRef.current = true; }}
      onBlur={() => {
        editingRef.current = false;
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = null;
        commit(text);
        setText(/^\d+$/.test(text) && Number(text) >= 1 && Number(text) <= 10 ? text : String(value));
      }}
      onChange={(event) => {
        const raw = event.target.value;
        setText(raw);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => { timerRef.current = null; commit(raw); }, TURNS_COMMIT_DELAY_MS);
      }}
    />
  );
};

export const RoutingPage: React.FC = () => {
  const { t } = useI18n();
  const available = useRoutingStore((state) => state.available);
  const autoReady = useRoutingStore((state) => state.autoReady);
  const serverConfig = useRoutingStore((state) => state.config);
  const builtins = useRoutingStore((state) => state.builtins);
  const loaded = useRoutingStore((state) => state.loaded);
  const loadError = useRoutingStore((state) => state.loadError);
  const load = useRoutingStore((state) => state.load);
  const saveConfig = useRoutingStore((state) => state.saveConfig);
  const tab = useRoutingPageViewStore((state) => state.tab);
  const showAllOnOnePage = useRoutingPageViewStore((state) => state.showAllOnOnePage);
  const shows = (section: RoutingTab) => showAllOnOnePage || tab === section;

  const [draft, setDraft] = React.useState<RoutingConfig | null>(serverConfig);
  const [newCategoryName, setNewCategoryName] = React.useState('');
  const [expandedId, setExpandedId] = React.useState<string | null>(null);
  const pendingRef = React.useRef<{ config: RoutingConfig; runtimeKey: string } | null>(null);
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveChainRef = React.useRef<Promise<void>>(Promise.resolve());
  const savesInFlightRef = React.useRef(0);

  React.useEffect(() => {
    void load();
  }, [load]);

  React.useEffect(() => {
    if (pendingRef.current || savesInFlightRef.current > 0) return;
    setDraft((current) => (current && serverConfig && isStoredFormOf(serverConfig, current) ? current : serverConfig));
  }, [serverConfig]);

  const flush = React.useCallback(() => {
    const pending = pendingRef.current;
    if (!pending) return;
    pendingRef.current = null;
    if (pending.runtimeKey !== getRuntimeKey()) return;
    savesInFlightRef.current += 1;
    reportSettingsSaveState('saving');
    saveChainRef.current = saveChainRef.current.then(async () => {
      try {
        if (pending.runtimeKey !== getRuntimeKey()) {
          reportSettingsSaveState('saved');
          return;
        }
        await saveConfig(pending.config);
        reportSettingsSaveState('saved');
      } catch {
        reportSettingsSaveState('error');
      } finally {
        savesInFlightRef.current -= 1;
      }
    });
  }, [saveConfig]);

  React.useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    flush();
  }, [flush]);

  const settingsDefaultModel = useConfigStore((state) => state.settingsDefaultModel);
  const settingsDefaultVariant = useConfigStore((state) => state.settingsDefaultVariant);
  const update = React.useCallback((mutate: (config: RoutingConfig) => RoutingConfig) => {
    setDraft((current) => {
      if (!current) return current;
      const next = mutate(current);
      pendingRef.current = { config: next, runtimeKey: getRuntimeKey() };
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => { timerRef.current = null; flush(); }, SAVE_DEBOUNCE_MS);
      return next;
    });
  }, [flush]);

  // Servers from before the setting send none: the defaults they behave as.
  const stickiness = draft?.stickiness ?? DEFAULT_STICKINESS;
  const updateStickiness = (patch: Partial<typeof DEFAULT_STICKINESS>) => {
    update((config) => ({ ...config, stickiness: { ...(config.stickiness ?? DEFAULT_STICKINESS), ...patch } }));
  };
  const chooseFallback = useFallbackPrefill(loaded, serverConfig, settingsDefaultModel, settingsDefaultVariant, update);

  const updateCategory = React.useCallback((id: string, patch: Partial<RoutingCategory>) => {
    update((config) => ({ ...config, categories: config.categories.map((category) => (category.id === id ? { ...category, ...patch } : category)) }));
  }, [update]);

  const addCategory = () => {
    const name = newCategoryName.trim();
    if (!name || !draft) return;
    const base = slugify(name) || `category-${Date.now()}`;
    let id = base;
    let counter = 2;
    while (draft.categories.some((category) => category.id === id)) id = `${base}-${counter++}`;
    update((config) => ({
      ...config,
      categories: [...config.categories, { id, builtin: false, enabled: true, name, description: '', model: null, variant: null, agent: null }],
    }));
    setNewCategoryName('');
    setExpandedId(id);
  };

  const resetCategory = (id: string) => {
    const builtin = builtins.find((entry) => entry.id === id);
    if (!builtin) return;
    updateCategory(id, { name: builtin.name, description: builtin.description, model: null, variant: null, agent: null, enabled: true });
  };

  const restoreCategory = (id: string) => {
    const builtin = builtins.find((entry) => entry.id === id);
    if (!builtin) return;
    update((config) => ({
      ...config,
      categories: [...config.categories, { id, builtin: true, enabled: true, name: builtin.name, description: builtin.description, model: null, variant: null, agent: null }],
    }));
  };

  const removeCategory = (id: string) => {
    update((config) => ({ ...config, categories: config.categories.filter((category) => category.id !== id) }));
  };

  const enabledCount = draft?.categories.filter((category) => category.enabled).length ?? 0;
  const removedBuiltins = builtins.filter((builtin) => !draft?.categories.some((category) => category.id === builtin.id));

  const readinessText = !draft?.enabled
      ? t('settings.routing.status.disabled')
      : !draft.fallback
        ? t('settings.routing.status.noFallback')
        : enabledCount < 2
          ? t('settings.routing.status.tooFewCategories')
          : autoReady
            ? t('settings.routing.status.ready')
            : t('settings.routing.status.notReady');

  return (
    <SettingsPageLayout
      title={t('settings.page.routing.title')}
      namedBySidebar
      showSaveStatus
    >
      {loadError ? <p className={SETTINGS_DESCRIPTION_CLASS}>{t('settings.routing.loadError', { error: loadError })}</p> : null}
      {!loaded || !draft ? null : !available ? (
        <p className={SETTINGS_DESCRIPTION_CLASS}>{t('settings.routing.unavailable')}</p>
      ) : (
        <>
          <RoutingSectionTabs />
          <div className={cn(!showAllOnOnePage && '[&_section:first-of-type]:border-t-0 [&_section:first-of-type]:pt-0')}>
            {shows('auto') ? (
              <div id="routing-auto">
          <SettingsSection title={t('settings.routing.auto.title')}>
            <div className={SETTINGS_FIELDS_STACK_CLASS}>
              <JevAccessNote />
              <div className={SETTINGS_OPTION_STACK_CLASS}>
                <SettingsCheckboxRow
                  settingsItem="routing.enabled"
                  checked={draft.enabled}
                  onChange={(checked) => update((config) => ({ ...config, enabled: checked }))}
                  label={t('settings.routing.auto.enable')}
                  ariaLabel={t('settings.routing.auto.enable')}
                  info={t('settings.routing.auto.enableInfo')}
                />
                {draft.preserveCache === undefined ? null : (
                  <SettingsCheckboxRow
                    settingsItem="routing.preserve-cache"
                    checked={draft.preserveCache}
                    onChange={(checked) => update((config) => ({ ...config, preserveCache: checked }))}
                    label={t('settings.routing.auto.preserveCache')}
                    ariaLabel={t('settings.routing.auto.preserveCache')}
                    info={t('settings.routing.auto.preserveCacheInfo')}
                  />
                )}
                    </div>
                    <p className={SETTINGS_HELPER_CLASS}>{readinessText}</p>
                    <SettingsFieldRow
                      settingsItem="routing.fallback-model"
                      label={t('settings.routing.auto.fallbackModel')}
                      info={t('settings.routing.auto.fallbackModelInfo')}
                    >
                      <ModelSelector
                        providerId={draft.fallback?.model.providerID ?? ''}
                        modelId={draft.fallback?.model.modelID ?? ''}
                        onChange={chooseFallback}
                        variant={draft.fallback?.variant ?? undefined}
                        onVariantChange={(variant) => update((config) => (config.fallback ? { ...config, fallback: { ...config.fallback, variant: variant ?? null } } : config))}
                        placeholder={t('settings.routing.model.placeholder')}
                      />
                    </SettingsFieldRow>
                    <div className={SETTINGS_OPTION_STACK_CLASS}>
                      <SettingsCheckboxRow
                        settingsItem="routing.stickiness"
                        checked={stickiness.enabled}
                        onChange={(checked) => updateStickiness({ enabled: checked })}
                        label={t('settings.routing.stickiness.enable')}
                        ariaLabel={t('settings.routing.stickiness.enable')}
                        info={t('settings.routing.stickiness.enableInfo')}
                      />
                    </div>
                    {stickiness.enabled ? (
                      <>
                        <SettingsFieldRow
                          settingsItem="routing.stickiness-enter"
                          label={t('settings.routing.stickiness.enterTurns')}
                          info={t('settings.routing.stickiness.enterTurnsInfo')}
                        >
                          <TurnsInput
                            value={stickiness.enterTurns}
                            ariaLabel={t('settings.routing.stickiness.enterTurns')}
                            onChange={(enterTurns) => updateStickiness({ enterTurns })}
                          />
                        </SettingsFieldRow>
                        <SettingsFieldRow
                          settingsItem="routing.stickiness-exit"
                          label={t('settings.routing.stickiness.exitTurns')}
                          info={t('settings.routing.stickiness.exitTurnsInfo')}
                        >
                          <TurnsInput
                            value={stickiness.exitTurns}
                            ariaLabel={t('settings.routing.stickiness.exitTurns')}
                            onChange={(exitTurns) => updateStickiness({ exitTurns })}
                          />
                        </SettingsFieldRow>
                      </>
                    ) : null}
                  </div>
                </SettingsSection>
              </div>
            ) : null}

            {shows('rules') ? <div id="routing-rules"><RouteRulesSection /></div> : null}
            {shows('pools') ? <div id="routing-pools"><ModelPoolsSection routing={{ config: draft, update }} /></div> : null}
            {shows('plans') ? <div id="routing-plans"><PlansSection /></div> : null}

            {shows('categories') ? (
              <div id="routing-categories">
          <SettingsSection title={t('settings.routing.categories.title')}>
            <div className={SETTINGS_FIELDS_STACK_CLASS}>
              <p className={SETTINGS_HELPER_CLASS}>{t('settings.routing.categories.description')}</p>
              <div className="divide-y divide-edge-muted border-y border-edge-muted">
                {draft.categories.map((category) => (
                  <CategoryRow
                    key={category.id}
                    category={category}
                    expanded={expandedId === category.id}
                    onToggle={() => setExpandedId((current) => (current === category.id ? null : category.id))}
                    onChange={(patch) => updateCategory(category.id, patch)}
                    onReset={category.builtin ? () => resetCategory(category.id) : null}
                    onRemove={() => removeCategory(category.id)}
                  />
                ))}
                    </div>
                    {removedBuiltins.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-2">
                        {removedBuiltins.map((builtin) => (
                          <Button key={builtin.id} size="sm" variant="outline" onClick={() => restoreCategory(builtin.id)}>
                            {t('settings.routing.category.restore', { name: builtin.name })}
                          </Button>
                        ))}
                      </div>
                    ) : null}
                    <SettingsFieldRow label={t('settings.routing.categories.addLabel')} settingsItem="routing.add-category">
                      <div className="flex w-full min-w-0 items-center gap-2">
                        <Input
                          value={newCategoryName}
                          onChange={(event) => setNewCategoryName(event.target.value)}
                          onKeyDown={(event) => { if (event.key === 'Enter') addCategory(); }}
                          placeholder={t('settings.routing.categories.addPlaceholder')}
                          aria-label={t('settings.routing.categories.addLabel')}
                          className="min-w-0 flex-1"
                          maxLength={60}
                        />
                        <Button size="sm" variant="outline" onClick={addCategory} disabled={newCategoryName.trim().length === 0}>
                          {t('settings.routing.categories.add')}
                        </Button>
                      </div>
                    </SettingsFieldRow>
                  </div>
                </SettingsSection>
              </div>
            ) : null}
          </div>
        </>
      )}
    </SettingsPageLayout>
  );
};
