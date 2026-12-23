import { HttpStatus, Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PoolClient } from 'pg';
import { DatabaseService } from '../db/database.service';
import { SYNTHETIC } from '../db/ids';
import { parseCommandId } from './quantity';
import {
  availableToOrder,
  belowMinTriggered,
  describeMissingPickTarget,
  isBlockedLocationKind,
  isBlockedQuality,
  isOpenTaskStatus,
  isPickLocationKind,
  isSourceLocationKind,
  PickCandidate,
  pickFreeRemainder,
  qtyBelowMin,
  qtyManual,
  qtyOrderDeficit,
  ReplenishmentMode,
  selectPickTarget,
  selectSingleSource,
  SourceCandidate,
  SourceStrategy,
} from './replenishment';
import {
  commandConflict,
  invalidCommand,
  replenishmentConfirmBlockedByLegacyReservation,
  replenishmentHistoricalLocked,
  replenishmentNotNeeded,
  replenishmentReverseBlockedByReservation,
  replenishmentRuleInvalid,
  replenishmentTaskConflict,
  WmsError,
} from './wms.errors';

type RuleRow = {
  sku_id: string;
  sku_code: string;
  mode: ReplenishmentMode;
  min_qty: number | null;
  target_qty: number;
  source_strategy: SourceStrategy;
};

type TaskRow = {
  id: string;
  command_id: string;
  sku_id: string;
  mode: ReplenishmentMode;
  order_id: string | null;
  qty: number;
  source_location_id: string | null;
  target_location_id: string | null;
  status: 'open' | 'exception' | 'completed' | 'cancelled';
  exception_code: string | null;
  exception_message: string | null;
  result: Record<string, unknown>;
};

type CommandRow = {
  command_id: string;
  task_id: string;
  action: 'create' | 'confirm' | 'cancel' | 'reverse';
  result: Record<string, unknown>;
};

type LocationStockRow = {
  location_id: string;
  location_code: string;
  kind: string;
  zone: string | null;
  proximity: number;
  capacity: number;
  active: boolean;
  qty: number;
};

@Injectable()
export class ReplenishmentService {
  constructor(private readonly db: DatabaseService) {}

  async getCurrent() {
    const rule = await this.loadRule(this.db.getPool(), SYNTHETIC.skuId);
    const tasks = await this.db.query<TaskRow>(
      `SELECT id, command_id, sku_id, mode, order_id, qty, source_location_id, target_location_id,
              status, exception_code, exception_message, result
       FROM replenishment_tasks
       ORDER BY created_at ASC, id ASC`,
    );
    return {
      sku: { id: SYNTHETIC.skuId, code: SYNTHETIC.skuCode, name: SYNTHETIC.skuName },
      rule: rule
        ? {
            mode: rule.mode,
            minQty: rule.min_qty,
            targetQty: rule.target_qty,
            sourceStrategy: rule.source_strategy,
          }
        : null,
      tasks: await Promise.all(tasks.rows.map((task) => this.toTaskDto(this.db.getPool(), task))),
    };
  }

