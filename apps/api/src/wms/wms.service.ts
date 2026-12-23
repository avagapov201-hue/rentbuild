import { HttpStatus, Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PoolClient } from 'pg';
import { DatabaseService } from '../db/database.service';
import { SYNTHETIC } from '../db/ids';
import { allocatePickReservation, availableToReserve, isReservableLocationKind } from './availability';
import { parseCommandId, parsePositiveInt } from './quantity';
import {
  commandConflict,
  insufficientAvailable,
  invalidCommand,
  invalidQuantity,
  orderAlreadyReserved,
  quantityMismatch,
  reserveQtyMismatch,
  stockNotReservable,
  WmsError,
} from './wms.errors';

type ShipmentRow = {
  id: string;
  code: string;
  status: 'prepared' | 'received' | 'putaway_complete';
  expected_qty: number;
  received_qty: number | null;
  sku_id: string;
  sku_code: string;
  sku_name: string;
  receiving_location_id: string;
  receiving_location_code: string;
  receiving_location_name: string;
  target_location_id: string;
  target_location_code: string;
  target_location_name: string;
  warehouse_code: string;
  warehouse_name: string;
  client_code: string;
  client_name: string;
};

type OperationRow = {
  id: string;
  command_id: string;
  type: 'receive' | 'putaway';
  shipment_id: string;
  sku_id: string;
  qty: number;
  from_location_id: string | null;
  to_location_id: string | null;
  result: Record<string, unknown>;
  created_at: Date;
};

type OrderRow = {
  id: string;
  code: string;
  status: 'open' | 'reserved' | 'ready_to_pack';
  line_id: string;
  sku_id: string;
  sku_code: string;
  sku_name: string;
  requested_qty: number;
  reserved_qty: number;
  warehouse_code: string;
  warehouse_name: string;
  client_code: string;
  client_name: string;
};

type ReservationRow = {
  id: string;
  command_id: string;
  order_id: string;
  order_line_id: string;
  sku_id: string;
  qty: number;
  result: Record<string, unknown>;
  created_at: Date;
};

type SkuAvailability = {
  placedQty: number;
  reservedQty: number;
  availableQty: number;
  receivingQty: number;
  holdQty: number;
  storageQty: number;
  pickCells: Array<{
    locationId: string;
    locationCode: string;
    qty: number;
    reservedQty: number;
    availableQty: number;
  }>;
};

@Injectable()
export class WmsService {
  constructor(private readonly db: DatabaseService) {}

  async getCurrentShipment() {
    const shipment = await this.loadShipment(this.db.getPool(), SYNTHETIC.shipmentId);
    if (!shipment) {
      throw new WmsError(HttpStatus.NOT_FOUND, 'shipment_not_found', 'Тестовая поставка не найдена');
    }
    return {
      warehouse: { code: shipment.warehouse_code, name: shipment.warehouse_name },
      client: { code: shipment.client_code, name: shipment.client_name },
      operator: { code: SYNTHETIC.operatorCode, name: SYNTHETIC.operatorName },
      shipment: this.toShipmentDto(shipment),
    };
  }

  async getStock() {
    const result = await this.db.query<{
      sku_id: string;
      sku_code: string;
      sku_name: string;
      location_id: string;
      location_code: string;
      location_name: string;
      location_kind: string;
      qty: number;
    }>(
      `SELECT s.id AS sku_id, s.code AS sku_code, s.name AS sku_name,
              l.id AS location_id, l.code AS location_code, l.name AS location_name, l.kind AS location_kind,
              COALESCE(b.qty, 0) AS qty
       FROM skus s
       CROSS JOIN locations l
       LEFT JOIN stock_balances b ON b.sku_id = s.id AND b.location_id = l.id
       ORDER BY l.code`,
    );
    const reservedByLocation = await this.loadActivePickReservedByLocation(this.db.getPool());
    return {
      items: result.rows.map((row) => {
        const qty = Number(row.qty);
        const reservedQty = isReservableLocationKind(row.location_kind)
          ? (reservedByLocation.get(`${row.sku_id}:${row.location_id}`) ?? 0)
          : 0;
        return {
          skuCode: row.sku_code,
          skuName: row.sku_name,
          locationCode: row.location_code,
          locationName: row.location_name,
          locationKind: row.location_kind,
          qty,
          reservedQty,
          availableQty: isReservableLocationKind(row.location_kind)
            ? availableToReserve(qty, reservedQty)
            : 0,
        };
      }),
    };
  }

