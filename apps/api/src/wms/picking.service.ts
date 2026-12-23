import { HttpStatus, Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { PoolClient } from 'pg';
import { DatabaseService } from '../db/database.service';
import { SYNTHETIC } from '../db/ids';
import { parseCommandId, parsePositiveInt } from './quantity';
import {
  canonicalizePickCommand,
  evaluatePickConfirm,
  PickAllocation,
  PickCommandFingerprintInput,
  SubmittedPick,
} from './picking';
import {
  commandConflict,
  invalidCommand,
  invalidQuantity,
  pickCellMismatch,
  pickNotReady,
  pickOverQty,
  pickSkuMismatch,
  pickLotCoverageMismatch,
  pickTaskConflict,
  WmsError,
} from './wms.errors';

type TaskRow = {
  id: string;
  command_id: string;
  order_id: string;
  status: 'open' | 'exception' | 'completed';
  exception_code: string | null;
  exception_message: string | null;
  result: Record<string, unknown>;
};

type CommandRow = {
  command_id: string;
  task_id: string;
  action: 'create' | 'confirm';
  payload_fingerprint: string | null;
  result: Record<string, unknown>;
};

type OrderHeader = {
  id: string;
  code: string;
  status: 'open' | 'reserved' | 'ready_to_pack';
};

type OrderLine = {
  id: string;
  sku_id: string;
  sku_code: string;
  sku_name: string;
  requested_qty: number;
  reserved_qty: number;
};

@Injectable()
export class PickingService {
  constructor(private readonly db: DatabaseService) {}

  async getCurrent() {
    return this.db.withTransaction(async (client) => {
      const order = await this.lockOrder(client, SYNTHETIC.pickOrderId);
      if (!order) {
        throw new WmsError(HttpStatus.NOT_FOUND, 'order_not_found', 'Тестовый заказ отбора не найден');
      }
      const lines = await this.loadLines(client, order.id);
      const allocations = await this.loadActiveAllocations(client, order.id);
      let task = await this.loadOpenTask(client, order.id);
      if (order.status === 'reserved' && allocations.length > 0 && !task) {
        task = await this.createTask(client, order.id, `auto-pick-${order.id}`);
      }
      return this.toCurrentDto(order, lines, allocations, task);
    });
  }

  async create(body: { commandId?: unknown }) {
    const commandId = parseCommandId(body.commandId);
    if (!commandId) {
      throw invalidCommand();
    }

    return this.db.withTransaction(async (client) => {
      const fingerprint = this.fingerprintCommand({ action: 'create' });
      const replay = await this.replayCommand(client, commandId, 'create', fingerprint);
      if (replay) {
        return replay;
      }
      await this.assertCommandFree(client, commandId);

      const order = await this.lockOrder(client, SYNTHETIC.pickOrderId);
      if (!order) {
        throw new WmsError(HttpStatus.NOT_FOUND, 'order_not_found', 'Тестовый заказ отбора не найден');
      }
      if (order.status !== 'reserved') {
        throw pickNotReady('Отбор доступен только для зарезервированного заказа.');
      }
      const allocations = await this.loadActiveAllocations(client, order.id);
      if (allocations.length === 0) {
        throw pickNotReady('Нет активной allocation: задание отбора недоступно.');
      }
      const existing = await this.loadOpenTask(client, order.id);
      if (existing) {
        throw pickTaskConflict('Открытое задание отбора уже существует.');
      }

      const task = await this.createTask(client, order.id, commandId);
      const result = {
        commandId,
        type: 'create' as const,
        taskId: task.id,
        orderId: order.id,
        status: task.status,
        replayed: false,
      };
      await this.insertCommand(client, commandId, task.id, 'create', fingerprint, result);
      return result;
    });
  }

  async confirm(taskId: string, body: { commandId?: unknown; picks?: unknown }) {
    const commandId = parseCommandId(body.commandId);
    if (!commandId) {
      throw invalidCommand();
    }
    const picks = this.parsePicks(body.picks);

    return this.withTaskAdvisoryLock(taskId, async () => {
      const fingerprint = this.fingerprintCommand({ action: 'confirm', taskId, picks });
      const prepared = await this.db.withTransaction(async (client) => {
        const replay = await this.replayCommand(client, commandId, 'confirm', fingerprint, taskId);
        if (replay) {
          return { replay };
        }
        await this.assertCommandFree(client, commandId);

        const task = await this.lockTask(client, taskId);
        if (!task) {
          throw new WmsError(HttpStatus.NOT_FOUND, 'pick_task_not_found', 'Задание отбора не найдено');
        }
        const replayAfterLock = await this.replayCommand(
          client,
          commandId,
          'confirm',
          fingerprint,
          taskId,
        );
        if (replayAfterLock) {
          return { replay: replayAfterLock };
        }
        await this.assertCommandFree(client, commandId);
        this.assertTaskAcceptsNewConfirm(task);

        const order = await this.lockOrder(client, task.order_id);
        if (!order) {
          throw new WmsError(HttpStatus.NOT_FOUND, 'order_not_found', 'Заказ не найден');
        }
        if (order.status !== 'reserved') {
          throw pickNotReady('Отбор доступен только для зарезервированного заказа.');
        }

        const lines = await this.loadLines(client, order.id);
        const skuIds = [...new Set(lines.map((line) => line.sku_id))].sort();
        for (const skuId of skuIds) {
          await this.lockSkuPickState(client, skuId);
        }
        await client.query(
          `SELECT qty FROM stock_balances WHERE location_id = $1 ORDER BY sku_id FOR UPDATE`,
          [SYNTHETIC.packLocationId],
        );

        const allocations = await this.loadActiveAllocations(client, order.id);
        if (allocations.length === 0) {
          throw pickNotReady('Активная allocation отсутствует. Подтверждение отклонено.');
        }

        const decision = evaluatePickConfirm(allocations, picks);
        if (!decision.ok && decision.kind === 'sku') {
          throw pickSkuMismatch();
        }
        if (!decision.ok && decision.kind === 'cell') {
          throw pickCellMismatch();
        }
        if (!decision.ok && decision.kind === 'overpick') {
          throw pickOverQty();
        }
        if (!decision.ok) {
          throw pickNotReady('Подтверждение отбора отклонено.');
        }

        const completeSkuCodes = new Set(decision.completeSkuCodes);
        const hasShortage = decision.shortageSkuCodes.length > 0;
        const allocationsToPost = allocations.filter((allocation) =>
          completeSkuCodes.has(allocation.skuCode),
        );

        if (allocationsToPost.length === 0 && hasShortage) {
          const result = {
            commandId,
            type: 'confirm' as const,
            taskId: task.id,
            orderId: order.id,
            status: 'exception',
            exceptionCode: 'pick_shortage',
            exceptionMessage:
              'Недобор: строка отклонена целиком, резерв сохранён, задание переведено в исключение.',
            moved: false,
            replayed: false,
          };
          await client.query(
            `UPDATE picking_tasks
             SET status = 'exception', exception_code = $2, exception_message = $3, result = $4::jsonb, updated_at = now()
             WHERE id = $1`,
            [task.id, result.exceptionCode, result.exceptionMessage, JSON.stringify(result)],
          );
          await this.insertCommand(client, commandId, task.id, 'confirm', fingerprint, result);
          return { result };
        }

        return {
          taskId: task.id,
          orderId: order.id,
          hasShortage,
          allocationsToPost,
        };
      });

      if ('replay' in prepared && prepared.replay) {
        return prepared.replay;
      }
      if ('result' in prepared && prepared.result) {
        return prepared.result;
      }

      const movements: Array<{
        skuCode: string;
        fromLocationCode: string;
        toLocationCode: string;
        qty: number;
      }> = [];
      let operationIndex = 0;
      for (const skuAllocations of this.groupAllocationsBySku(prepared.allocationsToPost)) {
        const lineMovements = await this.db.withTransaction(async (client) => {
          const task = await this.lockTask(client, prepared.taskId);
          if (!task) {
            throw new WmsError(HttpStatus.NOT_FOUND, 'pick_task_not_found', 'Задание отбора не найдено');
          }
          this.assertTaskAcceptsNewConfirm(task);

          const order = await this.lockOrder(client, prepared.orderId);
          if (!order) {
            throw new WmsError(HttpStatus.NOT_FOUND, 'order_not_found', 'Заказ не найден');
          }
          if (order.status !== 'reserved') {
            throw pickNotReady('Отбор доступен только для зарезервированного заказа.');
          }

          await this.lockSkuPickState(client, skuAllocations[0].skuId);
          await client.query(
            `SELECT qty FROM stock_balances WHERE location_id = $1 AND sku_id = $2 FOR UPDATE`,
            [SYNTHETIC.packLocationId, skuAllocations[0].skuId],
          );

          const activeAllocations = (await this.loadActiveAllocations(client, prepared.orderId)).filter(
            (allocation) => allocation.skuId === skuAllocations[0].skuId,
          );
          if (activeAllocations.length === 0) {
            throw pickNotReady('Активная allocation отсутствует. Подтверждение отклонено.');
          }

          return this.postCompleteLines(client, {
            commandId,
            taskId: prepared.taskId,
            orderId: prepared.orderId,
            allocations: activeAllocations,
            startIndex: operationIndex,
          });
        });
        movements.push(...lineMovements);
        operationIndex += lineMovements.length;
      }

      return this.db.withTransaction(async (client) => {
        const replay = await this.replayCommand(client, commandId, 'confirm', fingerprint, taskId);
        if (replay) {
          return replay;
        }

        const task = await this.lockTask(client, prepared.taskId);
        if (!task) {
          throw new WmsError(HttpStatus.NOT_FOUND, 'pick_task_not_found', 'Задание отбора не найдено');
        }
        this.assertTaskAcceptsNewConfirm(task);

        const order = await this.lockOrder(client, prepared.orderId);
        if (!order) {
          throw new WmsError(HttpStatus.NOT_FOUND, 'order_not_found', 'Заказ не найден');
        }

        const remainingAllocations = await this.loadActiveAllocations(client, order.id);
        if (remainingAllocations.length === 0 && !prepared.hasShortage) {
          await client.query(`UPDATE fbs_orders SET status = 'ready_to_pack' WHERE id = $1`, [order.id]);
          const result = {
            commandId,
            type: 'confirm' as const,
            taskId: task.id,
            orderId: order.id,
            orderCode: order.code,
            status: 'ready_to_pack',
            packLocationCode: SYNTHETIC.packLocationCode,
            movements,
            moved: true,
            replayed: false,
          };
          await client.query(
            `UPDATE picking_tasks
             SET status = 'completed', exception_code = NULL, exception_message = NULL, result = $2::jsonb, updated_at = now()
             WHERE id = $1`,
            [task.id, JSON.stringify(result)],
          );
          await this.insertCommand(client, commandId, task.id, 'confirm', fingerprint, result);
          return result;
        }

        if (prepared.hasShortage) {
          const result = {
            commandId,
            type: 'confirm' as const,
            taskId: task.id,
            orderId: order.id,
            orderCode: order.code,
            status: 'exception',
            exceptionCode: 'pick_shortage',
            exceptionMessage:
              'Недобор: строка отклонена целиком, резерв сохранён, задание переведено в исключение.',
            packLocationCode: SYNTHETIC.packLocationCode,
            movements,
            moved: movements.length > 0,
            replayed: false,
          };
          await client.query(
            `UPDATE picking_tasks
             SET status = 'exception', exception_code = $2, exception_message = $3, result = $4::jsonb, updated_at = now()
             WHERE id = $1`,
            [task.id, result.exceptionCode, result.exceptionMessage, JSON.stringify(result)],
          );
          await this.insertCommand(client, commandId, task.id, 'confirm', fingerprint, result);
          return result;
        }

        const result = {
          commandId,
          type: 'confirm' as const,
          taskId: task.id,
          orderId: order.id,
          orderCode: order.code,
          status: 'reserved',
          packLocationCode: SYNTHETIC.packLocationCode,
          movements,
          moved: movements.length > 0,
          replayed: false,
        };
        await client.query(
          `UPDATE picking_tasks
           SET status = 'open', exception_code = NULL, exception_message = NULL, result = $2::jsonb, updated_at = now()
           WHERE id = $1`,
          [task.id, JSON.stringify(result)],
        );
        await this.insertCommand(client, commandId, task.id, 'confirm', fingerprint, result);
        return result;
      });
    });
  }

  private async postCompleteLines(
    client: PoolClient,
    input: {
      commandId: string;
      taskId: string;
      orderId: string;
      allocations: PickAllocation[];
      startIndex?: number;
    },
  ): Promise<
    Array<{
      skuCode: string;
      fromLocationCode: string;
      toLocationCode: string;
      qty: number;
    }>
  > {
    const movements: Array<{
      skuCode: string;
      fromLocationCode: string;
      toLocationCode: string;
      qty: number;
    }> = [];
    const postedSkuIds = new Set<string>();
    const startIndex = input.startIndex ?? 0;

    for (const [index, allocation] of input.allocations.entries()) {
      const sourceQty = await this.lockStock(client, allocation.skuId, allocation.locationId);
      if (sourceQty < allocation.qty) {
        throw new WmsError(
          HttpStatus.CONFLICT,
          'insufficient_stock',
          'Недостаточно остатка в назначенной ячейке отбора. Учёт не изменён.',
        );
      }
      await this.addStock(client, allocation.skuId, allocation.locationId, -allocation.qty);
      await this.addStock(client, allocation.skuId, SYNTHETIC.packLocationId, allocation.qty);
      await this.moveLots(
        client,
        allocation.skuId,
        allocation.locationId,
        SYNTHETIC.packLocationId,
        allocation.qty,
        sourceQty,
      );
      const operationResult = {
        commandId: input.commandId,
        type: 'pick' as const,
        taskId: input.taskId,
        orderId: input.orderId,
        skuCode: allocation.skuCode,
        qty: allocation.qty,
        fromLocationCode: allocation.locationCode,
        toLocationCode: SYNTHETIC.packLocationCode,
      };
      await this.insertPickOperation(client, {
        commandId: `${input.commandId}#${startIndex + index + 1}`,
        skuId: allocation.skuId,
        qty: allocation.qty,
        fromLocationId: allocation.locationId,
        toLocationId: SYNTHETIC.packLocationId,
        result: operationResult,
      });
      movements.push({
        skuCode: allocation.skuCode,
        fromLocationCode: allocation.locationCode,
        toLocationCode: SYNTHETIC.packLocationCode,
        qty: allocation.qty,
      });
      postedSkuIds.add(allocation.skuId);
    }

    for (const skuId of postedSkuIds) {
      await client.query(
        `UPDATE pick_reservations
         SET status = 'consumed'
         WHERE order_id = $1 AND sku_id = $2 AND status = 'active'`,
        [input.orderId, skuId],
      );
      await client.query(
        `UPDATE stock_reservations
         SET status = 'consumed'
         WHERE order_id = $1 AND sku_id = $2 AND status = 'active'`,
        [input.orderId, skuId],
      );
    }

    return movements;
  }

  private assertTaskAcceptsNewConfirm(task: TaskRow): void {
    if (task.status === 'completed') {
      throw pickTaskConflict('Задание уже выполнено. Новое подтверждение отклонено.');
    }
    if (task.status === 'exception') {
      throw pickTaskConflict('Задание в исключении. Новое подтверждение отклонено.');
    }
  }

  private groupAllocationsBySku(allocations: PickAllocation[]): PickAllocation[][] {
    const groups: PickAllocation[][] = [];
    for (const allocation of allocations) {
      const last = groups[groups.length - 1];
      if (last && last[0].skuId === allocation.skuId) {
        last.push(allocation);
      } else {
        groups.push([allocation]);
      }
    }
    return groups;
  }

  private async withTaskAdvisoryLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const digest = createHash('sha256').update(`pick-confirm:${taskId}`).digest();
    const key1 = digest.readInt32BE(0);
    const key2 = digest.readInt32BE(4);
    const client = await this.db.getPool().connect();
    try {
      await client.query('SELECT pg_advisory_lock($1, $2)', [key1, key2]);
      return await fn();
    } finally {
      try {
        await client.query('SELECT pg_advisory_unlock($1, $2)', [key1, key2]);
      } finally {
        client.release();
      }
    }
  }

  private parsePicks(value: unknown): SubmittedPick[] {
    if (!Array.isArray(value) || value.length === 0) {
      throw invalidQuantity('Нужен список подтверждённых строк отбора.');
    }
    return value.map((item) => {
      if (!item || typeof item !== 'object') {
        throw invalidQuantity('Строка отбора задана неверно.');
      }
      const row = item as { skuCode?: unknown; locationCode?: unknown; qty?: unknown };
      const skuCode = typeof row.skuCode === 'string' ? row.skuCode.trim() : '';
      const locationCode = typeof row.locationCode === 'string' ? row.locationCode.trim() : '';
      const qty = parsePositiveInt(row.qty);
      if (!skuCode || !locationCode || qty === null) {
        throw invalidQuantity('Каждая строка отбора должна содержать SKU, ячейку и целое количество.');
      }
      return { skuCode, locationCode, qty };
    });
  }

  private async createTask(client: PoolClient, orderId: string, commandId: string): Promise<TaskRow> {
    const id = randomUUID();
    const result = { taskId: id, orderId, status: 'open' };
    await client.query(
      `INSERT INTO picking_tasks (id, command_id, order_id, status, result)
       VALUES ($1, $2, $3, 'open', $4::jsonb)`,
      [id, commandId, orderId, JSON.stringify(result)],
    );
    return {
      id,
      command_id: commandId,
      order_id: orderId,
      status: 'open',
      exception_code: null,
      exception_message: null,
      result,
    };
  }

  private toCurrentDto(
    order: OrderHeader,
    lines: OrderLine[],
    allocations: PickAllocation[],
    task: TaskRow | null,
  ) {
    const pickable = order.status === 'reserved' && allocations.length > 0;
    return {
      warehouse: { code: SYNTHETIC.warehouseCode, name: SYNTHETIC.warehouseName },
      packLocation: { code: SYNTHETIC.packLocationCode, name: SYNTHETIC.packLocationName },
      pickable,
      order: {
        id: order.id,
        code: order.code,
        status: order.status,
        lines: lines.map((line) => ({
          id: line.id,
          sku: { id: line.sku_id, code: line.sku_code, name: line.sku_name },
          requestedQty: Number(line.requested_qty),
          reservedQty: Number(line.reserved_qty),
          allocations: allocations
            .filter((allocation) => allocation.skuId === line.sku_id)
            .map((allocation) => ({
              locationCode: allocation.locationCode,
              qty: allocation.qty,
            })),
        })),
      },
      task: task
        ? {
            id: task.id,
            status: task.status,
            exceptionCode: task.exception_code,
            exceptionMessage: task.exception_message,
          }
        : null,
    };
  }

  private async lockOrder(client: PoolClient, orderId: string): Promise<OrderHeader | null> {
    const locked = await client.query<OrderHeader>(
      `SELECT id, code, status FROM fbs_orders WHERE id = $1 FOR UPDATE`,
      [orderId],
    );
    return locked.rows[0] ?? null;
  }

  private async loadLines(client: PoolClient, orderId: string): Promise<OrderLine[]> {
    const result = await client.query<OrderLine>(
      `SELECT l.id, l.sku_id, sku.code AS sku_code, sku.name AS sku_name, l.requested_qty, l.reserved_qty
       FROM fbs_order_lines l
       JOIN skus sku ON sku.id = l.sku_id
       WHERE l.order_id = $1
       ORDER BY sku.code`,
      [orderId],
    );
    return result.rows;
  }

  private async loadActiveAllocations(client: PoolClient, orderId: string): Promise<PickAllocation[]> {
    const result = await client.query<{
      sku_id: string;
      sku_code: string;
      location_id: string;
      location_code: string;
      qty: number;
    }>(
      `SELECT pr.sku_id, sku.code AS sku_code, pr.location_id, loc.code AS location_code, pr.qty
       FROM pick_reservations pr
       JOIN skus sku ON sku.id = pr.sku_id
       JOIN locations loc ON loc.id = pr.location_id
       WHERE pr.order_id = $1 AND pr.status = 'active'
       ORDER BY sku.code, loc.code`,
      [orderId],
    );
    return result.rows.map((row) => ({
      skuId: row.sku_id,
      skuCode: row.sku_code,
      locationId: row.location_id,
      locationCode: row.location_code,
      qty: Number(row.qty),
    }));
  }

  private async loadOpenTask(client: PoolClient, orderId: string): Promise<TaskRow | null> {
    const result = await client.query<TaskRow>(
      `SELECT id, command_id, order_id, status, exception_code, exception_message, result
       FROM picking_tasks
       WHERE order_id = $1 AND status IN ('open', 'exception')
       ORDER BY created_at DESC
       LIMIT 1`,
      [orderId],
    );
    return result.rows[0] ?? null;
  }

  private async lockTask(client: PoolClient, taskId: string): Promise<TaskRow | null> {
    const result = await client.query<TaskRow>(
      `SELECT id, command_id, order_id, status, exception_code, exception_message, result
       FROM picking_tasks WHERE id = $1 FOR UPDATE`,
      [taskId],
    );
    return result.rows[0] ?? null;
  }

  private async lockSkuPickState(client: PoolClient, skuId: string): Promise<void> {
    await client.query(`SELECT id FROM skus WHERE id = $1 FOR UPDATE`, [skuId]);
    await client.query(
      `SELECT b.location_id
       FROM stock_balances b
       JOIN locations l ON l.id = b.location_id
       WHERE b.sku_id = $1 AND l.kind IN ('pick', 'pack')
       ORDER BY b.location_id
       FOR UPDATE OF b`,
      [skuId],
    );
    await client.query(
      `SELECT id FROM stock_reservations
       WHERE sku_id = $1 AND status = 'active'
       ORDER BY id
       FOR UPDATE`,
      [skuId],
    );
    await client.query(
      `SELECT id FROM pick_reservations
       WHERE sku_id = $1 AND status = 'active'
       ORDER BY location_id, id
       FOR UPDATE`,
      [skuId],
    );
  }

  private async lockStock(client: PoolClient, skuId: string, locationId: string): Promise<number> {
    const result = await client.query<{ qty: number }>(
      `SELECT qty FROM stock_balances WHERE sku_id = $1 AND location_id = $2 FOR UPDATE`,
      [skuId, locationId],
    );
    return result.rows[0] ? Number(result.rows[0].qty) : 0;
  }

  private async addStock(
    client: PoolClient,
    skuId: string,
    locationId: string,
    delta: number,
  ): Promise<void> {
    if (delta >= 0) {
      await client.query(
        `INSERT INTO stock_balances (sku_id, location_id, qty)
         VALUES ($1, $2, $3)
         ON CONFLICT (sku_id, location_id)
         DO UPDATE SET qty = stock_balances.qty + EXCLUDED.qty`,
        [skuId, locationId, delta],
      );
      return;
    }
    const updated = await client.query(
      `UPDATE stock_balances
       SET qty = qty + $3
       WHERE sku_id = $1 AND location_id = $2 AND qty + $3 >= 0`,
      [skuId, locationId, delta],
    );
    if (updated.rowCount !== 1) {
      throw new WmsError(
        HttpStatus.CONFLICT,
        'insufficient_stock',
        'Недостаточно остатка в исходной локации.',
      );
    }
  }

  private async moveLots(
    client: PoolClient,
    skuId: string,
    fromLocationId: string,
    toLocationId: string,
    qty: number,
    sourceQty: number,
  ): Promise<void> {
    const lots = await client.query<{
      id: string;
      lot_code: string;
      expires_on: string | null;
      quality: string;
      qty: number;
    }>(
      `SELECT id, lot_code, expires_on, quality, qty
       FROM stock_lots
       WHERE sku_id = $1 AND location_id = $2 AND qty > 0
       ORDER BY expires_on NULLS LAST, lot_code
       FOR UPDATE`,
      [skuId, fromLocationId],
    );
    if (lots.rows.length === 0) {
      if (sourceQty > 0) {
        throw pickLotCoverageMismatch();
      }
      return;
    }
    const availableQty = lots.rows.reduce((sum, lot) => sum + Number(lot.qty), 0);
    if (availableQty < qty) {
      throw pickLotCoverageMismatch();
    }
    let remaining = qty;
    for (const lot of lots.rows) {
      if (remaining <= 0) {
        break;
      }
      const take = Math.min(remaining, Number(lot.qty));
      await client.query(`UPDATE stock_lots SET qty = qty - $2 WHERE id = $1`, [lot.id, take]);
      await client.query(
        `INSERT INTO stock_lots (id, sku_id, location_id, lot_code, expires_on, quality, qty)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (sku_id, location_id, lot_code, quality)
         DO UPDATE SET qty = stock_lots.qty + EXCLUDED.qty`,
        [randomUUID(), skuId, toLocationId, lot.lot_code, lot.expires_on, lot.quality, take],
      );
      remaining -= take;
    }
    if (remaining > 0) {
      throw pickLotCoverageMismatch();
    }
  }

  private async insertPickOperation(
    client: PoolClient,
    input: {
      commandId: string;
      skuId: string;
      qty: number;
      fromLocationId: string;
      toLocationId: string;
      result: Record<string, unknown>;
    },
  ): Promise<void> {
    await client.query(
      `INSERT INTO operations (
         id, command_id, type, shipment_id, sku_id, qty, from_location_id, to_location_id, operator_id, result
       ) VALUES ($1, $2, 'pick', NULL, $3, $4, $5, $6, $7, $8::jsonb)`,
      [
        randomUUID(),
        input.commandId,
        input.skuId,
        input.qty,
        input.fromLocationId,
        input.toLocationId,
        SYNTHETIC.operatorId,
        JSON.stringify(input.result),
      ],
    );
  }

  private fingerprintCommand(input: PickCommandFingerprintInput): string {
    return createHash('sha256').update(canonicalizePickCommand(input)).digest('hex');
  }

  private async replayCommand(
    client: PoolClient,
    commandId: string,
    action: CommandRow['action'],
    fingerprint: string,
    taskId?: string,
  ): Promise<Record<string, unknown> | null> {
    const existing = await client.query<CommandRow>(
      `SELECT command_id, task_id, action, payload_fingerprint, result
       FROM picking_commands WHERE command_id = $1`,
      [commandId],
    );
    const row = existing.rows[0];
    if (!row) {
      return null;
    }
    if (
      row.action !== action ||
      (taskId && row.task_id !== taskId) ||
      row.payload_fingerprint !== fingerprint
    ) {
      throw commandConflict();
    }
    return { ...row.result, replayed: true };
  }

  private async assertCommandFree(client: PoolClient, commandId: string): Promise<void> {
    const operation = await client.query(
      `SELECT 1 FROM operations WHERE command_id = $1 OR command_id LIKE $2`,
      [commandId, `${commandId}#%`],
    );
    const reservation = await client.query(
      `SELECT 1 FROM stock_reservations WHERE command_id = $1 OR command_id LIKE $2`,
      [commandId, `${commandId}#%`],
    );
    const replenishment = await client.query(
      `SELECT 1 FROM replenishment_commands WHERE command_id = $1`,
      [commandId],
    );
    const reserved = await client.query(`SELECT 1 FROM reserve_commands WHERE command_id = $1`, [
      commandId,
    ]);
    const pickingTask = await client.query(`SELECT 1 FROM picking_tasks WHERE command_id = $1`, [
      commandId,
    ]);
    if (
      operation.rowCount ||
      reservation.rowCount ||
      replenishment.rowCount ||
      reserved.rowCount ||
      pickingTask.rowCount
    ) {
      throw commandConflict();
    }
  }

  private async insertCommand(
    client: PoolClient,
    commandId: string,
    taskId: string,
    action: CommandRow['action'],
    fingerprint: string,
    result: Record<string, unknown>,
  ): Promise<void> {
    try {
      await client.query(
        `INSERT INTO picking_commands (command_id, task_id, action, payload_fingerprint, result)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [commandId, taskId, action, fingerprint, JSON.stringify(result)],
      );
    } catch (error) {
      const pgError = error as { code?: string };
      if (pgError.code === '23505') {
        throw new WmsError(
          HttpStatus.CONFLICT,
          'duplicate_command',
          'Команда уже обрабатывается. Повторите запрос.',
        );
      }
      throw error;
    }
  }
}