  async create(body: { commandId?: unknown; skuId?: unknown; orderId?: unknown }) {
    const commandId = parseCommandId(body.commandId);
    if (!commandId) {
      throw invalidCommand();
    }
    const skuId = typeof body.skuId === 'string' && body.skuId ? body.skuId : SYNTHETIC.skuId;
    const orderId = typeof body.orderId === 'string' && body.orderId ? body.orderId : null;

    return this.db.withTransaction(async (client) => {
      const replay = await this.replayCommand(client, commandId, 'create');
      if (replay) {
        return replay;
      }
      await this.assertCommandFree(client, commandId);
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`replenish:${skuId}`]);
      await client.query(`SELECT id FROM skus WHERE id = $1 FOR UPDATE`, [skuId]);

      const rule = await this.loadRule(client, skuId);
      if (!rule) {
        throw replenishmentRuleInvalid('Для SKU не задано правило пополнения с ровно одним режимом.');
      }
      if (rule.mode === 'order_deficit' && !orderId) {
        throw replenishmentRuleInvalid('Для режима «дефицит под заказ» нужен заказ.');
      }
      if (rule.mode !== 'order_deficit' && orderId) {
        throw replenishmentRuleInvalid('Заказ можно указать только в режиме «дефицит под заказ».');
      }

      const plan = await this.buildPlan(client, rule, orderId);
      if (plan.neededQty <= 0) {
        throw replenishmentNotNeeded(plan.skipReason);
      }

      const taskId = randomUUID();
      const status = plan.exceptionCode ? 'exception' : 'open';
      const result = {
        commandId,
        type: 'create' as const,
        taskId,
        skuCode: rule.sku_code,
        mode: rule.mode,
        orderId,
        qty: plan.neededQty,
        sourceLocationCode: plan.source?.locationCode ?? null,
        targetLocationCode: plan.target?.locationCode ?? null,
        status,
        exceptionCode: plan.exceptionCode,
        exceptionMessage: plan.exceptionMessage,
        replayed: false,
      };

      await client.query(
        `INSERT INTO replenishment_tasks (
           id, command_id, sku_id, mode, order_id, qty, source_location_id, target_location_id,
           status, exception_code, exception_message, result
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)`,
        [
          taskId,
          commandId,
          skuId,
          rule.mode,
          orderId,
          plan.neededQty,
          plan.source?.locationId ?? null,
          plan.target?.locationId ?? null,
          status,
          plan.exceptionCode,
          plan.exceptionMessage,
          JSON.stringify(result),
        ],
      );

      await this.insertCommand(client, commandId, taskId, 'create', result);
      return result;
    });
  }

  async confirm(taskId: string, body: { commandId?: unknown }) {
    const commandId = parseCommandId(body.commandId);
    if (!commandId) {
      throw invalidCommand();
    }

    return this.db.withTransaction(async (client) => {
      const replay = await this.replayCommand(client, commandId, 'confirm', taskId);
      if (replay) {
        return replay;
      }
      await this.assertCommandFree(client, commandId);

      const task = await this.lockTask(client, taskId);
      if (!task) {
        throw new WmsError(HttpStatus.NOT_FOUND, 'replenishment_not_found', 'Задание пополнения не найдено');
      }
      if (task.status === 'completed') {
        throw replenishmentTaskConflict('Задание уже выполнено. Новое подтверждение отклонено.');
      }
      if (task.status === 'cancelled') {
        throw replenishmentTaskConflict('Отменённое задание нельзя провести.');
      }

      await this.lockConfirmReservationState(client, task.sku_id);

      const evaluation = await this.evaluateMovement(client, task);
      if (evaluation.exceptionCode) {
        const result = {
          commandId,
          type: 'confirm' as const,
          taskId: task.id,
          qty: Number(task.qty),
          status: 'exception',
          exceptionCode: evaluation.exceptionCode,
          exceptionMessage: evaluation.exceptionMessage,
          moved: false,
          replayed: false,
        };
        await client.query(
          `UPDATE replenishment_tasks
           SET status = 'exception', exception_code = $2, exception_message = $3, result = $4::jsonb, updated_at = now()
           WHERE id = $1`,
          [task.id, evaluation.exceptionCode, evaluation.exceptionMessage, JSON.stringify(result)],
        );
        await this.insertCommand(client, commandId, task.id, 'confirm', result);
        return result;
      }

      const qty = Number(task.qty);
      await this.assertConfirmKeepsLegacyStorageReservations(
        client,
        task.sku_id,
        task.source_location_id!,
        qty,
      );
      await this.moveStock(client, task.sku_id, task.source_location_id!, task.target_location_id!, qty);

      const source = await this.loadLocation(client, task.source_location_id!);
      const target = await this.loadLocation(client, task.target_location_id!);
      const sku = await this.loadRule(client, task.sku_id);
      const operationId = randomUUID();
      const result = {
        commandId,
        type: 'replenish' as const,
        taskId: task.id,
        operationId,
        skuCode: sku?.sku_code ?? SYNTHETIC.skuCode,
        qty,
        fromLocationCode: source?.location_code ?? null,
        toLocationCode: target?.location_code ?? null,
        status: 'completed',
        moved: true,
        replayed: false,
      };

      await this.insertOperation(client, {
        id: operationId,
        commandId,
        type: 'replenish',
        skuId: task.sku_id,
        qty,
        fromLocationId: task.source_location_id,
        toLocationId: task.target_location_id,
        taskId: task.id,
        reversesOperationId: null,
        result,
      });
      await client.query(
        `UPDATE replenishment_tasks
         SET status = 'completed', exception_code = NULL, exception_message = NULL, result = $2::jsonb, updated_at = now()
         WHERE id = $1`,
        [task.id, JSON.stringify(result)],
      );
      await this.insertCommand(client, commandId, task.id, 'confirm', result);
      return result;
    });
  }

  async cancel(taskId: string, body: { commandId?: unknown }) {
    const commandId = parseCommandId(body.commandId);
    if (!commandId) {
      throw invalidCommand();
    }

    return this.db.withTransaction(async (client) => {
      const replay = await this.replayCommand(client, commandId, 'cancel', taskId);
      if (replay) {
        return replay;
      }
      await this.assertCommandFree(client, commandId);

      const task = await this.lockTask(client, taskId);
      if (!task) {
        throw new WmsError(HttpStatus.NOT_FOUND, 'replenishment_not_found', 'Задание пополнения не найдено');
      }
      if (task.status === 'completed') {
        throw replenishmentHistoricalLocked();
      }
      if (task.status === 'cancelled') {
        throw replenishmentTaskConflict('Задание уже отменено.');
      }

      const result = {
        commandId,
        type: 'cancel' as const,
        taskId: task.id,
        qty: Number(task.qty),
        status: 'cancelled',
        moved: false,
        replayed: false,
      };
      await client.query(
        `UPDATE replenishment_tasks
         SET status = 'cancelled', exception_code = NULL, exception_message = NULL, result = $2::jsonb, updated_at = now()
         WHERE id = $1`,
        [task.id, JSON.stringify(result)],
      );
      await this.insertCommand(client, commandId, task.id, 'cancel', result);
      return result;
    });
  }

  async reverse(taskId: string, body: { commandId?: unknown }) {
    const commandId = parseCommandId(body.commandId);
    if (!commandId) {
      throw invalidCommand();
    }

    return this.db.withTransaction(async (client) => {
      const replay = await this.replayCommand(client, commandId, 'reverse', taskId);
      if (replay) {
        return replay;
      }
      await this.assertCommandFree(client, commandId);

      const task = await this.lockTask(client, taskId);
      if (!task) {
        throw new WmsError(HttpStatus.NOT_FOUND, 'replenishment_not_found', 'Задание пополнения не найдено');
      }
      if (task.status !== 'completed') {
        throw replenishmentTaskConflict(
          'Обратное движение доступно только после проведённого пополнения.',
        );
      }

      const original = await client.query<{ id: string }>(
        `SELECT id FROM operations
         WHERE replenishment_task_id = $1 AND type = 'replenish'
         ORDER BY created_at ASC, id ASC
         LIMIT 1`,
        [task.id],
      );
      const originalId = original.rows[0]?.id;
      if (!originalId) {
        throw replenishmentTaskConflict('Исходное движение пополнения не найдено.');
      }
      const existingReverse = await client.query(
        `SELECT id FROM operations WHERE reverses_operation_id = $1`,
        [originalId],
      );
      if (existingReverse.rowCount) {
        throw replenishmentTaskConflict('Обратное движение для исходной операции уже создано.');
      }

      const qty = Number(task.qty);
      await this.assertReverseKeepsActiveReservations(
        client,
        task.sku_id,
        task.target_location_id!,
        task.source_location_id!,
        qty,
      );
      await this.moveStock(client, task.sku_id, task.target_location_id!, task.source_location_id!, qty);

      const source = await this.loadLocation(client, task.source_location_id!);
      const target = await this.loadLocation(client, task.target_location_id!);
      const sku = await this.loadRule(client, task.sku_id);
      const operationId = randomUUID();
      const result = {
        commandId,
        type: 'replenish_reverse' as const,
        taskId: task.id,
        operationId,
        reversesOperationId: originalId,
        skuCode: sku?.sku_code ?? SYNTHETIC.skuCode,
        qty,
        fromLocationCode: target?.location_code ?? null,
        toLocationCode: source?.location_code ?? null,
        status: 'completed',
        moved: true,
        replayed: false,
      };

      await this.insertOperation(client, {
        id: operationId,
        commandId,
        type: 'replenish_reverse',
        skuId: task.sku_id,
        qty,
        fromLocationId: task.target_location_id,
        toLocationId: task.source_location_id,
        taskId: task.id,
        reversesOperationId: originalId,
        result,
      });
      await this.insertCommand(client, commandId, task.id, 'reverse', result);
      return result;
    });
  }

  private async buildPlan(
    client: PoolClient,
    rule: RuleRow,
    orderId: string | null,
  ): Promise<{
    neededQty: number;
    skipReason: string;
    source: SourceCandidate | null;
    target: PickCandidate | null;
    exceptionCode: string | null;
    exceptionMessage: string | null;
  }> {
    const pickFace = await this.loadPrimaryPickFace(client, rule.sku_id);
    const pickQty = pickFace ? await this.locationQty(client, rule.sku_id, pickFace.locationId) : 0;
    const reservedAll = pickFace
      ? await this.pickReservedQty(client, rule.sku_id, pickFace.locationId, null)
      : 0;
    const pickFree = pickFreeRemainder(pickQty, reservedAll);
    const openAssigned = await this.openAssignedQty(client, rule.sku_id, null);
    const openAssignedForOrder = orderId
      ? await this.openAssignedQty(client, rule.sku_id, orderId)
      : 0;

    let neededQty = 0;
    let skipReason = 'Пополнение не требуется.';
    if (rule.mode === 'below_min') {
      if (rule.min_qty === null) {
        throw replenishmentRuleInvalid('Для режима «ниже минимума» нужен порог.');
      }
      if (!belowMinTriggered(pickFree, openAssigned, Number(rule.min_qty))) {
        return {
          neededQty: 0,
          skipReason: 'Свободный остаток отбора и открытые назначения не ниже порога.',
          source: null,
          target: null,
          exceptionCode: null,
          exceptionMessage: null,
        };
      }
      neededQty = qtyBelowMin(Number(rule.target_qty), pickFree, openAssigned);
      skipReason = 'Расчётное количество пополнения равно нулю.';
    } else if (rule.mode === 'manual') {
      neededQty = qtyManual(Number(rule.target_qty), pickFree, openAssigned);
      skipReason = 'Свободный остаток и открытые назначения уже покрывают целевой уровень.';
    } else {
      const orderNeed = await this.orderNeed(client, orderId!, rule.sku_id);
      const otherReserved = pickFace
        ? await this.pickReservedQty(client, rule.sku_id, pickFace.locationId, orderId)
        : 0;
      const freeForOrder = availableToOrder(pickQty, otherReserved);
      neededQty = qtyOrderDeficit(orderNeed, freeForOrder, openAssignedForOrder);
      skipReason = 'Дефицит заказа уже покрыт доступным остатком и открытым назначением.';
    }

    if (neededQty <= 0) {
      return {
        neededQty: 0,
        skipReason,
        source: null,
        target: null,
        exceptionCode: null,
        exceptionMessage: null,
      };
    }

    const target = selectPickTarget(await this.loadPickCandidates(client, rule.sku_id), neededQty);
    const source = selectSingleSource(
      rule.source_strategy,
      await this.loadSourceCandidates(client, rule.sku_id),
    );

    if (!target) {
      return {
        neededQty,
        skipReason,
        source,
        target: null,
        exceptionCode: 'no_valid_target',
        exceptionMessage: describeMissingPickTarget(
          await this.loadPickCandidates(client, rule.sku_id),
          neededQty,
        ),
      };
    }
    if (!source) {
      return {
        neededQty,
        skipReason,
        source: null,
        target,
        exceptionCode: 'no_valid_source',
        exceptionMessage: 'Нет допустимого источника с пригодным свободным количеством.',
      };
    }
    return {
      neededQty,
      skipReason,
      source,
      target,
      exceptionCode: null,
      exceptionMessage: null,
    };
  }

  private async evaluateMovement(
    client: PoolClient,
    task: TaskRow,
  ): Promise<{ exceptionCode: string | null; exceptionMessage: string | null }> {
    if (!task.target_location_id) {
      return {
        exceptionCode: 'no_valid_target',
        exceptionMessage: task.exception_message ?? 'Нет допустимой целевой ячейки отбора.',
      };
    }
    if (!task.source_location_id) {
      return {
        exceptionCode: 'no_valid_source',
        exceptionMessage: task.exception_message ?? 'Нет допустимого источника.',
      };
    }

    const target = await this.loadLocation(client, task.target_location_id);
    const compatible = await client.query(
      `SELECT 1 FROM sku_pick_compat WHERE sku_id = $1 AND location_id = $2`,
      [task.sku_id, task.target_location_id],
    );
    if (
      !target ||
      !target.active ||
      !isPickLocationKind(target.kind) ||
      !compatible.rowCount ||
      Number(target.capacity) < Number(task.qty)
    ) {
      return {
        exceptionCode: 'no_valid_target',
        exceptionMessage: 'Целевая ячейка больше не является допустимой ячейкой отбора.',
      };
    }

    const source = await this.loadLocation(client, task.source_location_id);
    if (!source || !source.active || !isSourceLocationKind(source.kind) || isBlockedLocationKind(source.kind)) {
      return {
        exceptionCode: 'source_blocked',
        exceptionMessage: 'Выбранный источник недоступен или находится в HOLD/карантине.',
      };
    }

    const available = await this.sourceGoodQty(client, task.sku_id, task.source_location_id);
    if (available < Number(task.qty)) {
      return {
        exceptionCode: 'insufficient_source',
        exceptionMessage: `Недостаточно свободного количества в выбранном источнике: нужно ${task.qty}, доступно ${available}.`,
      };
    }
    return { exceptionCode: null, exceptionMessage: null };
  }

  private async loadPrimaryPickFace(
    client: PoolClient,
    skuId: string,
  ): Promise<PickCandidate | null> {
    const candidates = (await this.loadPickCandidates(client, skuId))
      .filter(
        (candidate) =>
          candidate.active &&
          isPickLocationKind(candidate.kind) &&
          candidate.compatible &&
          candidate.priority !== null,
      )
      .sort((left, right) => (left.priority ?? 0) - (right.priority ?? 0));
    return candidates[0] ?? null;
  }

  private async loadPickCandidates(client: PoolClient, skuId: string): Promise<PickCandidate[]> {
    const result = await client.query<{
      location_id: string;
      location_code: string;
      active: boolean;
      kind: string;
      compatible: boolean;
      capacity: number;
      priority: number | null;
    }>(
      `SELECT l.id AS location_id, l.code AS location_code, l.active, l.kind,
              EXISTS (
                SELECT 1 FROM sku_pick_compat c WHERE c.sku_id = $1 AND c.location_id = l.id
              ) AS compatible,
              l.capacity, p.priority
       FROM locations l
       LEFT JOIN sku_pick_priorities p ON p.location_id = l.id AND p.sku_id = $1
       WHERE l.kind = 'pick'
       ORDER BY p.priority NULLS LAST, l.code`,
      [skuId],
    );
    return result.rows.map((row) => ({
      locationId: row.location_id,
      locationCode: row.location_code,
      active: row.active,
      kind: row.kind,
      compatible: row.compatible,
      capacity: Number(row.capacity),
      priority: row.priority === null ? null : Number(row.priority),
    }));
  }

  private async loadSourceCandidates(
    client: PoolClient,
    skuId: string,
  ): Promise<SourceCandidate[]> {
    const locations = await client.query<LocationStockRow>(
      `SELECT l.id AS location_id, l.code AS location_code, l.kind, l.zone, l.proximity, l.capacity, l.active,
              COALESCE(b.qty, 0) AS qty
       FROM locations l
       LEFT JOIN stock_balances b ON b.location_id = l.id AND b.sku_id = $1
       WHERE l.active = true`,
      [skuId],
    );
    const priorities = await client.query<{ location_id: string; priority: number }>(
      `SELECT location_id, priority FROM sku_source_priorities WHERE sku_id = $1`,
      [skuId],
    );
    const priorityByLocation = new Map(
      priorities.rows.map((row) => [row.location_id, Number(row.priority)]),
    );
    const lots = await client.query<{
      location_id: string;
      lot_code: string;
      expires_on: Date | string | null;
      quality: string;
      qty: number;
    }>(
      `SELECT location_id, lot_code, expires_on, quality, qty
       FROM stock_lots
       WHERE sku_id = $1 AND qty > 0`,
      [skuId],
    );

    const candidates: SourceCandidate[] = [];
    for (const location of locations.rows) {
      if (!isSourceLocationKind(location.kind) || isBlockedLocationKind(location.kind)) {
        continue;
      }
      const locationLots = lots.rows.filter((lot) => lot.location_id === location.location_id);
      let goodQty = 0;
      let earliestExpiry: string | null = null;
      let earliestLotCode: string | null = null;
      if (locationLots.length === 0) {
        goodQty = Number(location.qty);
      } else {
        for (const lot of locationLots) {
          if (isBlockedQuality(lot.quality) || Number(lot.qty) <= 0) {
            continue;
          }
          goodQty += Number(lot.qty);
          const expiry = lot.expires_on
            ? new Date(lot.expires_on).toISOString().slice(0, 10)
            : null;
          if (
            earliestExpiry === null ||
            (expiry !== null && expiry < earliestExpiry) ||
            (expiry === earliestExpiry &&
              (earliestLotCode === null || lot.lot_code < earliestLotCode))
          ) {
            earliestExpiry = expiry;
            earliestLotCode = lot.lot_code;
          }
        }
      }
      if (goodQty <= 0) {
        continue;
      }
      candidates.push({
        locationId: location.location_id,
        locationCode: location.location_code,
        zone: location.zone,
        proximity: Number(location.proximity),
        goodQty,
        earliestExpiry,
        earliestLotCode,
        priority: priorityByLocation.get(location.location_id) ?? null,
      });
    }
    return candidates;
  }

  private async sourceGoodQty(
    client: PoolClient,
    skuId: string,
    locationId: string,
  ): Promise<number> {
    const location = await this.loadLocation(client, locationId);
    if (!location || isBlockedLocationKind(location.kind) || !isSourceLocationKind(location.kind)) {
      return 0;
    }
    const lots = await client.query<{ quality: string; qty: number }>(
      `SELECT quality, qty FROM stock_lots WHERE sku_id = $1 AND location_id = $2`,
      [skuId, locationId],
    );
    if (lots.rowCount === 0) {
      return this.locationQty(client, skuId, locationId);
    }
    return lots.rows
      .filter((lot) => !isBlockedQuality(lot.quality))
      .reduce((sum, lot) => sum + Number(lot.qty), 0);
  }

  private async moveStock(
    client: PoolClient,
    skuId: string,
    fromLocationId: string,
    toLocationId: string,
    qty: number,
  ): Promise<void> {
    await this.lockStock(client, skuId, fromLocationId);
    await this.lockStock(client, skuId, toLocationId);
    const updated = await client.query(
      `UPDATE stock_balances
       SET qty = qty - $3
       WHERE sku_id = $1 AND location_id = $2 AND qty - $3 >= 0`,
      [skuId, fromLocationId, qty],
    );
    if (updated.rowCount !== 1) {
      throw new WmsError(
        HttpStatus.CONFLICT,
        'insufficient_source',
        'Недостаточно остатка в исходной локации. Движение не проведено.',
      );
    }
    await client.query(
      `INSERT INTO stock_balances (sku_id, location_id, qty)
       VALUES ($1, $2, $3)
       ON CONFLICT (sku_id, location_id)
       DO UPDATE SET qty = stock_balances.qty + EXCLUDED.qty`,
      [skuId, toLocationId, qty],
    );
    await this.moveLots(client, skuId, fromLocationId, toLocationId, qty);
  }

  private async moveLots(
    client: PoolClient,
    skuId: string,
    fromLocationId: string,
    toLocationId: string,
    qty: number,
  ): Promise<void> {
    const lots = await client.query<{
      id: string;
      lot_code: string;
      expires_on: Date | string | null;
      quality: string;
      qty: number;
    }>(
      `SELECT id, lot_code, expires_on, quality, qty
       FROM stock_lots
       WHERE sku_id = $1 AND location_id = $2 AND quality = 'good' AND qty > 0
       ORDER BY expires_on NULLS LAST, lot_code, id
       FOR UPDATE`,
      [skuId, fromLocationId],
    );
    if (lots.rowCount === 0) {
      return;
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
         VALUES ($1, $2, $3, $4, $5, 'good', $6)
         ON CONFLICT (sku_id, location_id, lot_code, quality)
         DO UPDATE SET qty = stock_lots.qty + EXCLUDED.qty`,
        [randomUUID(), skuId, toLocationId, lot.lot_code, lot.expires_on, take],
      );
      remaining -= take;
    }
  }

  private async loadRule(
    executor: { query: PoolClient['query'] },
    skuId: string,
  ): Promise<RuleRow | null> {
    const result = await executor.query<RuleRow>(
      `SELECT r.sku_id, s.code AS sku_code, r.mode, r.min_qty, r.target_qty, r.source_strategy
       FROM sku_replenishment_rules r
       JOIN skus s ON s.id = r.sku_id
       WHERE r.sku_id = $1`,
      [skuId],
    );
    return result.rows[0] ?? null;
  }

  private async lockTask(client: PoolClient, taskId: string): Promise<TaskRow | null> {
    await client.query(`SELECT id FROM replenishment_tasks WHERE id = $1 FOR UPDATE`, [taskId]);
    const result = await client.query<TaskRow>(
      `SELECT id, command_id, sku_id, mode, order_id, qty, source_location_id, target_location_id,
              status, exception_code, exception_message, result
       FROM replenishment_tasks WHERE id = $1`,
      [taskId],
    );
    return result.rows[0] ?? null;
  }

  private async openAssignedQty(
    client: PoolClient,
    skuId: string,
    orderId: string | null,
  ): Promise<number> {
    const result = orderId
      ? await client.query<{ qty: string | number }>(
          `SELECT COALESCE(SUM(qty), 0) AS qty
           FROM replenishment_tasks
           WHERE sku_id = $1 AND order_id = $2 AND status IN ('open', 'exception')`,
          [skuId, orderId],
        )
      : await client.query<{ qty: string | number }>(
          `SELECT COALESCE(SUM(qty), 0) AS qty
           FROM replenishment_tasks
           WHERE sku_id = $1 AND status IN ('open', 'exception')`,
          [skuId],
        );
    return Number(result.rows[0]?.qty ?? 0);
  }

  private async lockConfirmReservationState(client: PoolClient, skuId: string): Promise<void> {
    await client.query(`SELECT id FROM skus WHERE id = $1 FOR UPDATE`, [skuId]);
    await client.query(
      `SELECT b.location_id
       FROM stock_balances b
       JOIN locations l ON l.id = b.location_id
       WHERE b.sku_id = $1 AND l.kind = 'pick'
       ORDER BY b.location_id
       FOR UPDATE OF b`,
      [skuId],
    );
    await client.query(
      `SELECT b.location_id
       FROM stock_balances b
       JOIN locations l ON l.id = b.location_id
       WHERE b.sku_id = $1 AND l.kind = 'storage'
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

  private async assertConfirmKeepsLegacyStorageReservations(
    client: PoolClient,
    skuId: string,
    sourceLocationId: string,
    confirmQty: number,
  ): Promise<void> {
    const source = await this.loadLocation(client, sourceLocationId);
    if (!source || !isSourceLocationKind(source.kind)) {
      return;
    }
    const storageQty = await this.aggregateStorageQty(client, skuId);
    const legacyReservedQty = await this.legacyStorageReservedQty(client, skuId);
    if (storageQty - confirmQty < legacyReservedQty) {
      throw replenishmentConfirmBlockedByLegacyReservation();
    }
  }

  private async aggregateStorageQty(client: PoolClient, skuId: string): Promise<number> {
    const result = await client.query<{ qty: string | number }>(
      `SELECT COALESCE(SUM(b.qty), 0) AS qty
       FROM stock_balances b
       JOIN locations l ON l.id = b.location_id
       WHERE b.sku_id = $1 AND l.kind = 'storage'`,
      [skuId],
    );
    return Number(result.rows[0]?.qty ?? 0);
  }

  private async legacyStorageReservedQty(client: PoolClient, skuId: string): Promise<number> {
    const result = await client.query<{ qty: string | number }>(
      `SELECT COALESCE(SUM(sr.qty), 0) AS qty
       FROM stock_reservations sr
       WHERE sr.sku_id = $1
         AND sr.status = 'active'
         AND NOT EXISTS (
           SELECT 1
           FROM pick_reservations pr
           WHERE pr.order_id = sr.order_id
             AND pr.sku_id = sr.sku_id
             AND pr.status = 'active'
         )`,
      [skuId],
    );
    return Number(result.rows[0]?.qty ?? 0);
  }

  private async assertReverseKeepsActiveReservations(
    client: PoolClient,
    skuId: string,
    targetLocationId: string,
    sourceLocationId: string,
    reverseQty: number,
  ): Promise<void> {
    await client.query(`SELECT id FROM skus WHERE id = $1 FOR UPDATE`, [skuId]);
    await client.query(
      `SELECT b.location_id
       FROM stock_balances b
       JOIN locations l ON l.id = b.location_id
       WHERE b.sku_id = $1 AND l.kind = 'pick'
       ORDER BY b.location_id
       FOR UPDATE OF b`,
      [skuId],
    );
    await this.lockStock(client, skuId, targetLocationId);
    await this.lockStock(client, skuId, sourceLocationId);
    await client.query(
      `SELECT id FROM pick_reservations
       WHERE sku_id = $1 AND status = 'active'
       ORDER BY location_id, id
       FOR UPDATE`,
      [skuId],
    );
    const targetQty = await this.locationQty(client, skuId, targetLocationId);
    const reservedQty = await this.pickReservedQty(client, skuId, targetLocationId, null);
    const qtyAfterReverse = targetQty - reverseQty;
    if (qtyAfterReverse < reservedQty) {
      throw replenishmentReverseBlockedByReservation();
    }
  }

  private async pickReservedQty(
    client: PoolClient,
    skuId: string,
    locationId: string,
    excludeOrderId: string | null,
  ): Promise<number> {
    const result = excludeOrderId
      ? await client.query<{ qty: string | number }>(
          `SELECT COALESCE(SUM(qty), 0) AS qty
           FROM pick_reservations
           WHERE sku_id = $1 AND location_id = $2 AND status = 'active' AND order_id <> $3`,
          [skuId, locationId, excludeOrderId],
        )
      : await client.query<{ qty: string | number }>(
          `SELECT COALESCE(SUM(qty), 0) AS qty
           FROM pick_reservations
           WHERE sku_id = $1 AND location_id = $2 AND status = 'active'`,
          [skuId, locationId],
        );
    return Number(result.rows[0]?.qty ?? 0);
  }

  private async orderNeed(client: PoolClient, orderId: string, skuId: string): Promise<number> {
    const result = await client.query<{ requested_qty: number }>(
      `SELECT requested_qty FROM fbs_order_lines WHERE order_id = $1 AND sku_id = $2`,
      [orderId, skuId],
    );
    if (!result.rows[0]) {
      throw new WmsError(HttpStatus.NOT_FOUND, 'order_not_found', 'Заказ не найден');
    }
    return Number(result.rows[0].requested_qty);
  }

  private async locationQty(
    executor: { query: PoolClient['query'] },
    skuId: string,
    locationId: string,
  ): Promise<number> {
    const result = await executor.query<{ qty: number }>(
      `SELECT qty FROM stock_balances WHERE sku_id = $1 AND location_id = $2`,
      [skuId, locationId],
    );
    return result.rows[0] ? Number(result.rows[0].qty) : 0;
  }

  private async loadLocation(
    executor: { query: PoolClient['query'] },
    locationId: string,
  ): Promise<LocationStockRow | null> {
    const result = await executor.query<LocationStockRow>(
      `SELECT id AS location_id, code AS location_code, kind, zone, proximity, capacity, active, 0 AS qty
       FROM locations WHERE id = $1`,
      [locationId],
    );
    return result.rows[0] ?? null;
  }

  private async lockStock(client: PoolClient, skuId: string, locationId: string): Promise<void> {
    await client.query(
      `SELECT qty FROM stock_balances WHERE sku_id = $1 AND location_id = $2 FOR UPDATE`,
      [skuId, locationId],
    );
  }

  private async replayCommand(
    client: PoolClient,
    commandId: string,
    action: CommandRow['action'],
    taskId?: string,
  ): Promise<Record<string, unknown> | null> {
    const existing = await client.query<CommandRow>(
      `SELECT command_id, task_id, action, result FROM replenishment_commands WHERE command_id = $1`,
      [commandId],
    );
    const row = existing.rows[0];
    if (!row) {
      return null;
    }
    if (row.action !== action || (taskId && row.task_id !== taskId)) {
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
    const picking = await client.query(
      `SELECT 1 FROM picking_commands WHERE command_id = $1
       UNION ALL
       SELECT 1 FROM reserve_commands WHERE command_id = $1`,
      [commandId],
    );
    if (operation.rowCount || reservation.rowCount || picking.rowCount) {
      throw commandConflict();
    }
  }

  private async insertCommand(
    client: PoolClient,
    commandId: string,
    taskId: string,
    action: CommandRow['action'],
    result: Record<string, unknown>,
  ): Promise<void> {
    try {
      await client.query(
        `INSERT INTO replenishment_commands (command_id, task_id, action, result)
         VALUES ($1, $2, $3, $4::jsonb)`,
        [commandId, taskId, action, JSON.stringify(result)],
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

  private async insertOperation(
    client: PoolClient,
    input: {
      id: string;
      commandId: string;
      type: 'replenish' | 'replenish_reverse';
      skuId: string;
      qty: number;
      fromLocationId: string | null;
      toLocationId: string | null;
      taskId: string;
      reversesOperationId: string | null;
      result: Record<string, unknown>;
    },
  ): Promise<void> {
    try {
      await client.query(
        `INSERT INTO operations (
           id, command_id, type, shipment_id, sku_id, qty, from_location_id, to_location_id,
           operator_id, replenishment_task_id, reverses_operation_id, result
         ) VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)`,
        [
          input.id,
          input.commandId,
          input.type,
          input.skuId,
          input.qty,
          input.fromLocationId,
          input.toLocationId,
          SYNTHETIC.operatorId,
          input.taskId,
          input.reversesOperationId,
          JSON.stringify(input.result),
        ],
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

  private async toTaskDto(
    executor: { query: PoolClient['query'] },
    task: TaskRow,
  ): Promise<Record<string, unknown>> {
    const source = task.source_location_id
      ? await this.loadLocation(executor, task.source_location_id)
      : null;
    const target = task.target_location_id
      ? await this.loadLocation(executor, task.target_location_id)
      : null;
    return {
      id: task.id,
      commandId: task.command_id,
      mode: task.mode,
      orderId: task.order_id,
      qty: Number(task.qty),
      status: task.status,
      open: isOpenTaskStatus(task.status),
      sourceLocationCode: source?.location_code ?? null,
      targetLocationCode: target?.location_code ?? null,
      exceptionCode: task.exception_code,
      exceptionMessage: task.exception_message,
    };
  }
}
