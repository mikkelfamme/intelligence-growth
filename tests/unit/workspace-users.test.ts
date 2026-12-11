import { describe, expect, it } from "vitest";
import { displayName, parseWorkspaceUsers } from "../../src/config/users";
import { workspaceConfig } from "../../src/config/workspace";

describe("visningsnavne under IAP", () => {
  const env = { WORKSPACE_USERS: " Ane@Akvarium.example : Ane Akvarist ,akvariet@gmail.example:Akvariet" };

  it("bruger navnet fra WORKSPACE_USERS og ignorerer store bogstaver og mellemrum", () => {
    expect(displayName("ane@akvarium.example", env)).toBe("Ane Akvarist");
    expect(displayName(" AKVARIET@gmail.example ", env)).toBe("Akvariet");
  });

  it("falder tilbage på e-mailadressens lokale del", () => {
    expect(displayName("bo.fisk@akvarium.example", env)).toBe("bo.fisk");
    expect(displayName("bo.fisk@akvarium.example", {})).toBe("bo.fisk");
  });

  it("bruger WORKSPACE_OWNER_NAME uden IAP-bruger", () => {
    expect(displayName(undefined, env)).toBe(workspaceConfig.ownerName);
  });

  it("afviser en ugyldig liste", () => {
    for (const value of ["ane@akvarium.example", "ane:Ane", "ane@akvarium.example:", "ane@akvarium.example:Ane,bo"]) {
      expect(() => parseWorkspaceUsers(value), value).toThrow(expect.objectContaining({ code: "setup_required" }));
    }
    expect(parseWorkspaceUsers(undefined).size).toBe(0);
  });
});
