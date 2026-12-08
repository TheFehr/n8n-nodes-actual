import { IDataObject, IExecuteFunctions, INodeProperties, NodeOperationError } from "n8n-workflow";

import {
  addTransactions,
  aqlQuery,
  deleteTransaction,
  getTransactions,
  importTransactions,
  q,
  updateTransaction,
} from "@actual-app/api";

import { resourceLocatorField } from "../GenericFunctions";

export interface ActualTransaction {
  date: string;
  amount: number;
  payee?: string;
  payee_name?: string;
  imported_payee?: string;
  category?: string;
  notes?: string;
  cleared?: boolean;
  imported_id?: string;
}

// Anything else on a line is dropped: internal flags such as "tombstone" would reach the database
const SPLIT_LINE_FIELDS = ["amount", "category", "id", "notes", "payee"];

export const transactionOperation: INodeProperties = {
  displayName: "Operation",
  name: "operation",
  type: "options",
  noDataExpression: true,
  displayOptions: {
    show: {
      resource: ["transaction"],
    },
  },
  options: [
    {
      name: "Add",
      value: "addTransactions",
      action: "Add a list of transactions to an account",
    },
    {
      name: "Delete",
      value: "deleteTransaction",
      action: "Delete a transaction",
    },
    {
      name: "Get Many",
      value: "getTransactions",
      action: "Get transactions from an account within a date range",
    },
    {
      name: "Import",
      value: "importTransactions",
      action: "Import a list of transactions into your budget",
    },
    {
      name: "Update",
      value: "updateTransaction",
      action: "Update a transaction",
    },
  ],
  default: "importTransactions",
};

export const transactionFields: INodeProperties[] = [
  resourceLocatorField({
    displayName: "Account",
    name: "accountId",
    description: "The Account you are working on/with",
    searchListMethod: "searchAccounts",
    required: true,
    displayOptions: {
      show: {
        resource: ["transaction"],
        operation: ["importTransactions", "getTransactions", "addTransactions"],
      },
    },
  }),
  {
    displayName: "Start Date",
    name: "startDate",
    type: "string",
    default: "",
    required: true,
    description: "Start date in YYYY-MM-DD format (inclusive)",
    displayOptions: {
      show: {
        resource: ["transaction"],
        operation: ["getTransactions"],
      },
    },
  },
  {
    displayName: "End Date",
    name: "endDate",
    type: "string",
    default: "",
    required: true,
    description: "End date in YYYY-MM-DD format (inclusive)",
    displayOptions: {
      show: {
        resource: ["transaction"],
        operation: ["getTransactions"],
      },
    },
  },
  {
    displayName: "Transactions",
    name: "transactions",
    type: "json",
    default: "[]",
    required: true,
    displayOptions: {
      show: {
        resource: ["transaction"],
        operation: ["importTransactions", "addTransactions"],
      },
    },
  },
  {
    displayName: "Learn Categories",
    name: "learnCategories",
    type: "boolean",
    default: false,
    description:
      "Whether Actual should learn payee-to-category associations from these transactions",
    displayOptions: {
      show: {
        resource: ["transaction"],
        operation: ["addTransactions"],
      },
    },
  },
  {
    displayName: "Run Transfers",
    name: "runTransfers",
    type: "boolean",
    default: false,
    description: "Whether to detect and link transfers between accounts",
    displayOptions: {
      show: {
        resource: ["transaction"],
        operation: ["addTransactions"],
      },
    },
  },
  {
    displayName: "Transaction ID",
    name: "transactionId",
    type: "string",
    default: "",
    required: true,
    description:
      'The ID of the transaction (see the Transaction "Get Many" operation to look it up)',
    displayOptions: {
      show: {
        resource: ["transaction"],
        operation: ["updateTransaction", "deleteTransaction"],
      },
    },
  },
  {
    displayName: "Update Fields",
    name: "updateFields",
    type: "collection",
    placeholder: "Add Field",
    default: {},
    displayOptions: {
      show: {
        resource: ["transaction"],
        operation: ["updateTransaction"],
      },
    },
    options: [
      {
        displayName: "Amount",
        name: "amount",
        type: "number",
        default: 0,
      },
      {
        displayName: "Category ID",
        name: "category",
        type: "string",
        default: "",
      },
      {
        displayName: "Cleared",
        name: "cleared",
        type: "boolean",
        default: false,
      },
      {
        displayName: "Date",
        name: "date",
        type: "string",
        default: "",
        description: "Date in YYYY-MM-DD format",
      },
      {
        displayName: "Notes",
        name: "notes",
        type: "string",
        default: "",
      },
      {
        displayName: "Payee ID",
        name: "payee",
        type: "string",
        default: "",
      },
      {
        displayName: "Subtransactions",
        name: "subtransactions",
        type: "json",
        default: "[]",
        description:
          'Split the transaction into these lines, replacing any existing ones, e.g. [{"amount": -1000, "category": "CATEGORY_ID", "notes": "Groceries"}]. The amounts must add up to the transaction amount.',
      },
    ],
  },
];

