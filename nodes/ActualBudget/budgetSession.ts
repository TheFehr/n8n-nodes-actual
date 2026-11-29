import { IExecuteFunctions, INodeExecutionData, JsonObject, NodeApiError } from "n8n-workflow";

import { sync } from "@actual-app/api";

/**
 * Tracks the budget loaded during one execution, so that its writes are synced explicitly.
 * Actual syncs writes after a delay which loading another budget cancels, and the sync in
 * shutdown() swallows errors.
 */
export class BudgetSession {
  private budgetId: string | undefined;
  /** Items that used the loaded budget since it was loaded. */
  private itemIndexes: number[] = [];

  constructor(private readonly download: (budgetId: string) => Promise<unknown>) {}

  async use(budgetId: string, itemIndex: number): Promise<void> {
    if (budgetId !== this.budgetId) {
      if (this.budgetId !== undefined) {
        await sync();
      }
      // The download closes the loaded budget even when it then fails.
      this.budgetId = undefined;
      this.itemIndexes = [];
      await this.download(budgetId);
      this.budgetId = budgetId;
    }
    this.itemIndexes.push(itemIndex);
  }

  /**
   * Syncs the budget that is still loaded after the last item. With continue-on-fail, a
   * failure is returned as an extra error item, because the items themselves already
   * succeeded locally and keep their results.
   */
  async finish(
    context: IExecuteFunctions,
    continueOnFail: boolean,
  ): Promise<INodeExecutionData | undefined> {
    if (this.budgetId === undefined) return undefined;
    try {
      await sync();
      return undefined;
    } catch (error) {
      const message = `Syncing the budget failed, so changes may be missing on the server: ${error.message}`;
      if (continueOnFail) {
        return {
          json: { error: message },
          pairedItem: this.itemIndexes.map((item) => ({ item })),
        };
      }
      throw new NodeApiError(context.getNode(), error as JsonObject, { message });
    }
  }
}
