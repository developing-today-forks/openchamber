import type { Theme } from '@/types/theme';
import { resolveSyntaxTokens } from '@/lib/theme/syntax';

export const getMarkdownSyntaxVars = (theme: Theme) => {
  const base = theme.colors.syntax.base;
  const tokens = resolveSyntaxTokens(theme.colors.syntax);
  const status = theme.colors.status;

  const vars: Record<string, string> = {
    '--md-syntax-foreground': base.foreground,
    '--md-syntax-comment': base.comment,
    '--md-syntax-string': base.string,
    '--md-syntax-number': base.number,
    '--md-syntax-keyword': base.keyword,
    '--md-syntax-operator': base.operator,
    '--md-syntax-function': base.function,
    '--md-syntax-type': base.type,
    '--md-syntax-variable': base.variable,
    '--md-syntax-property': tokens.variableProperty ?? base.variable,
    '--md-syntax-inserted': theme.colors.syntax.highlights?.diffAdded ?? status.success,
    '--md-syntax-deleted': theme.colors.syntax.highlights?.diffRemoved ?? status.error,
  };
  for (const [key, value] of Object.entries(tokens)) {
    vars[`--md-token-${key}`] = value;
  }
  return vars;
};