  async getCurrentOrder() {
    const order = await this.loadOrder(this.db.getPool(), SYNTHETIC.fbsOrderId);
    if (!order) {
      throw new WmsError(HttpStatus.NOT_FOUND, 'order_not_found', 'Тестовый заказ не найден');
    }
    const availability = await this.loadSkuAvailability(this.db.getPool(), order.sku_id);
    const reservation = await this.loadActiveReservation(this.db.getPool(), order.id);
    return {
      warehouse: { code: order.warehouse_code, name: order.warehouse_name },
      client: { code: order.client_code, name: order.client_name },
      operator: { code: SYNTHETIC.operatorCode, name: SYNTHETIC.operatorName },
      order: this.toOrderDto(order, availability, reservation),
    };
  }

  async getOperations() {
    const result = await this.db.query<{
      id: string;
      command_id: string;
      type: string;
      qty: number;
      sku_code: string;
      from_location_code: string | null;
      to_location_code: string | null;
      created_at: Date;
    }>(
      `SELECT o.id, o.command_id, o.type, o.qty, s.code AS sku_code,
              fl.code AS from_location_code, tl.code AS to_location_code, o.created_at
       FROM operations o
       JOIN skus s ON s.id = o.sku_id
       LEFT JOIN locations fl ON fl.id = o.from_location_id
       LEFT JOIN locations tl ON tl.id = o.to_location_id
       ORDER BY o.created_at ASC, o.id ASC`,
    );
    return {
      items: result.rows.map((row) => ({
        id: row.id,
        commandId: row.command_id,
        type: row.type,
        qty: Number(row.qty),
        skuCode: row.sku_code,
        fromLocationCode: row.from_location_code,
        toLocationCode: row.to_location_code,
        createdAt: row.created_at.toISOString(),
      })),
    };
  }

  async receive(shipmentId: string, body: { commandId?: unknown; actualQty?: unknown }) {
    const commandId = parseCommandId(body.commandId);
    if (!commandId) {
      throw invalidCommand();
    }
    const actualQty = parsePositiveInt(body.actualQty);
    if (actualQty === null) {
      throw invalidQuantity();
    }

    return this.db.withTransaction(async (client) => {
      const replay = await this.replayIfMatching(client, {
        commandId,
        type: 'receive',
        shipmentId,
        qty: actualQty,
      });
      if (replay) {
        return replay;
      }
      await this.assertCommandNotUsedByReplenishment(client, commandId);
      await this.assertCommandNotUsedByPicking(client, commandId);

      const shipment = await this.lockShipment(client, shipmentId);
      if (!shipment) {
        throw new WmsError(HttpStatus.NOT_FOUND, 'shipment_not_found', 'Поставка не найдена');
      }
      if (shipment.status !== 'prepared') {
        throw new WmsError(
          HttpStatus.CONFLICT,
          'shipment_not_prepared',
          'Поставка уже принята. Повторное подтверждение новой командой отклонено.',
        );
      }
      if (actualQty !== shipment.expected_qty) {
        throw quantityMismatch();
      }

      await this.addStock(client, shipment.sku_id, shipment.receiving_location_id, actualQty);
      await client.query(
        `UPDATE inbound_shipments
         SET status = 'received', received_qty = $2
         WHERE id = $1`,
        [shipment.id, actualQty],
      );

      const result = {
        commandId,
        type: 'receive' as const,
        shipmentId: shipment.id,
        shipmentCode: shipment.code,
        skuCode: shipment.sku_code,
        qty: actualQty,
        locationCode: shipment.receiving_location_code,
        status: 'received',
        replayed: false,
      };

      await this.insertOperation(client, {
        commandId,
        type: 'receive',
        shipmentId: shipment.id,
        skuId: shipment.sku_id,
        qty: actualQty,
        fromLocationId: null,
        toLocationId: shipment.receiving_location_id,
        result,
      });

      return result;
    });
  }