export async function executeTransaction(
  context: IExecuteFunctions,
  itemIndex: number,
  operation: string,
): Promise<IDataObject | IDataObject[]> {
  switch (operation) {
    case "getTransactions":
      return handleGetTransactions(context, itemIndex);
    case "importTransactions":
      return handleImportTransactions(context, itemIndex);
    case "addTransactions":
      return handleAddTransactions(context, itemIndex);
    case "updateTransaction":
      return handleUpdateTransaction(context, itemIndex);
    case "deleteTransaction":
      return handleDeleteTransaction(context, itemIndex);
    default:
      throw new NodeOperationError(
        context.getNode(),
        `Unknown transaction operation "${operation}"`,
      );
  }
}

function getAccountId(context: IExecuteFunctions, itemIndex: number): string {
  return context.getNodeParameter("accountId", itemIndex, undefined, {
    extractValue: true,
  }) as string;
}

function parseTransactionsInput(
  context: IExecuteFunctions,
  itemIndex: number,
): ActualTransaction[] {
  const raw = context.getNodeParameter("transactions", itemIndex);
  let parsed: unknown;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new NodeOperationError(context.getNode(), "Transactions field contains invalid JSON");
    }
  } else {
    parsed = raw;
  }
  if (!Array.isArray(parsed)) {
    throw new NodeOperationError(
      context.getNode(),
      `"transactions" must be a JSON array, got ${typeof parsed}`,
    );
  }
  for (const item of parsed) {
    if (!isActualTransaction(item)) {
      throw new NodeOperationError(
        context.getNode(),
        'Each transaction must have a non-empty string "date" and a finite numeric "amount"',
      );
    }
  }
  return parsed as ActualTransaction[];
}

async function handleGetTransactions(
  context: IExecuteFunctions,
  itemIndex: number,
): Promise<IDataObject[]> {
  const accountId = getAccountId(context, itemIndex);
  const startDate = context.getNodeParameter("startDate", itemIndex) as string;
  const endDate = context.getNodeParameter("endDate", itemIndex) as string;
  const datePattern = /^\d{4}-\d{2}-\d{2}$/;
  if (!datePattern.test(startDate)) {
    throw new NodeOperationError(
      context.getNode(),
      `"startDate" must be in YYYY-MM-DD format, got "${startDate}"`,
    );
  }
  if (!datePattern.test(endDate)) {
    throw new NodeOperationError(
      context.getNode(),
      `"endDate" must be in YYYY-MM-DD format, got "${endDate}"`,
    );
  }
  if (startDate > endDate) {
    throw new NodeOperationError(
      context.getNode(),
      `"startDate" (${startDate}) must be on or before "endDate" (${endDate})`,
    );
  }
  return (await getTransactions(accountId, startDate, endDate)) as unknown as IDataObject[];
}

async function handleImportTransactions(
  context: IExecuteFunctions,
  itemIndex: number,
): Promise<IDataObject> {
  const accountId = getAccountId(context, itemIndex);
  const transactions = parseTransactionsInput(context, itemIndex);
  return (await importTransactions(accountId, transactions)) as unknown as IDataObject;
}

async function handleAddTransactions(
  context: IExecuteFunctions,
  itemIndex: number,
): Promise<IDataObject> {
  const accountId = getAccountId(context, itemIndex);
  const transactions = parseTransactionsInput(context, itemIndex);
  const learnCategories = context.getNodeParameter("learnCategories", itemIndex) as boolean;
  const runTransfers = context.getNodeParameter("runTransfers", itemIndex) as boolean;
  const result = await addTransactions(accountId, transactions, { learnCategories, runTransfers });
  return { result };
}

