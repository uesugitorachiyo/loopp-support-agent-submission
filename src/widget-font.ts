import workSans from "@fontsource-variable/work-sans/files/work-sans-latin-wght-normal.woff2?url";

// Register outside the ShadowRoot so the same self-hosted face works in the
// widget and the assessment shell. Other hosts can override --ls-font.
document.fonts.add(new FontFace("Support Work Sans", `url("${workSans}")`, { weight: "100 900", display: "swap" }));