  async putaway(shipmentId: string, body: { commandId?: unknown; qty?: unknown }) {
    const commandId = parseCommandId(body.commandId);
    if (!commandId) {
      throw invalidCommand();
    }
    const qty = parsePositiveInt(body.qty);
    if (qty === null) {
      throw invalidQuantity();
    }

    return this.db.withTransaction(async (client) => {
      const replay = await this.replayIfMatching(client, {
        commandId,
        type: 'putaway',
        shipmentId,
        qty,
      });
      if (replay) {
        return replay;
      }
      await this.assertCommandNotUsedByReplenishment(client, commandId);
      await this.assertCommandNotUsedByPicking(client, commandId);

      const shipment = await this.lockShipment(client, shipmentId);
      if (!shipment) {
        throw new WmsError(HttpStatus.NOT_FOUND, 'shipment_not_found', 'Поставка не найдена');
      }
      if (shipment.status !== 'received' || shipment.received_qty === null) {
        throw new WmsError(
          HttpStatus.CONFLICT,
          'shipment_not_received',
          'Размещение доступно только после подтверждённой приёмки.',
        );
      }
      if (qty !== shipment.received_qty) {
        throw new WmsError(
          HttpStatus.CONFLICT,
          'putaway_qty_mismatch',
          'Количество размещения должно совпадать с принятым количеством.',
        );
      }

      const sourceQty = await this.lockStock(
        client,
        shipment.sku_id,
        shipment.receiving_location_id,
      );
      if (sourceQty < qty) {
        throw new WmsError(
          HttpStatus.CONFLICT,
          'insufficient_stock',
          'Недостаточно остатка в локации приёмки.',
        );
      }

      await this.addStock(client, shipment.sku_id, shipment.receiving_location_id, -qty);
      await this.addStock(client, shipment.sku_id, shipment.target_location_id, qty);
      await client.query(
        `INSERT INTO stock_lots (id, sku_id, location_id, lot_code, expires_on, quality, qty)
         VALUES ($1, $2, $3, $4, $5, 'good', $6)
         ON CONFLICT (sku_id, location_id, lot_code, quality)
         DO UPDATE SET qty = stock_lots.qty + EXCLUDED.qty`,
        [
          randomUUID(),
          shipment.sku_id,
          shipment.target_location_id,
          'LOT-INB-TEST',
          '2027-12-31',
          qty,
        ],
      );
      await client.query(
        `UPDATE inbound_shipments SET status = 'putaway_complete' WHERE id = $1`,
        [shipment.id],
      );

      const result = {
        commandId,
        type: 'putaway' as const,
        shipmentId: shipment.id,
        shipmentCode: shipment.code,
        skuCode: shipment.sku_code,
        qty,
        fromLocationCode: shipment.receiving_location_code,
        toLocationCode: shipment.target_location_code,
        status: 'putaway_complete',
        replayed: false,
      };

      await this.insertOperation(client, {
        commandId,
        type: 'putaway',
        shipmentId: shipment.id,
        skuId: shipment.sku_id,
        qty,
        fromLocationId: shipment.receiving_location_id,
        toLocationId: shipment.target_location_id,
        result,
      });

      return result;
    });
  }

