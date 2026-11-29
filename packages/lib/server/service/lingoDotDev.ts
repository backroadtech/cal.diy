/**
 * BRT Scheduler: External AI translation intentionally disabled.
 * Native interface localization remains independent of this service.
 */
export class LingoDotDevService {
  static async localizeText(
    _text: string,
    _sourceLocale: string,
    _targetLocale: string
  ): Promise<string | null> {
    return null;
  }

  static async batchLocalizeText(
    _text: string,
    _sourceLocale: string,
    _targetLocales: string[]
  ): Promise<string[]> {
    return [];
  }

  static async localizeTexts(
    texts: string[],
    _sourceLocale: string,
    _targetLocale: string
  ): Promise<string[]> {
    return texts;
  }
}
