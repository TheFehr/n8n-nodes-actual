import { describe, it, expect, vi, beforeEach } from "vitest";
import type { IDataObject, IExecuteFunctions } from "n8n-workflow";

vi.mock("@actual-app/api", () => ({
  init: vi.fn(),
  downloadBudget: vi.fn(),
  getAccounts: vi.fn(),
  shutdown: vi.fn(),
  sync: vi.fn(),
}));

import * as actualApi from "@actual-app/api";
import { ActualBudgetV2 } from "../nodes/ActualBudget/v2/ActualBudgetV2.node";

let calls: string[];

function run(budgetIds: string[], continueOnFail = false) {
  return new ActualBudgetV2().execute.call({
    getInputData: () => budgetIds.map(() => ({ json: {} })),
    getNodeParameter: (name: string, itemIndex: number) =>
      ({ resource: "account", operation: "getAccounts", budgetId: budgetIds[itemIndex] })[name],
    getNode: () => ({ name: "ActualBudget" }),
    getCredentials: async () => ({ url: "http://x", password: "pw" }),
    continueOnFail: () => continueOnFail,
    helpers: {
      returnJsonArray: (data: unknown) =>
        (Array.isArray(data) ? data : [data]).map((d) => ({ json: d as IDataObject })),
      constructExecutionMetaData: (data: unknown) => data,
    },
  } as unknown as IExecuteFunctions);
}

describe("switching budgets within one execution", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    calls = [];
    vi.mocked(actualApi.downloadBudget).mockImplementation(async (id) => {
      calls.push(`download ${id}`);
    });
    vi.mocked(actualApi.sync).mockImplementation(async () => {
      calls.push("sync");
    });
    vi.mocked(actualApi.getAccounts).mockImplementation(async () => {
      calls.push("operation");
      return [];
    });
  });

  it("syncs the loaded budget before loading another", async () => {
    await run(["a", "b", "a"]);
    expect(calls).toEqual([
      "download a",
      "operation",
      "sync",
      "download b",
      "operation",
      "sync",
      "download a",
      "operation",
    ]);
  });

  it("does not sync while the budget stays the same", async () => {
    await run(["a", "a"]);
    expect(actualApi.sync).not.toHaveBeenCalled();
  });

  it("keeps the budget loaded if syncing fails, and retries on the next item", async () => {
    vi.mocked(actualApi.sync).mockRejectedValueOnce(new Error("sync failed"));
    const result = await run(["a", "b", "b"], true);
    expect(JSON.stringify(result)).toContain("sync failed");
    expect(calls).toEqual(["download a", "operation", "sync", "download b", "operation"]);
  });

  it.each(["c", "a"])(
    "recovers after a failed download, continuing with budget %s",
    async (next) => {
      vi.mocked(actualApi.downloadBudget).mockImplementation(async (id) => {
        calls.push(`download ${id}`);
        if (id === "bad") throw new Error("not found");
      });
      await run(["a", "bad", next], true);
      expect(calls).toEqual([
        "download a",
        "operation",
        "sync",
        "download bad",
        `download ${next}`,
        "operation",
      ]);
    },
  );
});