async function handleUpdateTransaction(
  context: IExecuteFunctions,
  itemIndex: number,
): Promise<IDataObject> {
  const id = context.getNodeParameter("transactionId", itemIndex) as string;
  const fields = context.getNodeParameter("updateFields", itemIndex) as IDataObject;
  const changes =
    fields.subtransactions === undefined
      ? fields
      : await buildSplitChanges(context, itemIndex, id, fields);
  const result = await updateTransaction(id, changes);
  return { success: true, id, result } as unknown as IDataObject;
}

async function buildSplitChanges(
  context: IExecuteFunctions,
  itemIndex: number,
  id: string,
  fields: IDataObject,
): Promise<IDataObject> {
  const fail = (message: string) =>
    new NodeOperationError(context.getNode(), message, { itemIndex });

  let lines: unknown = fields.subtransactions;
  if (typeof lines === "string") {
    try {
      lines = JSON.parse(lines);
    } catch {
      throw fail("Subtransactions field contains invalid JSON");
    }
  }
  if (!Array.isArray(lines) || lines.length === 0) {
    throw fail('"subtransactions" must be a non-empty JSON array');
  }
  if (!lines.every(isSplitLine)) {
    throw fail('Each subtransaction must be an object with an integer "amount"');
  }
  if (fields.category) {
    throw fail('A split transaction has no category of its own: set "category" on each line');
  }

  // "all" also returns split parents, which the default query leaves out
  const query = q("transactions").filter({ id }).select("*").options({ splits: "all" });
  const { data } = (await aqlQuery(query)) as { data: IDataObject[] };
  const existing = data[0];
  if (!existing) {
    throw fail(`Transaction "${id}" not found`);
  }
  if (existing.is_child) {
    throw fail(`Transaction "${id}" is a line of a split: update its parent transaction instead`);
  }

  const amount = (fields.amount ?? existing.amount) as number;
  const total = lines.reduce((sum, line) => sum + line.amount, 0);
  if (total !== amount) {
    throw fail(
      `Subtransaction amounts add up to ${total}, but the transaction amount is ${amount}`,
    );
  }

  // A line keeps its ID only if it already belongs to this split: the library writes lines by
  // ID, so a repeated one loses a line and a foreign one overwrites another transaction
  const ids = lines.filter((line) => "id" in line).map((line) => line.id);
  if (ids.length > 0) {
    const childQuery = q("transactions")
      .filter({ parent_id: id })
      .select("id")
      .options({ splits: "all" });
    const children = (await aqlQuery(childQuery)) as { data: IDataObject[] };
    const unused = new Set(children.data.map((child) => child.id));
    for (const lineId of ids) {
      if (!unused.delete(lineId)) {
        throw fail(
          `Subtransaction ID "${lineId}" is repeated or not a line of transaction "${id}": remove "id" to add a new line`,
        );
      }
    }
  }

  return {
    ...fields,
    category: null,
    // The array order is the line order
    subtransactions: lines.map((line, index) => ({
      ...Object.fromEntries(
        Object.entries(line).filter(([key]) => SPLIT_LINE_FIELDS.includes(key)),
      ),
      sort_order: -(index + 1),
    })),
  };
}

function isSplitLine(value: unknown): value is IDataObject & { amount: number } {
  return (
    typeof value === "object" && value !== null && Number.isInteger((value as IDataObject).amount)
  );
}

async function handleDeleteTransaction(
  context: IExecuteFunctions,
  itemIndex: number,
): Promise<IDataObject> {
  const id = context.getNodeParameter("transactionId", itemIndex) as string;
  await deleteTransaction(id);
  return { success: true, id };
}

function isActualTransaction(value: unknown): value is ActualTransaction {
  if (typeof value !== "object" || value === null) return false;
  const transaction = value as Record<string, unknown>;
  return (
    typeof transaction.date === "string" &&
    transaction.date.length > 0 &&
    typeof transaction.amount === "number" &&
    Number.isFinite(transaction.amount)
  );
}
