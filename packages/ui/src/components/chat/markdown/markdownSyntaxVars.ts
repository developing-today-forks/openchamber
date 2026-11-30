import type { Theme } from '@/types/theme';
import { resolveSyntaxTokens } from '@/lib/theme/syntax';

export const getMarkdownSyntaxVars = (theme: Theme) => {
  const base = theme.colors.syntax.base;
  const tokens = resolveSyntaxTokens(theme.colors.syntax);
  const status = theme.colors.status;

  const vars: Record<string, string> = {};
  vars['--md-syntax-foreground'] = base.foreground;
  vars['--md-syntax-comment'] = base.comment;
  vars['--md-syntax-string'] = base.string;
  vars['--md-syntax-number'] = base.number;
  vars['--md-syntax-keyword'] = base.keyword;
  vars['--md-syntax-operator'] = base.operator;
  vars['--md-syntax-function'] = base.function;
  vars['--md-syntax-type'] = base.type;
  vars['--md-syntax-variable'] = base.variable;
  vars['--md-syntax-property'] = tokens.variableProperty ?? base.variable;
  vars['--md-syntax-inserted'] = theme.colors.syntax.highlights?.diffAdded ?? status.success;
  vars['--md-syntax-deleted'] = theme.colors.syntax.highlights?.diffRemoved ?? status.error;
  for (const [key, value] of Object.entries(tokens)) {
    vars[`--md-token-${key}`] = value;
  }
  return vars;
};
