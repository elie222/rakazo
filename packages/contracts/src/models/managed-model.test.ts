import { describe, expect, it } from "vitest";
import { MANAGED_MODEL_ENV, managedModelMatches, managedModelPolicy } from "./managed-model.js";

const base = {
  [MANAGED_MODEL_ENV.provider]: "local",
  [MANAGED_MODEL_ENV.model]: "qwen3-vl",
} as NodeJS.ProcessEnv;

describe("managed model policy", () => {
  it("stays absent until any variable is set", () => {
    expect(managedModelPolicy({})).toBeNull();
    expect(managedModelPolicy({ ...base, [MANAGED_MODEL_ENV.for]: "  " })).toMatchObject({
      provider: "local",
      modelId: "qwen3-vl",
      only: false,
      rules: [],
    });
  });

  it("requires provider and model together", () => {
    expect(() => managedModelPolicy({ [MANAGED_MODEL_ENV.provider]: "local" })).toThrow(
      /must be set together/,
    );
    expect(() => managedModelPolicy({ [MANAGED_MODEL_ENV.only]: "true" })).toThrow(
      /must be set together/,
    );
  });

  it("reads matching rules by domain and sign-in method", () => {
    const policy = managedModelPolicy({
      ...base,
      [MANAGED_MODEL_ENV.for]: " @Company.com, OIDC, google ",
      [MANAGED_MODEL_ENV.only]: "true",
    });
    expect(policy).toEqual({
      provider: "local",
      modelId: "qwen3-vl",
      only: true,
      rules: [
        { kind: "domain", domain: "company.com" },
        { kind: "signIn", method: "oidc" },
        { kind: "signIn", method: "google" },
      ],
    });
  });

  it("names the variable and the bad value for malformed rules", () => {
    expect(() => managedModelPolicy({ ...base, [MANAGED_MODEL_ENV.for]: "company.com" })).toThrow(
      /RAKAZO_MANAGED_MODEL_FOR.*@domain/,
    );
    expect(() => managedModelPolicy({ ...base, [MANAGED_MODEL_ENV.for]: "@a.com," })).toThrow(
      /empty entries/,
    );
    expect(() => managedModelPolicy({ ...base, [MANAGED_MODEL_ENV.only]: "maybe" })).toThrow(
      /RAKAZO_MANAGED_MODEL_ONLY must be true or false/,
    );
  });

  it("treats a wildcard mixed with other rules as matching everyone", () => {
    for (const value of ["everyone,@company.com", "@company.com,*"]) {
      const policy = managedModelPolicy({ ...base, [MANAGED_MODEL_ENV.for]: value });
      expect(policy?.rules, value).toEqual([]);
      expect(managedModelMatches(policy!, { email: "person@example.org" }), value).toBe(true);
    }
    expect(() =>
      managedModelPolicy({ ...base, [MANAGED_MODEL_ENV.for]: "everyone,@company.com," }),
    ).toThrow(/empty entries/);
    expect(() =>
      managedModelPolicy({ ...base, [MANAGED_MODEL_ENV.for]: "everyone,bogus" }),
    ).toThrow(/RAKAZO_MANAGED_MODEL_FOR.*@domain/);
  });

  it("matches every account when no rule is set, and only named accounts otherwise", () => {
    expect(managedModelMatches({ rules: [] }, { email: "anyone@example.org" })).toBe(true);
    const policy = { rules: [{ kind: "domain", domain: "company.com" } as const] };
    expect(managedModelMatches(policy, { email: "person@COMPANY.com" })).toBe(true);
    expect(managedModelMatches(policy, { email: "person@notcompany.com" })).toBe(false);
    expect(managedModelMatches(policy, { email: null })).toBe(false);
    expect(
      managedModelMatches(
        { rules: [{ kind: "signIn", method: "oidc" }] },
        { email: "a@b.c", signInMethods: ["oidc"] },
      ),
    ).toBe(true);
    expect(
      managedModelMatches(
        { rules: [{ kind: "signIn", method: "oidc" }] },
        { email: "a@b.c", signInMethods: ["credential"] },
      ),
    ).toBe(false);
  });
});
