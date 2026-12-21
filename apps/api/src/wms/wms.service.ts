import { HttpStatus, Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PoolClient } from 'pg';
import { DatabaseService } from '../db/database.service';
import { SYNTHETIC } from '../db/ids';
import { parseCommandId, parsePositiveInt } from './quantity';
import {
  commandConflict,
  invalidCommand,
  invalidQuantity,
  quantityMismatch,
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
      sku_code: string;
      sku_name: string;
      location_code: string;
      location_name: string;
      location_kind: string;
      qty: number;
    }>(
      `SELECT s.code AS sku_code, s.name AS sku_name,
              l.code AS location_code, l.name AS location_name, l.kind AS location_kind,
              COALESCE(b.qty, 0) AS qty
       FROM skus s
       CROSS JOIN locations l
       LEFT JOIN stock_balances b ON b.sku_id = s.id AND b.location_id = l.id
       ORDER BY l.code`,
    );
    return {
      items: result.rows.map((row) => ({
        skuCode: row.sku_code,
        skuName: row.sku_name,
        locationCode: row.location_code,
        locationName: row.location_name,
        locationKind: row.location_kind,
        qty: Number(row.qty),
      })),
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
