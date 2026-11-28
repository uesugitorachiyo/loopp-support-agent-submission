if (import.meta.env.DEV && new URLSearchParams(location.search).has("fixture"))
    await import("../tests/browser-fixture");
import { StrictMode, createElement } from "react";
import { createRoot } from "react-dom/client";
import { AssessmentHost } from "./ui/AssessmentHost.tsx";
import "./host.css";

const widget = document.createElement("loopp-support");
const calendar = new URLSearchParams(location.search).has("calendar");
widget.toggleAttribute("calendar-preview",calendar);
widget.setAttribute("launcher-label", "Appointment assistant");
widget.toggleAttribute("initial-open", !calendar && new URLSearchParams(location.search).get("support") === "open");
document.body.appendChild(widget);
await import("./widget.tsx");
createRoot(document.getElementById("app")!).render(createElement(StrictMode, null, createElement(AssessmentHost,{calendar})));
