import { describe, expect, it } from "vitest";
import { itemContentPath } from "../src/pipeline/publish.ts";

describe("itemContentPath", () => {
  it("keeps ordinary ids as they were", () => {
    expect(itemContentPath("Ab3_x-9Qz_k2LmN0")).toBe("items/Ab3_x-9Qz_k2LmN0.html");
  });

  it("never gives OneDrive a name containing _vti_, in any letter case", () => {
    for (const id of ["ab_vti_cdefghijk", "ab_VtI_cdefghijk", "_vti_vti_vti_abc", "f_vti_"]) {
      expect(itemContentPath(id).toLowerCase()).not.toContain("_vti_");
    }
    expect(itemContentPath("ab_vtI_cdefghijk")).toBe("items/ab_vtI~cdefghijk.html");
  });

  it("gives different ids different names", () => {
    // "~" never appears in an id (base64url), so a renamed id can't meet another id's name.
    const ids = ["x_vti_y", "x_vtiy", "x_vti-y", "x_VTI_y", "x_vti_y_vti_z", "x_vti_vti_z"];
    expect(new Set(ids.map(itemContentPath)).size).toBe(ids.length);
  });
});
