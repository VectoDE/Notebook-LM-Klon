import { WORKSPACE_VERSION } from "@notebook-lm/shared";
import type { FunctionComponent } from "react";
import { WorkspaceLayout } from "@/components/layout/index.js";
import {
  LazyFlashcardsViewer as FlashcardsViewer,
  LazyMindmapViewer as MindmapViewer,
  LazyQuizViewer as QuizViewer
} from "@/components/lazy/index.js";
import { PrivacyCenter } from "@/components/panels/index.js";
import { readGtmId } from "@/config/index.js";
import { DEFAULT_FLASHCARDS, DEFAULT_MINDMAP, DEFAULT_QUIZ } from "@/data/index.js";
import type { GtmGlobal } from "@/services/analytics/gtm.js";
import { gtmConsentHandler } from "@/services/analytics/index.js";

/** Einwilligung nur abfragen, wenn ein optionaler Dienst eingerichtet ist (Issue #261). */
const OPTIONAL_SERVICES_CONFIGURED = readGtmId(import.meta.env.VITE_GTM_ID) !== null;
// Stabiler Handler: lädt Google Tag Manager erst nach Einwilligung (Issue #260)
const HANDLE_CONSENT = gtmConsentHandler(import.meta.env.VITE_GTM_ID, globalThis as GtmGlobal);

export interface AppProps {
  readonly initialTool?: "overview" | "mindmap" | "flashcards" | "quiz" | undefined;
  readonly mode?: "legacy" | "workspace" | undefined;
}

export const App: FunctionComponent<AppProps> = ({
  initialTool = "overview",
  mode = "legacy"
}: AppProps = {}) => {
  if (mode === "workspace") {
    // WorkspaceLayout bringt Kopfzeile (banner) und main selbst mit
    return (
      <>
        <PrivacyCenter
          optionalServicesConfigured={OPTIONAL_SERVICES_CONFIGURED}
          onConsentChange={HANDLE_CONSENT}
        />
        <WorkspaceLayout initialTool={initialTool} />
      </>
    );
  }

  const currentTool = initialTool;

  return (
    <main aria-labelledby="app-title">
      <header>
        <h1 id="app-title">RelationNotes</h1>
        <p>
          Version {WORKSPACE_VERSION} – Bereit für Forschung, Quellenanalyse, Wissengraphen und
          Studio-Synthese.
        </p>

        {/* Studio Tools Navigation */}
        <nav
          aria-label="Studio Werkzeuge"
          style={{ display: "flex", gap: "8px", margin: "16px 0" }}
        >
          <a
            href="#overview"
            aria-current={currentTool === "overview" ? "page" : undefined}
            style={{ minHeight: "44px", padding: "10px 12px", textDecoration: "none" }}
          >
            Übersicht
          </a>
          <a
            href="#mindmap"
            aria-current={currentTool === "mindmap" ? "page" : undefined}
            style={{ minHeight: "44px", padding: "10px 12px", textDecoration: "none" }}
          >
            Mindmap
          </a>
          <a
            href="#flashcards"
            aria-current={currentTool === "flashcards" ? "page" : undefined}
            style={{ minHeight: "44px", padding: "10px 12px", textDecoration: "none" }}
          >
            Lernkarten
          </a>
          <a
            href="#quiz"
            aria-current={currentTool === "quiz" ? "page" : undefined}
            style={{ minHeight: "44px", padding: "10px 12px", textDecoration: "none" }}
          >
            Quiz
          </a>
        </nav>
      </header>

      {currentTool === "mindmap" && (
        <MindmapViewer rootNode={DEFAULT_MINDMAP} title="Studio: Wissens-Mindmap" />
      )}
      {currentTool === "flashcards" && (
        <FlashcardsViewer cards={DEFAULT_FLASHCARDS} title="Studio: Spaced-Repetition Lernkarten" />
      )}
      {currentTool === "quiz" && (
        <QuizViewer questions={DEFAULT_QUIZ} title="Studio: Interaktives Quiz" />
      )}
    </main>
  );
};
