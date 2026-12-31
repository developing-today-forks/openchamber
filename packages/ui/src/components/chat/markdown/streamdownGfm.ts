import { defaultRemarkPlugins } from 'streamdown';
import type { Pluggable, Plugin } from 'unified';

export const strictTildes = { singleTilde: false } as const;
type GfmPluginOptions = { singleTilde?: boolean };
const gfmEntry = defaultRemarkPlugins.gfm as [Plugin, GfmPluginOptions];
export const remarkPluginsWithoutSingleTilde: Pluggable[] = [
  [gfmEntry[0], strictTildes],
  ...Object.values(defaultRemarkPlugins).filter((plugin) => plugin !== defaultRemarkPlugins.gfm),
];