  async reserve(orderId: string, body: { commandId?: unknown; qty?: unknown }) {
    const commandId = parseCommandId(body.commandId);
    if (!commandId) {
      throw invalidCommand();
    }
    const qty = parsePositiveInt(body.qty);
    if (qty === null) {
      throw invalidQuantity();
    }

    return this.db.withTransaction(async (client) => {
      const replay = await this.replayReservationIfMatching(client, {
        commandId,
        orderId,
        qty,
      });
      if (replay) {
        return replay;
      }

      const inboundReuse = await this.findOperation(client, commandId);
      if (inboundReuse) {
        throw commandConflict();
      }
      await this.assertCommandNotUsedByReplenishment(client, commandId);
      await this.assertCommandNotUsedByPicking(client, commandId);

      const lines = await this.lockOrderLines(client, orderId);
      if (lines.length === 0) {
        throw new WmsError(HttpStatus.NOT_FOUND, 'order_not_found', 'Заказ не найден');
      }
      if (lines.length > 1) {
        return this.reserveMultiLine(client, commandId, qty, lines);
      }

      const order = lines[0];
      await this.lockSkuAndPickState(client, order.sku_id);
      if (order.status !== 'open') {
        throw orderAlreadyReserved();
      }
      if (qty !== order.requested_qty) {
        throw reserveQtyMismatch();
      }

      const availability = await this.loadSkuAvailability(client, order.sku_id);
      if (
        availability.placedQty <= 0 &&
        (availability.receivingQty > 0 || availability.holdQty > 0 || availability.storageQty > 0)
      ) {
        throw stockNotReservable();
      }
      const allocations = allocatePickReservation(qty, availability.pickCells);
      if (!allocations) {
        throw insufficientAvailable();
      }

      await client.query(
        `UPDATE fbs_order_lines SET reserved_qty = $2 WHERE id = $1`,
        [order.line_id, qty],
      );
      await client.query(`UPDATE fbs_orders SET status = 'reserved' WHERE id = $1`, [order.id]);

      const remainingAvailable = availableToReserve(
        availability.placedQty,
        availability.reservedQty + qty,
      );
      const result = {
        commandId,
        type: 'reserve' as const,
        orderId: order.id,
        orderCode: order.code,
        skuCode: order.sku_code,
        requestedQty: order.requested_qty,
        qty,
        reservedQty: qty,
        availableQty: remainingAvailable,
        allocations: allocations.map((allocation) => ({
          locationCode: allocation.locationCode,
          qty: allocation.qty,
        })),
        status: 'reserved',
        replayed: false,
      };

      await this.insertReservation(client, {
        commandId,
        orderId: order.id,
        orderLineId: order.line_id,
        skuId: order.sku_id,
        qty,
        result,
      });
      await this.insertPickAllocations(client, {
        orderId: order.id,
        skuId: order.sku_id,
        allocations,
      });

      return result;
    });
  }

  private async loadShipment(
    executor: { query: PoolClient['query'] },
    shipmentId: string,
  ): Promise<ShipmentRow | null> {
    const result = await executor.query<ShipmentRow>(
      `SELECT sh.id, sh.code, sh.status, sh.expected_qty, sh.received_qty, sh.sku_id,
              sku.code AS sku_code, sku.name AS sku_name,
              rl.id AS receiving_location_id, rl.code AS receiving_location_code, rl.name AS receiving_location_name,
              tl.id AS target_location_id, tl.code AS target_location_code, tl.name AS target_location_name,
              w.code AS warehouse_code, w.name AS warehouse_name,
              c.code AS client_code, c.name AS client_name
       FROM inbound_shipments sh
       JOIN skus sku ON sku.id = sh.sku_id
       JOIN locations rl ON rl.id = sh.receiving_location_id
       JOIN locations tl ON tl.id = sh.target_location_id
       JOIN warehouses w ON w.id = sh.warehouse_id
       JOIN clients c ON c.id = sh.client_id
       WHERE sh.id = $1`,
      [shipmentId],
    );
    return result.rows[0] ?? null;
  }

