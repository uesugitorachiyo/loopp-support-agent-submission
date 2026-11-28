export const ENGLISH_ONLY_NOTICE = "This preview supports English. Please try again in English.";

export function containsJapaneseScript(text: string): boolean {
    return /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(text.normalize("NFKC"));
}
