import { createRoot, type Root } from "react-dom/client";
import "./widget-font.ts";
import { supportBasePath } from "./support-base.ts";
import { ConversationSession } from "./ui/conversation-session.ts";
import { SupportWidget } from "./ui/App.tsx";
import { SupportSourceOrigin } from "./ui/SourceText.tsx";
import widgetStyles from "./style.css?inline";

const tagName = "loopp-support";

class SupportElement extends HTMLElement {
    private root?: Root;

    connectedCallback() {
        if (this.root) return;
        const shadow = this.shadowRoot ?? this.attachShadow({ mode: "open" });
        const mount = this.ownerDocument.createElement("div");
        let basePath: string;
        try {
            basePath = supportBasePath(this.getAttribute("base-path"));
        } catch {
            mount.textContent = "Support is not configured.";
            mount.setAttribute("role", "status");
            shadow.replaceChildren(mount);
            return;
        }
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(widgetStyles);
        shadow.adoptedStyleSheets = [sheet];
        shadow.replaceChildren(mount);
        const session = new ConversationSession({
            basePath,
            storage: {
                getItem: key => sessionStorage.getItem(key),
                setItem: (key, value) => sessionStorage.setItem(key, value),
                removeItem: key => sessionStorage.removeItem(key)
            }
        });
        this.root = createRoot(mount);
        const launcherLabel = this.getAttribute("launcher-label")?.trim().slice(0, 64) || undefined;
        this.root.render(<SupportSourceOrigin.Provider value={location.origin + basePath}>
            <SupportWidget session={session} launcherLabel={launcherLabel}
                initialOpen={this.hasAttribute("initial-open")} calendarPreview={this.hasAttribute("calendar-preview")}/>
        </SupportSourceOrigin.Provider>);
    }

    disconnectedCallback() {
        // Moving the element within the page should not restart a live session.
        queueMicrotask(() => {
            if (this.isConnected) return;
            this.root?.unmount();
            this.root = undefined;
        });
    }
}

if (!customElements.get(tagName)) customElements.define(tagName, SupportElement);
