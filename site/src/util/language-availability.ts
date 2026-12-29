import type { SdkLanguageAvailability, SdkLanguageLabel } from '../config/languages'

export function unavailableLanguageText(
  pathname: string,
  label: SdkLanguageLabel,
  availability: Exclude<SdkLanguageAvailability, 'available'>
): string {
  if (availability === 'undocumented') {
    return `This page does not have documentation in ${label} yet`
  }
  if (pathname.includes('/docs/integrations/')) {
    return `This integration is not available for ${label}`
  }
  if (pathname.includes('/docs/user-guide/evals-sdk/')) {
    return `Strands Evals is not available for ${label}`
  }
  if (pathname.includes('/docs/user-guide/shell/')) {
    return `Strands Shell is not available for ${label}`
  }
  return `The ${label} SDK does not implement this feature`
}
