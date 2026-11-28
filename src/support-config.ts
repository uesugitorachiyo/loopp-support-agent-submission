export interface SupportConfig {
    brand: string;
    product: string;
    language: string;
    starterQuestions?: string[];
    dentalPreview?: "scripted" | "live" | "live-deepseek" | "local-qwen" | "local-qwen-semantic" | "unavailable";
    localVoice?: true;
    englishOnly?: true;
}
export const DEFAULT_SUPPORT_CONFIG: SupportConfig = { brand: "Support", product: "", language: "en" };
export const DEFAULT_STARTER_QUESTIONS = [
    "What happens to my access if I cancel?",
    "How long can I export my data after cancellation?",
    "What is the refund deadline for an annual subscription bought during a trial?"
];
export function supportConfig(input: unknown): SupportConfig {
    try {
        const value = typeof input === "string" ? JSON.parse(input) : input;
        if (!value || typeof value !== "object" || typeof value.brand !== "string" || !value.brand.trim() || value.brand.length > 64 || typeof value.product !== "string" || value.product.length > 120 || typeof value.language !== "string" || !/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(value.language) || /[\u0000-\u001f<>]/.test(value.brand + value.product))
            return { ...DEFAULT_SUPPORT_CONFIG };
        const questions = value.starterQuestions;
        const starterQuestions = Array.isArray(questions) && questions.length === 3
            && questions.every(text => typeof text === "string" && text.trim().length > 0
                && text.length <= 110 && !/[\u0000-\u001f<>]/.test(text))
            && new Set(questions.map(text => text.trim().toLowerCase())).size === 3
            ? questions.map(text => text.trim()) : undefined;
        const dentalPreview = ["scripted", "live", "live-deepseek", "local-qwen", "local-qwen-semantic", "unavailable"].includes(value.dentalPreview)
            ? value.dentalPreview as SupportConfig["dentalPreview"] : undefined;
        return { brand: value.brand.trim(), product: value.product.trim(), language: value.language,
            ...(starterQuestions ? { starterQuestions } : {}), ...(dentalPreview ? { dentalPreview } : {}),
            ...(value.englishOnly === true ? {englishOnly:true} : {}),
            ...((dentalPreview === "local-qwen" || dentalPreview === "local-qwen-semantic") && value.localVoice === true ? {localVoice:true} : {}) };
    }
    catch {
        return { ...DEFAULT_SUPPORT_CONFIG };
    }
}
