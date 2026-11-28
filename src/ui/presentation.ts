export type ChatPresentation = "panel" | "sheet" | "fullscreen";
export type Presentation = ChatPresentation | "voice";
export interface Viewport { width: number; height: number; top: number; visibleWidth: number; left: number }
export interface PresentationState { open: boolean; mode: Presentation; returnMode: ChatPresentation }
export type PresentationEvent = { type: "open" | "expand" | "collapse" | "voice" | "end" | "close" | "viewport"; viewport: Viewport };
const mobile = (v: Viewport) => v.width <= 760;
export const initialChat = (v: Viewport): ChatPresentation => mobile(v) ? v.height <= 620 ? "fullscreen" : "sheet" : "panel";
function compatible(mode: ChatPresentation, v: Viewport): ChatPresentation {
  return mode === "panel" || !mobile(v) || v.height <= 620 ? initialChat(v) : mode;
}
export function presentation(state: PresentationState, event: PresentationEvent): PresentationState {
  const v = event.viewport;
  switch (event.type) {
    case "open": return { ...state, open: true, mode: initialChat(v), returnMode: initialChat(v) };
    case "close": return { ...state, open: false, mode: compatible(state.returnMode, v) };
    case "voice": return { open: true, mode: "voice", returnMode: state.mode === "voice" ? state.returnMode : compatible(state.mode, v) };
    case "end": return { ...state, mode: compatible(state.returnMode, v) };
    case "expand": return state.mode === "voice" ? state : { ...state, mode: mobile(v) ? "fullscreen" : "panel" };
    case "collapse": return state.mode === "voice" ? state : { ...state, mode: initialChat(v) };
    case "viewport": return { ...state, mode: state.mode === "voice" ? "voice" : compatible(state.mode, v), returnMode: compatible(state.returnMode, v) };
  }
}
export function desktopSubmit(event: { key: string; shiftKey: boolean; isComposing: boolean; keyCode: number }, v: Viewport) {
  return !mobile(v) && event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229;
}
