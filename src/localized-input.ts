// Replaced by Wrangler for the English-only hosted trial. Local builds
// retain their language fixtures and deterministic parsing.
declare const LOOPP_ENGLISH_ONLY_BUNDLE: boolean | undefined;

export function normalizeLocalTime(value: string): string {
    if (typeof LOOPP_ENGLISH_ONLY_BUNDLE !== "undefined" && LOOPP_ENGLISH_ONLY_BUNDLE) return value;
    if (value === "正午") return "noon";
    if (value === "真夜中") return "midnight";
    const match = /^(午前|午後)?\s*(1[0-2]|[1-9]|十一|十二|[一二三四五六七八九十])時(半)?$/.exec(value);
    if (!match) return value;
    const [, period, hour, half] = match;
    const number = Number(hour) || "一 二 三 四 五 六 七 八 九 十 十一 十二".split(" ").indexOf(hour) + 1;
    return String(number) + (half ? ":30" : "") + (period === "午前" ? "am" : period === "午後" ? "pm" : "");
}

export function localTimePeriod(text: string): "am" | "pm" | undefined {
    if (typeof LOOPP_ENGLISH_ONLY_BUNDLE !== "undefined" && LOOPP_ENGLISH_ONLY_BUNDLE) return;
    return text === "午前" ? "am" : text === "午後" ? "pm" : undefined;
}

export function localFridayAfterNext(text: string): RegExpExecArray | null {
    if (typeof LOOPP_ENGLISH_ONLY_BUNDLE !== "undefined" && LOOPP_ENGLISH_ONLY_BUNDLE) return null;
    return /^再来週の金曜日(?:の)?\s*(.*)$/u.exec(text);
}

export function localHesitation(text: string): boolean {
    if (typeof LOOPP_ENGLISH_ONLY_BUNDLE !== "undefined" && LOOPP_ENGLISH_ONLY_BUNDLE) return false;
    return /^(?:(?:ああ|うーん|えーと)[、, ]*)?(?:どうしよう(?:かな)?|(?:こっち|そっち|これ|それ)にしようかな|まだ決めてない|少し考えます)[。？]?$/.test(text);
}

export function normalizeLocalWeekdays(text: string, weekdays: string[]): string {
    if (typeof LOOPP_ENGLISH_ONLY_BUNDLE !== "undefined" && LOOPP_ENGLISH_ONLY_BUNDLE) return text;
    return text.replace(/([月火水木金土日])曜(?:日)?/g, (_, day: string) => weekdays["月火水木金土日".indexOf(day)])
        .replace(/(?:、|,)\s*(?:でも|やっぱり)|でも|やっぱり/g, " actually ")
        .replace(/再来週/g, " the week after next ").replace(/来週/g, " next week ")
        .replace(/か(?=\s*(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))/g, " or ")
        .replace(/(?:かな|かも|にしようかな|にします|でお願いします|でしょうか|ですね)[。？]?$/, "")
        .replace(/[。？]/g, " ");
}

export function localHelpIntent(text: string): "capabilities" | "greeting" | "connection_check" | undefined {
    if (typeof LOOPP_ENGLISH_ONLY_BUNDLE !== "undefined" && LOOPP_ENGLISH_ONLY_BUNDLE) return;
    if (/^(?:何ができますか|何を聞けますか|使い方を教えて)[?.!\u3002\uFF1F]*$/.test(text)) return "capabilities";
    if (/^(?:こんにちは|はじめまして)[?.!\u3002\uFF1F]*$/.test(text)) return "greeting";
    if (/^聞こえますか[?.!\u3002\uFF1F]*$/.test(text)) return "connection_check";
}
