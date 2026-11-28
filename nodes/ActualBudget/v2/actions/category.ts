import { IDataObject, IExecuteFunctions, INodeProperties, NodeOperationError } from "n8n-workflow";

import {
  aqlQuery,
  createCategory,
  deleteCategory,
  getCategories,
  q,
  updateCategory,
} from "@actual-app/api";

import { ActualLib, resourceLocatorField } from "../GenericFunctions";

/** Template types Actual can apply. "error" (an unparsable note line) is deliberately absent. */
const TEMPLATE_TYPES = [
  "average",
  "by",
  "copy",
  "goal",
  "limit",
  "percentage",
  "periodic",
  "refill",
  "remainder",
  "schedule",
  "simple",
  "spend",
];

export const categoryOperation: INodeProperties = {
  displayName: "Operation",
  name: "operation",
  type: "options",
  noDataExpression: true,
  displayOptions: {
    show: {
      resource: ["category"],
    },
  },
  options: [
    {
      name: "Create",
      value: "createCategory",
      action: "Create a category",
    },
    {
      name: "Delete",
      value: "deleteCategory",
      action: "Delete a category",
    },
    {
      name: "Get Many",
      value: "getCategories",
      action: "Get all categories",
    },
    {
      name: "Get Templates",
      value: "getCategoryTemplates",
      action: "Get the budget templates of a category",
    },
    {
      name: "Set Templates",
      value: "setCategoryTemplates",
      action: "Set the budget templates of a category",
    },
    {
      name: "Update",
      value: "updateCategory",
      action: "Update a category",
    },
  ],
  default: "getCategories",
};

export const categoryFields: INodeProperties[] = [
  resourceLocatorField({
    displayName: "Category",
    name: "categoryId",
    description: "The Category to operate on",
    searchListMethod: "searchCategories",
    required: true,
    displayOptions: {
      show: {
        resource: ["category"],
        operation: [
          "updateCategory",
          "deleteCategory",
          "getCategoryTemplates",
          "setCategoryTemplates",
        ],
      },
    },
  }),
  {
    displayName: "Name",
    name: "name",
    type: "string",
    default: "",
    required: true,
    displayOptions: {
      show: {
        resource: ["category"],
        operation: ["createCategory"],
      },
    },
  },
  resourceLocatorField({
    displayName: "Category Group",
    name: "groupId",
    description: "The Category Group this category belongs to",
    searchListMethod: "searchCategoryGroups",
    required: true,
    displayOptions: {
      show: {
        resource: ["category"],
        operation: ["createCategory"],
      },
    },
  }),
  {
    displayName: "Is Income",
    name: "is_income",
    type: "boolean",
    default: false,
    displayOptions: {
      show: {
        resource: ["category"],
        operation: ["createCategory"],
      },
    },
  },
  {
    displayName: "Hidden",
    name: "hidden",
    type: "boolean",
    default: false,
    displayOptions: {
      show: {
        resource: ["category"],
        operation: ["createCategory"],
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
        resource: ["category"],
        operation: ["updateCategory"],
      },
    },
    options: [
      {
        displayName: "Category Group ID",
        name: "group_id",
        type: "string",
        default: "",
        description:
          'Move this category to a different Category Group (see the Category Group "Get Many" operation to look up its ID)',
      },
      {
        displayName: "Hidden",
        name: "hidden",
        type: "boolean",
        default: false,
      },
      {
        displayName: "Is Income",
        name: "is_income",
        type: "boolean",
        default: false,
      },
      {
        displayName: "Name",
        name: "name",
        type: "string",
        default: "",
      },
    ],
  },
  {
    displayName: "Templates",
    name: "templates",
    type: "json",
    default: "[]",
    required: true,
    description:
      'JSON array of templates, replacing all existing ones (an empty array removes them), e.g. [{"type": "simple", "monthly": 50, "directive": "template", "priority": 0}]. Use the format returned by Get Templates. The category is then managed in Actual\'s template editor, and #template lines in its note are ignored.',
    displayOptions: {
      show: {
        resource: ["category"],
        operation: ["setCategoryTemplates"],
      },
    },
  },
  resourceLocatorField({
    displayName: "Transfer Category",
    name: "transferCategoryId",
    description: "Category to reassign this category's budget history to on delete, if any",
    searchListMethod: "searchCategories",
    displayOptions: {
      show: {
        resource: ["category"],
        operation: ["deleteCategory"],
      },
    },
  }),
];

