import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { AboutPage } from "./pages/about";
import { PrivacyPolicy, TermsOfService } from "./pages/legal";
import "bootstrap-icons/font/bootstrap-icons.css";
import "./index.css";

const rootEl = document.getElementById("root");
if (!rootEl) throw new Error("Root element #root not found");

// The public static pages route by path; everything else is the app. A tiny
// switch keeps us from pulling in a full router for three pages.
function routeFor(path: string) {
  if (path === "/about") return <AboutPage />;
  if (path === "/privacy-policy") return <PrivacyPolicy />;
  if (path === "/terms-of-service") return <TermsOfService />;
  return <App />;
}

createRoot(rootEl).render(
  <StrictMode>{routeFor(window.location.pathname)}</StrictMode>,
);
