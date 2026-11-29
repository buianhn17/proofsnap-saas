import { describe, expect, it } from "vitest";
import { brandStyle, compactOverrides, TYPE_DEFAULTS } from "./clientAccess";

describe("compactOverrides", () => {
  it("drops values equal to the inherited layer and unset keys", () => {
    expect(
      compactOverrides({ can_select: true, can_comment: false, download_raw: undefined, download_scope: "all" }, TYPE_DEFAULTS.proofing)
    ).toEqual({ can_comment: false, download_scope: "all" });
  });

  it("keeps an override that differs from the album type default", () => {
    expect(compactOverrides({ can_select: true }, TYPE_DEFAULTS.delivery)).toEqual({ can_select: true });
  });

  it("matches the BE type defaults for each album type", () => {
    expect(TYPE_DEFAULTS.delivery.download_scope).toBe("all");
    expect(TYPE_DEFAULTS.event.can_comment).toBe(false);
    expect(TYPE_DEFAULTS.proofing.download_final).toBe(true);
  });
});

describe("brandStyle", () => {
  it("exposes the accent colour as a CSS variable", () => {
    expect(brandStyle(null)).toBeUndefined();
    expect(
      brandStyle({
        album_id: "a",
        album_name: "x",
        brand_name: null,
        accent_color: "#e11d48",
        website: null,
        contact_phone: null,
        welcome_message: null,
        hide_platform: false,
        logo_url: null,
      })
    ).toEqual({ "--brand": "#e11d48" });
  });
});
