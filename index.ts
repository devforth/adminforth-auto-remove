import { AdminForthPlugin, Filters, Sorts, AdminForthDataTypes } from "adminforth";
import type { IAdminForth, IHttpServer, AdminForthResource, IOperationalResource, IAdminForthSingleFilter } from "adminforth";
import type { PluginOptions } from './types.js';
import { parseHumanNumber } from './utils/parseNumber.js';
import { parseDuration } from './utils/parseDuration.js';

// stays under every connector's bind-parameter limit for one DELETE ... IN (...)
const DELETE_BATCH_SIZE = 1000;
// a larger setInterval delay overflows and fires every 1 ms; cleaning up earlier than asked is harmless
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

export default class AutoRemovePlugin extends AdminForthPlugin {
  options: PluginOptions;
  timer?: NodeJS.Timeout;

  constructor(options: PluginOptions) {
    super(options, import.meta.url);
    this.options = options;
    this.shouldHaveSingleInstancePerWholeApp = () => false;
  }

  instanceUniqueRepresentation(pluginOptions: any) : string {
    return `single`;
  }

  async modifyResourceConfig(adminforth: IAdminForth, resourceConfig: AdminForthResource) {
    super.modifyResourceConfig(adminforth, resourceConfig);

    const intervalMs = Math.min(parseDuration(this.options.interval || '1d'), MAX_TIMER_DELAY_MS);
    this.timer = setInterval(() => {
      this.runCleanup(adminforth).catch(console.error);
    }, intervalMs);
    this.timer.unref();
  }

  validateConfigAfterDiscover(adminforth: IAdminForth, resourceConfig: AdminForthResource) {
    const col = resourceConfig.columns.find(c => c.name === this.options.createdAtField);
    if (!col) throw new Error(`Field "${this.options.createdAtField}" not found in resource "${resourceConfig.label}", but required`);
    if (![AdminForthDataTypes.DATE, AdminForthDataTypes.DATETIME].includes(col.type!)) {
      throw new Error(`Field "${this.options.createdAtField}" in resource "${resourceConfig.label}" must be of type DATE or DATETIME`);
    }
    if (this.options.mode !== 'time-based' && this.options.mode !== 'count-based'){
      throw new Error(`wrong delete mode "${this.options.mode}", please set "time-based" or "count-based"`);
    }
    if (this.options.mode === 'count-based' && !this.options.keepAtLeast) {
      throw new Error('keepAtLeast is required for count-based mode');
    }
    if (this.options.mode === 'time-based' && !this.options.deleteOlderThan) {
      throw new Error('deleteOlderThan is required for time-based mode');
    }
  }

  private async runCleanup(adminforth: IAdminForth) {
    try {
      if (this.options.mode === 'count-based') {
        await this.cleanupByCount(adminforth, this.resourceConfig);
      } else {
        await this.cleanupByTime(adminforth, this.resourceConfig);
      }
    } catch (err) {
      console.error('AutoRemovePlugin runCleanup error:', err);
    }
  }
  
  private async cleanupByCount(adminforth: IAdminForth, resourceConfig: AdminForthResource) {
    const resource = adminforth.resource(resourceConfig.resourceId);
    const keep = Math.round(parseHumanNumber(this.options.keepAtLeast!));
    const total = await resource.count([]) - keep;
    if (total <= 0) return;

    const deleted = await this.deleteOldest(resource, resourceConfig, [], total, keep);
    console.log(`AutoRemovePlugin: deleted ${deleted} records due to count-based limit`);
  }

  private async cleanupByTime(adminforth: IAdminForth, resourceConfig: AdminForthResource) {
    const threshold = new Date(Date.now() - parseDuration(this.options.deleteOlderThan!)).toISOString();
    const resource = adminforth.resource(resourceConfig.resourceId);
    const filter = Filters.LT(this.options.createdAtField, threshold);

    let total = await resource.count([filter]);
    let keep = 0;
    if (this.options.minItemsKeep) {
      keep = Math.round(parseHumanNumber(this.options.minItemsKeep));
      total = Math.min(total, await resource.count([]) - keep);
    }

    const deleted = await this.deleteOldest(resource, resourceConfig, [filter], total, keep);
    console.log(`AutoRemovePlugin: deleted ${deleted} records due to time-based limit`);
  }

  // counting up front bounds the loop even when a connector deletes asynchronously (ClickHouse mutations)
  private async deleteOldest(resource: IOperationalResource, resourceConfig: AdminForthResource, filters: IAdminForthSingleFilter[], total: number, keep: number) {
    const pkColumn = resourceConfig.columns.find(c => c.primaryKey)!.name;
    const dateField = this.options.createdAtField;
    let deleted = 0;
    while (deleted < total) {
      const size = Math.min(DELETE_BATCH_SIZE, total - deleted);
      let batch = await resource.list(filters, size + 1, null, [Sorts.ASC(dateField)]);
      // the batch ends among equal dates: sort by the key too, so that two runs choose the same records (on MongoDB an index on the date does not serve this sort)
      if (keep && batch.length > size && String(batch[size][dateField]) === String(batch[size - 1][dateField])) {
        batch = await resource.list(filters, size, null, [Sorts.ASC(dateField), Sorts.ASC(pkColumn)]);
      }
      batch = batch.slice(0, size);
      if (!batch.length) break;
      // another app instance may clean up at the same time: what it has deleted already must not be made up for with newer records
      if (keep && await resource.count([]) < keep + batch.length) break;
      await resource.dataConnector.deleteMany({ resource: resourceConfig, recordIds: batch.map(r => r[pkColumn]) });
      deleted += batch.length;
    }
    return deleted;
  }

  setupEndpoints(server: IHttpServer) {
    server.endpoint({
      method: 'POST',
      path: `/plugin/${this.pluginInstanceId}/cleanup`,
      agent: {
        requiresHumanApproval: true,
        idempotent: true,
        callsExternalServices: false,
      },
      handler: async () => {
        try {
          await this.runCleanup(this.adminforth);
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }
    });
  }
}
