import { defineTool, type BuiltinDomain } from "../define-tool.js";

export const clinicalTrials: BuiltinDomain = {
  connectorId: "mcp_builtin_clinical_trials",
  domain: "clinical_trials",
  name: "clinical-trials",
  displayName: "Clinical Trials",
  description:
    "Search and retrieve ClinicalTrials.gov studies, eligibility criteria, and outcomes.",
  enabledByDefault: false,
  termsUrl: "https://clinicaltrials.gov/about-site/terms-conditions",
  tools: [
    defineTool(
      {
        name: "search_clinical_trials",
        title: "Search Clinical Trials",
        description:
          "Search ClinicalTrials.gov studies by terms, condition, intervention, location, status, phase, and study type.",
        catalogDescription:
          "Search ClinicalTrials.gov with condition, intervention, location, status, phase, and study-type filters.",
      },
      async () => {
        const m = await import("../scientific-data.js");
        return { inputSchema: m.clinicalTrialsSearchInput, execute: m.searchClinicalTrials };
      },
    ),
    defineTool(
      {
        name: "get_clinical_trial",
        title: "Get Clinical Trial",
        description: "Retrieve the current ClinicalTrials.gov record for an NCT identifier.",
      },
      async () => {
        const m = await import("../scientific-data.js");
        return { inputSchema: m.clinicalTrialInput, execute: m.getClinicalTrial };
      },
    ),
    defineTool(
      {
        name: "search_clinical_trial_eligibility",
        title: "Search Trial Eligibility",
        description:
          "Search ClinicalTrials.gov eligibility modules with optional condition and location filters.",
        catalogDescription:
          "Search eligibility modules with optional condition and location filters.",
      },
      async () => {
        const m = await import("../scientific-data.js");
        return {
          inputSchema: m.clinicalTrialEligibilityInput,
          execute: m.searchClinicalTrialEligibility,
        };
      },
    ),
    defineTool(
      {
        name: "analyze_clinical_trial_endpoints",
        title: "Analyze Trial Endpoints",
        description:
          "Extract primary, secondary, and other outcomes plus design context from a trial.",
        catalogDescription: "Extract outcomes and supporting design context for an NCT identifier.",
      },
      async () => {
        const m = await import("../scientific-data.js");
        return { inputSchema: m.clinicalTrialInput, execute: m.analyzeClinicalTrialEndpoints };
      },
    ),
  ],
};
