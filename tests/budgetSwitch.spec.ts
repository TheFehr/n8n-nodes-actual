import { describe, it, expect, vi, beforeEach } from "vitest";
import { NodeApiError } from "n8n-workflow";
import type { IDataObject, IExecuteFunctions } from "n8n-workflow";

vi.mock("@actual-app/api", () => ({
  init: vi.fn(),
  downloadBudget: vi.fn(),
  getAccounts: vi.fn(),
  getTransactions: vi.fn(),
  shutdown: vi.fn(),
  sync: vi.fn(),
}));

import * as actualApi from "@actual-app/api";
import { ActualBudgetV1 } from "../nodes/ActualBudget/v1/ActualBudgetV1.node";
import { ActualBudgetV2 } from "../nodes/ActualBudget/v2/ActualBudgetV2.node";

let calls: string[];

function run(
  budgetIds: string[],
  continueOnFail = false,
  node: ActualBudgetV1 | ActualBudgetV2 = new ActualBudgetV2(),
) {
  return node.execute.call({
    getInputData: () => budgetIds.map(() => ({ json: {} })),
    getNodeParameter: (name: string, itemIndex: number) =>
      ({
        resource: "account",
        operation: node instanceof ActualBudgetV1 ? "getTransactions" : "getAccounts",
        budgetId: budgetIds[itemIndex],
        accountId: "acc",
        startDate: "2024-01-01",
        endDate: "2024-01-31",
      })[name],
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
    vi.mocked(actualApi.getTransactions).mockImplementation(async () => {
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
      "sync",
    ]);
  });

  it("syncs only once, at the end, while the budget stays the same", async () => {
    await run(["a", "a"]);
    expect(calls).toEqual(["download a", "operation", "operation", "sync"]);
  });

  it("keeps the budget loaded if syncing fails, and retries on the next item", async () => {
    vi.mocked(actualApi.sync).mockRejectedValueOnce(new Error("sync failed"));
    const result = await run(["a", "b", "b"], true);
    expect(JSON.stringify(result)).toContain("sync failed");
    expect(calls).toEqual(["download a", "operation", "sync", "download b", "operation", "sync"]);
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
        "sync",
      ]);
    },
  );
});

describe.each([
  ["V1", () => new ActualBudgetV1()],
  ["V2", () => new ActualBudgetV2()],
])("final sync in node %s", (_, node) => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(actualApi.getAccounts).mockResolvedValue([{ id: "acc", name: "A" }] as never);
    vi.mocked(actualApi.getTransactions).mockResolvedValue([{ id: "txn" }] as never);
  });

  const failSync = (onCall: number) => {
    let count = 0;
    vi.mocked(actualApi.sync).mockImplementation(async () => {
      if (++count === onCall) throw new Error("server unreachable");
    });
  };

  it("syncs before shutting down", async () => {
    const order: string[] = [];
    vi.mocked(actualApi.sync).mockImplementation(async () => void order.push("sync"));
    vi.mocked(actualApi.shutdown).mockImplementation(async () => void order.push("shutdown"));
    await run(["a"], false, node());
    expect(order).toEqual(["sync", "shutdown"]);
  });

  it("fails the node and still shuts down", async () => {
    failSync(1);
    await expect(run(["a"], false, node())).rejects.toMatchObject({
      constructor: NodeApiError,
      message: expect.stringMatching(/Syncing the budget failed.*server unreachable/),
    });
    expect(actualApi.shutdown).toHaveBeenCalled();
  });

  it("appends one error item, paired to the unsynced budget's items", async () => {
    failSync(2);
    const [output] = await run(["a", "b", "b"], true, node());
    expect(output).toHaveLength(4);
    expect(output.slice(0, 3).every((item) => !item.json.error)).toBe(true);
    expect(output[3]).toEqual({
      json: { error: expect.stringContaining("server unreachable") },
      pairedItem: [{ item: 1 }, { item: 2 }],
    });
  });

  it("syncs the previous budget before switching", async () => {
    await run(["a", "b"], false, node());
    expect(actualApi.sync).toHaveBeenCalledTimes(2);
  });

  it("does not sync when no budget could be loaded", async () => {
    vi.mocked(actualApi.downloadBudget).mockRejectedValue(new Error("not found"));
    const [output] = await run(["a"], true, node());
    expect(output).toHaveLength(1);
    expect(actualApi.sync).not.toHaveBeenCalled();
  });
});
