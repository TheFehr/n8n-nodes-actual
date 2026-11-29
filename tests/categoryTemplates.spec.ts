import { describe, it, expect, vi, beforeEach } from "vitest";
import type { IDataObject, IExecuteFunctions } from "n8n-workflow";
import { NodeOperationError } from "n8n-workflow";

const send = vi.fn();

vi.mock("@actual-app/api", () => {
  const query = { filter: () => query, select: () => query };
  return {
    init: vi.fn(),
    downloadBudget: vi.fn(),
    shutdown: vi.fn(),
    sync: vi.fn(),
    aqlQuery: vi.fn(),
    q: () => query,
  };
});

import * as actualApi from "@actual-app/api";
import { ActualBudgetV2 } from "../nodes/ActualBudget/v2/ActualBudgetV2.node";
import { ActualBudgetV3 } from "../nodes/ActualBudget/v3/ActualBudgetV3.node";

const simple = { type: "simple", monthly: 50, directive: "template", priority: 0 };
const goal = { type: "goal", amount: 1000, directive: "goal" };

function stored(goalDef: unknown, settings: unknown = { source: "ui" }) {
  vi.mocked(actualApi.aqlQuery).mockResolvedValue({
    data: [
      {
        id: "cat-1",
        name: "Food",
        goal_def: goalDef === null ? null : JSON.stringify(goalDef),
        template_settings: settings,
      },
    ],
  });
}

function context(params: Record<string, unknown>, continueOnFail = false) {
  return {
    getInputData: () => [{ json: {} }],
    getNodeParameter: (name: string) =>
      ({ resource: "category", budgetId: "budget-1", categoryId: "cat-1", ...params })[name],
    getNode: () => ({ name: "ActualBudget" }),
    getCredentials: async () => ({ url: "http://x", password: "pw", budgetId: "budget-1" }),
    continueOnFail: () => continueOnFail,
    helpers: {
      returnJsonArray: (data: unknown) =>
        (Array.isArray(data) ? data : [data]).map((d) => ({ json: d as IDataObject })),
      constructExecutionMetaData: (data: unknown) => data,
    },
  } as unknown as IExecuteFunctions;
}

async function run(params: Record<string, unknown>) {
  const result = await new ActualBudgetV2().execute.call(context(params));
  return result[0][0].json;
}

const set = (templates: unknown) => run({ operation: "setCategoryTemplates", templates });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(actualApi.init).mockResolvedValue({ send } as never);
  stored([simple]);
});

describe("Category Get Templates", () => {
  const get = () => run({ operation: "getCategoryTemplates" });

  it("returns the parsed templates and their source", async () => {
    stored([simple, goal]);
    expect(await get()).toEqual({
      id: "cat-1",
      name: "Food",
      source: "ui",
      templates: [simple, goal],
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("returns an empty list for a category without templates", async () => {
    stored(null, null);
    expect(await get()).toMatchObject({ source: "notes", templates: [] });
  });

  it("reports note-managed templates as such", async () => {
    stored([simple], { source: "notes" });
    expect(await get()).toMatchObject({ source: "notes", templates: [simple] });
  });

  it("fails for an unknown category", async () => {
    vi.mocked(actualApi.aqlQuery).mockResolvedValue({ data: [] });
    await expect(get()).rejects.toThrow('Category "cat-1" not found');
  });
});

describe("Category Set Templates", () => {
  const expectStored = (templates: unknown[]) =>
    expect(send).toHaveBeenCalledWith("budget/set-category-automations", {
      categoriesWithTemplates: [{ id: "cat-1", templates }],
      source: "ui",
    });

  it("accepts a JSON string", async () => {
    await set(JSON.stringify([simple, goal]));
    expectStored([simple, goal]);
  });

  it("accepts an array from an expression", async () => {
    await set([simple]);
    expectStored([simple]);
  });

  it("accepts an empty array to remove all templates", async () => {
    await set("[]");
    expectStored([]);
  });

  it.each([
    ["not json", /invalid JSON/],
    ['{"type": "simple"}', /must be a JSON array/],
    ["null", /must be a JSON array/],
    ["[null]", /Template 0: "type"/],
    ['["simple"]', /Template 0: "type"/],
    ['[{"directive": "template"}]', /Template 0: "type"/],
    ['[{"type": "error", "directive": "error"}]', /Template 0: "type"/],
    ['[{"type": "simple"}]', /Template 0: "directive"/],
    [JSON.stringify([simple, { type: "simple", directive: "nope" }]), /Template 1: "directive"/],
  ])("rejects %s without writing anything", async (templates, message) => {
    const error = await set(templates).catch((e) => e);
    expect(error).toBeInstanceOf(NodeOperationError);
    expect(error.message).toMatch(message);
    expect(send).not.toHaveBeenCalled();
    expect(actualApi.shutdown).toHaveBeenCalled();
  });

  it("does not write to an unknown category", async () => {
    vi.mocked(actualApi.aqlQuery).mockResolvedValue({ data: [] });
    await expect(set([simple])).rejects.toThrow(/not found/);
    expect(send).not.toHaveBeenCalled();
  });

  it("returns the error as an item with continue-on-fail", async () => {
    const result = await new ActualBudgetV2().execute.call(
      context({ operation: "setCategoryTemplates", templates: "nope" }, true),
    );
    expect(JSON.stringify(result)).toMatch(/invalid JSON/);
  });

  it("works in node version 3", async () => {
    await new ActualBudgetV3().execute.call(
      context({ operation: "setCategoryTemplates", templates: [simple] }),
    );
    expectStored([simple]);
  });
});