export async function executeCategory(
  context: IExecuteFunctions,
  actual: ActualLib,
  itemIndex: number,
  operation: string,
): Promise<IDataObject | IDataObject[]> {
  switch (operation) {
    case "getCategories":
      // Note: getCategories() can return a mix of category and category-group
      // entities in one flat array depending on the budget's structure. Use the
      // "Category Group" resource's Get Many if you need the clean nested shape.
      return (await getCategories()) as unknown as IDataObject[];
    case "createCategory":
      return handleCreateCategory(context, itemIndex);
    case "getCategoryTemplates":
      return readCategoryTemplates(context, getCategoryId(context, itemIndex));
    case "setCategoryTemplates":
      return handleSetCategoryTemplates(context, actual, itemIndex);
    case "updateCategory":
      return handleUpdateCategory(context, itemIndex);
    case "deleteCategory":
      return handleDeleteCategory(context, itemIndex);
    default:
      throw new NodeOperationError(context.getNode(), `Unknown category operation "${operation}"`);
  }
}

function getCategoryId(context: IExecuteFunctions, itemIndex: number): string {
  return context.getNodeParameter("categoryId", itemIndex, undefined, {
    extractValue: true,
  }) as string;
}

async function handleCreateCategory(
  context: IExecuteFunctions,
  itemIndex: number,
): Promise<IDataObject> {
  const name = context.getNodeParameter("name", itemIndex) as string;
  const groupId = context.getNodeParameter("groupId", itemIndex, undefined, {
    extractValue: true,
  }) as string;
  const is_income = context.getNodeParameter("is_income", itemIndex) as boolean;
  const hidden = context.getNodeParameter("hidden", itemIndex) as boolean;
  const id = await createCategory({ name, group_id: groupId, is_income, hidden });
  return { id, name, group_id: groupId, is_income, hidden };
}

async function handleUpdateCategory(
  context: IExecuteFunctions,
  itemIndex: number,
): Promise<IDataObject> {
  const id = getCategoryId(context, itemIndex);
  const fields = context.getNodeParameter("updateFields", itemIndex) as IDataObject;
  await updateCategory(id, fields);
  return { success: true, id, ...fields };
}

async function readCategoryTemplates(context: IExecuteFunctions, id: string): Promise<IDataObject> {
  const { data } = (await aqlQuery(
    q("categories").filter({ id }).select(["id", "name", "goal_def", "template_settings"]),
  )) as {
    data: Array<{
      id: string;
      name: string;
      goal_def: string | null;
      template_settings: { source?: string } | null;
    }>;
  };
  const category = data[0];
  if (!category) {
    throw new NodeOperationError(context.getNode(), `Category "${id}" not found`);
  }
  return {
    id: category.id,
    name: category.name,
    source: category.template_settings?.source ?? "notes",
    templates: category.goal_def ? (JSON.parse(category.goal_def) as IDataObject[]) : [],
  };
}

function parseTemplates(context: IExecuteFunctions, itemIndex: number): IDataObject[] {
  const fail = (message: string) =>
    new NodeOperationError(context.getNode(), message, { itemIndex });

  let templates = context.getNodeParameter("templates", itemIndex) as unknown;
  if (typeof templates === "string") {
    try {
      templates = JSON.parse(templates);
    } catch {
      throw fail('"templates" field contains invalid JSON');
    }
  }
  if (!Array.isArray(templates)) {
    throw fail('"templates" must be a JSON array');
  }
  templates.forEach((template: IDataObject | null, index) => {
    if (!TEMPLATE_TYPES.includes(template?.type as string)) {
      throw fail(`Template ${index}: "type" must be one of ${TEMPLATE_TYPES.join(", ")}`);
    }
    if (template?.directive !== "template" && template?.directive !== "goal") {
      throw fail(`Template ${index}: "directive" must be "template" or "goal"`);
    }
  });
  return templates as IDataObject[];
}

async function handleSetCategoryTemplates(
  context: IExecuteFunctions,
  actual: ActualLib,
  itemIndex: number,
): Promise<IDataObject> {
  const id = getCategoryId(context, itemIndex);
  const templates = parseTemplates(context, itemIndex);
  // Fails for an unknown ID, which the handler below would otherwise write to silently.
  await readCategoryTemplates(context, id);
  // No public API method exists for templates, so this uses Actual's internal handler.
  await actual.send("budget/set-category-automations", {
    categoriesWithTemplates: [{ id, templates: templates as never }],
    // "ui" stops Actual from regenerating the templates from the category note.
    source: "ui",
  });
  return readCategoryTemplates(context, id);
}

async function handleDeleteCategory(
  context: IExecuteFunctions,
  itemIndex: number,
): Promise<IDataObject> {
  const id = getCategoryId(context, itemIndex);
  const transferCategoryId = context.getNodeParameter("transferCategoryId", itemIndex, undefined, {
    extractValue: true,
  }) as string;
  await deleteCategory(id, transferCategoryId || undefined);
  return { success: true, id };
}
