import { describe, it, expect } from "vitest";

import { actualInitConfig } from "../nodes/ActualBudget/v2/GenericFunctions";

const url = "http://localhost:5006";

describe("actualInitConfig", () => {
  it("signs in with the password for legacy credentials without authMethod", () => {
    expect(actualInitConfig({ url, password: "pw" })).toEqual({ serverURL: url, password: "pw" });
  });

  it("signs in with the API key as the session token", () => {
    expect(actualInitConfig({ url, authMethod: "apiKey", apiKey: "actual_k" })).toEqual({
      serverURL: url,
      sessionToken: "actual_k",
    });
  });

  it.each([undefined, "", "   "])("rejects an empty API key (%j)", (apiKey) => {
    expect(() => actualInitConfig({ url, authMethod: "apiKey", apiKey, password: "pw" })).toThrow(
      /API key is empty/,
    );
  });

  it.each([undefined, ""])("rejects an empty password (%j)", (password) => {
    expect(() => actualInitConfig({ url, password })).toThrow(/password is empty/);
    expect(() => actualInitConfig({ url, authMethod: "password", password })).toThrow(
      /password is empty/,
    );
  });
});