  private async lockShipment(client: PoolClient, shipmentId: string): Promise<ShipmentRow | null> {
    await client.query(`SELECT id FROM inbound_shipments WHERE id = $1 FOR UPDATE`, [shipmentId]);
    return this.loadShipment(client, shipmentId);
  }

  private async assertCommandNotUsedByReplenishment(
    client: PoolClient,
    commandId: string,
  ): Promise<void> {
    const used = await client.query(`SELECT 1 FROM replenishment_commands WHERE command_id = $1`, [
      commandId,
    ]);
    if (used.rowCount) {
      throw commandConflict();
    }
  }

  private async findOperation(client: PoolClient, commandId: string): Promise<OperationRow | null> {
    const result = await client.query<OperationRow>(
      `SELECT id, command_id, type, shipment_id, sku_id, qty, from_location_id, to_location_id, result, created_at
       FROM operations WHERE command_id = $1`,
      [commandId],
    );
    return result.rows[0] ?? null;
  }

  private async replayIfMatching(
    client: PoolClient,
    expected: {
      commandId: string;
      type: 'receive' | 'putaway';
      shipmentId: string;
      qty: number;
    },
  ): Promise<Record<string, unknown> | null> {
    const reserved = await this.findReservation(client, expected.commandId);
    if (reserved) {
      throw commandConflict();
    }
    const existing = await this.findOperation(client, expected.commandId);
    if (!existing) {
      return null;
    }
    if (
      existing.type !== expected.type ||
      existing.shipment_id !== expected.shipmentId ||
      Number(existing.qty) !== expected.qty
    ) {
      throw commandConflict();
    }
    return { ...existing.result, replayed: true };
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

  private async insertOperation(
    client: PoolClient,
    input: {
      commandId: string;
      type: 'receive' | 'putaway';
      shipmentId: string;
      skuId: string;
      qty: number;
      fromLocationId: string | null;
      toLocationId: string | null;
      result: Record<string, unknown>;
    },
  ): Promise<void> {
    try {
      await client.query(
        `INSERT INTO operations (
           id, command_id, type, shipment_id, sku_id, qty, from_location_id, to_location_id, operator_id, result
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
        [
          randomUUID(),
          input.commandId,
          input.type,
          input.shipmentId,
          input.skuId,
          input.qty,
          input.fromLocationId,
          input.toLocationId,
          SYNTHETIC.operatorId,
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

  private async loadOrder(
    executor: { query: PoolClient['query'] },
    orderId: string,
  ): Promise<OrderRow | null> {
    const result = await executor.query<OrderRow>(
      `SELECT o.id, o.code, o.status, l.id AS line_id, l.sku_id, sku.code AS sku_code, sku.name AS sku_name,
              l.requested_qty, l.reserved_qty,
              w.code AS warehouse_code, w.name AS warehouse_name,
              c.code AS client_code, c.name AS client_name
       FROM fbs_orders o
       JOIN fbs_order_lines l ON l.order_id = o.id
       JOIN skus sku ON sku.id = l.sku_id
       JOIN warehouses w ON w.id = o.warehouse_id
       JOIN clients c ON c.id = o.client_id
       WHERE o.id = $1`,
      [orderId],
    );
    return result.rows[0] ?? null;
  }

  private async lockOrder(client: PoolClient, orderId: string): Promise<OrderRow | null> {
    await client.query(`SELECT id FROM fbs_orders WHERE id = $1 FOR UPDATE`, [orderId]);
    return this.loadOrder(client, orderId);
  }

  private async findReservation(
    executor: { query: PoolClient['query'] },
    commandId: string,
  ): Promise<ReservationRow | null> {
    const result = await executor.query<ReservationRow>(
      `SELECT id, command_id, order_id, order_line_id, sku_id, qty, result, created_at
       FROM stock_reservations WHERE command_id = $1`,
      [commandId],
    );
    return result.rows[0] ?? null;
  }

  private async replayReservationIfMatching(
    client: PoolClient,
    expected: { commandId: string; orderId: string; qty: number },
  ): Promise<Record<string, unknown> | null> {
    const reserved = await client.query<{ order_id: string; result: Record<string, unknown> }>(
      `SELECT order_id, result FROM reserve_commands WHERE command_id = $1`,
      [expected.commandId],
    );
    if (reserved.rows[0]) {
      const storedQty = Number((reserved.rows[0].result as { qty?: number }).qty);
      if (reserved.rows[0].order_id !== expected.orderId || storedQty !== expected.qty) {
        throw commandConflict();
      }
      return { ...reserved.rows[0].result, replayed: true };
    }
    const existing = await this.findReservation(client, expected.commandId);
    if (!existing) {
      return null;
    }
    if (existing.order_id !== expected.orderId || Number(existing.qty) !== expected.qty) {
      throw commandConflict();
    }
    return { ...existing.result, replayed: true };
  }

  private async lockOrderLines(client: PoolClient, orderId: string): Promise<OrderRow[]> {
    await client.query(`SELECT id FROM fbs_orders WHERE id = $1 FOR UPDATE`, [orderId]);
    const result = await client.query<OrderRow>(
      `SELECT o.id, o.code, o.status, l.id AS line_id, l.sku_id, sku.code AS sku_code, sku.name AS sku_name,
              l.requested_qty, l.reserved_qty,
              w.code AS warehouse_code, w.name AS warehouse_name,
              c.code AS client_code, c.name AS client_name
       FROM fbs_orders o
       JOIN fbs_order_lines l ON l.order_id = o.id
       JOIN skus sku ON sku.id = l.sku_id
       JOIN warehouses w ON w.id = o.warehouse_id
       JOIN clients c ON c.id = o.client_id
       WHERE o.id = $1
       ORDER BY sku.code`,
      [orderId],
    );
    return result.rows;
  }

  private async reserveMultiLine(
    client: PoolClient,
    commandId: string,
    qty: number,
    lines: OrderRow[],
  ): Promise<Record<string, unknown>> {
    const header = lines[0];
    if (header.status !== 'open') {
      throw orderAlreadyReserved();
    }
    const requestedTotal = lines.reduce((sum, line) => sum + Number(line.requested_qty), 0);
    if (qty !== requestedTotal) {
      throw reserveQtyMismatch();
    }

    const skuIds = [...new Set(lines.map((line) => line.sku_id))].sort();
    for (const skuId of skuIds) {
      await this.lockSkuAndPickState(client, skuId);
    }

    const lineResults: Array<Record<string, unknown>> = [];
    for (const [index, line] of lines.entries()) {
      const availability = await this.loadSkuAvailability(client, line.sku_id);
      if (
        availability.placedQty <= 0 &&
        (availability.receivingQty > 0 || availability.holdQty > 0 || availability.storageQty > 0)
      ) {
        throw stockNotReservable();
      }
      const allocations = allocatePickReservation(Number(line.requested_qty), availability.pickCells);
      if (!allocations) {
        throw insufficientAvailable();
      }
      await client.query(`UPDATE fbs_order_lines SET reserved_qty = $2 WHERE id = $1`, [
        line.line_id,
        Number(line.requested_qty),
      ]);
      const lineCommandId = `${commandId}#${index + 1}`;
      const lineResult = {
        commandId: lineCommandId,
        skuCode: line.sku_code,
        qty: Number(line.requested_qty),
        allocations: allocations.map((allocation) => ({
          locationCode: allocation.locationCode,
          qty: allocation.qty,
        })),
      };
      await this.insertReservation(client, {
        commandId: lineCommandId,
        orderId: line.id,
        orderLineId: line.line_id,
        skuId: line.sku_id,
        qty: Number(line.requested_qty),
        result: lineResult,
      });
      await this.insertPickAllocations(client, {
        orderId: line.id,
        skuId: line.sku_id,
        allocations,
      });
      lineResults.push(lineResult);
    }

    await client.query(`UPDATE fbs_orders SET status = 'reserved' WHERE id = $1`, [header.id]);
    const result = {
      commandId,
      type: 'reserve' as const,
      orderId: header.id,
      orderCode: header.code,
      qty,
      reservedQty: qty,
      lines: lineResults,
      status: 'reserved',
      replayed: false,
    };
    await client.query(
      `INSERT INTO reserve_commands (command_id, order_id, result) VALUES ($1, $2, $3::jsonb)`,
      [commandId, header.id, JSON.stringify(result)],
    );
    return result;
  }

  private async assertCommandNotUsedByPicking(client: PoolClient, commandId: string): Promise<void> {
    const used = await client.query(
      `SELECT 1 FROM picking_commands WHERE command_id = $1
       UNION ALL
       SELECT 1 FROM picking_tasks WHERE command_id = $1
       UNION ALL
       SELECT 1 FROM reserve_commands WHERE command_id = $1`,
      [commandId],
    );
    if (used.rowCount) {
      throw commandConflict();
    }
  }

  private async loadActivePickReservedByLocation(
    executor: { query: PoolClient['query'] },
  ): Promise<Map<string, number>> {
    const result = await executor.query<{ sku_id: string; location_id: string; qty: string | number }>(
      `SELECT sku_id, location_id, COALESCE(SUM(qty), 0) AS qty
       FROM pick_reservations
       WHERE status = 'active'
       GROUP BY sku_id, location_id`,
    );
    return new Map(
      result.rows.map((row) => [`${row.sku_id}:${row.location_id}`, Number(row.qty)]),
    );
  }

  private async lockSkuAndPickState(client: PoolClient, skuId: string): Promise<void> {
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
      `SELECT id FROM pick_reservations
       WHERE sku_id = $1 AND status = 'active'
       ORDER BY location_id, id
       FOR UPDATE`,
      [skuId],
    );
  }

  private async loadActiveReservation(
    executor: { query: PoolClient['query'] },
    orderId: string,
  ): Promise<ReservationRow | null> {
    const result = await executor.query<ReservationRow>(
      `SELECT id, command_id, order_id, order_line_id, sku_id, qty, result, created_at
       FROM stock_reservations
       WHERE order_id = $1 AND status = 'active'
       ORDER BY created_at ASC, id ASC
       LIMIT 1`,
      [orderId],
    );
    return result.rows[0] ?? null;
  }

  private async loadSkuAvailability(
    executor: { query: PoolClient['query'] },
    skuId: string,
  ): Promise<SkuAvailability> {
    const balances = await executor.query<{
      location_id: string;
      location_code: string;
      kind: string;
      active: boolean;
      compatible: boolean;
      priority: number | null;
      qty: number;
    }>(
      `SELECT l.id AS location_id, l.code AS location_code, l.kind, l.active,
              EXISTS (
                SELECT 1 FROM sku_pick_compat c WHERE c.sku_id = $1 AND c.location_id = l.id
              ) AS compatible,
              p.priority,
              COALESCE(b.qty, 0) AS qty
       FROM locations l
       LEFT JOIN stock_balances b ON b.location_id = l.id AND b.sku_id = $1
       LEFT JOIN sku_pick_priorities p ON p.location_id = l.id AND p.sku_id = $1
       ORDER BY p.priority NULLS LAST, l.code`,
      [skuId],
    );
    const reservedByLocation = await this.loadActivePickReservedByLocation(executor);
    let placedQty = 0;
    let reservedQty = 0;
    let availableQty = 0;
    let receivingQty = 0;
    let holdQty = 0;
    let storageQty = 0;
    const pickCells: SkuAvailability['pickCells'] = [];
    const eligiblePickRows = balances.rows
      .filter(
        (row) =>
          row.kind === 'pick' && row.active && row.compatible && row.priority !== null,
      )
      .sort((left, right) => Number(left.priority) - Number(right.priority));
    for (const row of balances.rows) {
      const qty = Number(row.qty);
      if (row.kind === 'pick') {
        const cellReserved = reservedByLocation.get(`${skuId}:${row.location_id}`) ?? 0;
        placedQty += qty;
        reservedQty += cellReserved;
      } else if (row.kind === 'receiving') {
        receivingQty += qty;
      } else if (row.kind === 'hold') {
        holdQty += qty;
      } else if (row.kind === 'storage') {
        storageQty += qty;
      }
    }
    for (const row of eligiblePickRows) {
      const qty = Number(row.qty);
      const cellReserved = reservedByLocation.get(`${skuId}:${row.location_id}`) ?? 0;
      const cellAvailable = availableToReserve(qty, cellReserved);
      availableQty += cellAvailable;
      pickCells.push({
        locationId: row.location_id,
        locationCode: row.location_code,
        qty,
        reservedQty: cellReserved,
        availableQty: cellAvailable,
      });
    }
    return {
      placedQty,
      reservedQty,
      availableQty,
      receivingQty,
      holdQty,
      storageQty,
      pickCells,
    };
  }

  private async insertReservation(
    client: PoolClient,
    input: {
      commandId: string;
      orderId: string;
      orderLineId: string;
      skuId: string;
      qty: number;
      result: Record<string, unknown>;
    },
  ): Promise<void> {
    try {
      await client.query(
        `INSERT INTO stock_reservations (
           id, command_id, order_id, order_line_id, sku_id, qty, operator_id, status, result
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8::jsonb)`,
        [
          randomUUID(),
          input.commandId,
          input.orderId,
          input.orderLineId,
          input.skuId,
          input.qty,
          SYNTHETIC.operatorId,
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

  private async insertPickAllocations(
    client: PoolClient,
    input: {
      orderId: string;
      skuId: string;
      allocations: Array<{ locationId: string; qty: number }>;
    },
  ): Promise<void> {
    for (const allocation of input.allocations) {
      try {
        await client.query(
          `INSERT INTO pick_reservations (id, order_id, sku_id, location_id, qty, status)
           VALUES ($1, $2, $3, $4, $5, 'active')`,
          [randomUUID(), input.orderId, input.skuId, allocation.locationId, allocation.qty],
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

  private toOrderDto(
    order: OrderRow,
    availability: SkuAvailability,
    reservation: ReservationRow | null,
  ) {
    return {
      id: order.id,
      code: order.code,
      status: order.status,
      line: {
        id: order.line_id,
        sku: { id: order.sku_id, code: order.sku_code, name: order.sku_name },
        requestedQty: Number(order.requested_qty),
        reservedQty: Number(order.reserved_qty),
      },
      reservation: reservation
        ? {
            commandId: reservation.command_id,
            qty: Number(reservation.qty),
            status: 'active',
          }
        : null,
      placedQty: availability.placedQty,
      availableQty: availability.availableQty,
    };
  }

  private toShipmentDto(shipment: ShipmentRow) {
    return {
      id: shipment.id,
      code: shipment.code,
      status: shipment.status,
      expectedQty: shipment.expected_qty,
      receivedQty: shipment.received_qty,
      sku: { id: shipment.sku_id, code: shipment.sku_code, name: shipment.sku_name },
      receivingLocation: {
        id: shipment.receiving_location_id,
        code: shipment.receiving_location_code,
        name: shipment.receiving_location_name,
      },
      targetLocation: {
        id: shipment.target_location_id,
        code: shipment.target_location_code,
        name: shipment.target_location_name,
      },
    };
  }
}
