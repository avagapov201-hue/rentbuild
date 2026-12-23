import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import { assertDisposableTestDatabaseUrl } from './disposable-database-url';
import { SCHEMA_SQL } from './schema';
import { SYNTHETIC } from './ids';

@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  private pool: Pool | null = null;
  private connectionString: string | null = null;

  async onModuleInit(): Promise<void> {
    await this.connect();
    await this.migrate();
    await this.seed();
  }

  async onModuleDestroy(): Promise<void> {
    await this.close();
  }

  getPool(): Pool {
    if (!this.pool) {
      throw new Error('Database pool is not initialized');
    }
    return this.pool;
  }

  async connect(): Promise<void> {
    if (this.pool) {
      return;
    }
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error('DATABASE_URL is required');
    }
    this.connectionString = connectionString;
    this.pool = new Pool({ connectionString });
    await this.pool.query('SELECT 1');
  }

  async close(): Promise<void> {
    if (!this.pool) {
      return;
    }
    await this.pool.end();
    this.pool = null;
    this.connectionString = null;
  }

  async query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[],
  ): Promise<QueryResult<T>> {
    return this.getPool().query<T>(text, params);
  }

  async withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.getPool().connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async migrate(): Promise<void> {
    await this.query(SCHEMA_SQL);
    await this.query(`ALTER TABLE locations DROP CONSTRAINT IF EXISTS locations_kind_check`);
    await this.query(
      `ALTER TABLE locations
       ADD CONSTRAINT locations_kind_check
       CHECK (kind IN ('receiving', 'storage', 'hold', 'pick', 'quarantine', 'pack'))`,
    );
    await this.query(`ALTER TABLE locations ADD COLUMN IF NOT EXISTS zone text`);
    await this.query(
      `ALTER TABLE locations ADD COLUMN IF NOT EXISTS proximity integer NOT NULL DEFAULT 100`,
    );
    await this.query(
      `ALTER TABLE locations ADD COLUMN IF NOT EXISTS capacity integer NOT NULL DEFAULT 0`,
    );
    await this.query(
      `ALTER TABLE locations ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true`,
    );
    await this.query(`ALTER TABLE operations ALTER COLUMN shipment_id DROP NOT NULL`);
    await this.query(`ALTER TABLE operations DROP CONSTRAINT IF EXISTS operations_type_check`);
    await this.query(
      `ALTER TABLE operations
       ADD CONSTRAINT operations_type_check
       CHECK (type IN ('receive', 'putaway', 'replenish', 'replenish_reverse', 'pick'))`,
    );
    await this.query(
      `ALTER TABLE operations ADD COLUMN IF NOT EXISTS replenishment_task_id uuid`,
    );
    await this.query(
      `ALTER TABLE operations ADD COLUMN IF NOT EXISTS reverses_operation_id uuid`,
    );
    await this.query(`DROP INDEX IF EXISTS replenishment_one_open_sku`);
    await this.query(`DROP INDEX IF EXISTS replenishment_one_open_order`);
    await this.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS operations_one_reverse
       ON operations (reverses_operation_id)
       WHERE reverses_operation_id IS NOT NULL`,
    );
    await this.query(
      `INSERT INTO schema_migrations (id) VALUES ($1) ON CONFLICT (id) DO NOTHING`,
      ['001_inbound_stock_slice'],
    );
    await this.query(
      `INSERT INTO schema_migrations (id) VALUES ($1) ON CONFLICT (id) DO NOTHING`,
      ['002_test_order_reservation'],
    );
    await this.query(
      `INSERT INTO schema_migrations (id) VALUES ($1) ON CONFLICT (id) DO NOTHING`,
      ['003_pick_cell_replenishment'],
    );
    await this.query(`ALTER TABLE fbs_orders DROP CONSTRAINT IF EXISTS fbs_orders_status_check`);
    await this.query(
      `ALTER TABLE fbs_orders
       ADD CONSTRAINT fbs_orders_status_check
       CHECK (status IN ('open', 'reserved', 'ready_to_pack'))`,
    );
    await this.query(
      `ALTER TABLE stock_reservations DROP CONSTRAINT IF EXISTS stock_reservations_status_check`,
    );
    await this.query(
      `ALTER TABLE stock_reservations
       ADD CONSTRAINT stock_reservations_status_check
       CHECK (status IN ('active', 'consumed'))`,
    );
    await this.query(
      `ALTER TABLE pick_reservations DROP CONSTRAINT IF EXISTS pick_reservations_status_check`,
    );
    await this.query(
      `ALTER TABLE pick_reservations
       ADD CONSTRAINT pick_reservations_status_check
       CHECK (status IN ('active', 'consumed'))`,
    );
    await this.query(
      `INSERT INTO schema_migrations (id) VALUES ($1) ON CONFLICT (id) DO NOTHING`,
      ['004_fbs_picking'],
    );
    await this.query(
      `ALTER TABLE picking_commands ADD COLUMN IF NOT EXISTS payload_fingerprint text`,
    );
    await this.query(
      `INSERT INTO schema_migrations (id) VALUES ($1) ON CONFLICT (id) DO NOTHING`,
      ['005_picking_command_fingerprint'],
    );
  }

  async seed(): Promise<void> {
    await this.query(
      `INSERT INTO warehouses (id, code, name) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO NOTHING`,
      [SYNTHETIC.warehouseId, SYNTHETIC.warehouseCode, SYNTHETIC.warehouseName],
    );
    await this.query(
      `INSERT INTO clients (id, code, name) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO NOTHING`,
      [SYNTHETIC.clientId, SYNTHETIC.clientCode, SYNTHETIC.clientName],
    );
    await this.query(
      `INSERT INTO operators (id, code, name) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO NOTHING`,
      [SYNTHETIC.operatorId, SYNTHETIC.operatorCode, SYNTHETIC.operatorName],
    );
    await this.query(
      `INSERT INTO skus (id, client_id, code, name) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO NOTHING`,
      [SYNTHETIC.skuId, SYNTHETIC.clientId, SYNTHETIC.skuCode, SYNTHETIC.skuName],
    );
    await this.query(
      `INSERT INTO skus (id, client_id, code, name) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO NOTHING`,
      [SYNTHETIC.sku2Id, SYNTHETIC.clientId, SYNTHETIC.sku2Code, SYNTHETIC.sku2Name],
    );
    await this.query(
      `INSERT INTO locations (
         id, warehouse_id, code, name, kind, zone, proximity, capacity, active
       ) VALUES
        ($1, $2, $3, $4, 'receiving', 'IN', 90, 0, true),
        ($5, $2, $6, $7, 'storage', 'ST', 20, 0, true),
        ($8, $2, $9, $10, 'hold', 'QH', 80, 0, true),
        ($11, $2, $12, $13, 'pick', 'PK', 5, 20, true),
        ($14, $2, $15, $16, 'pick', 'PK', 6, 20, true),
        ($17, $2, $18, $19, 'storage', 'ST', 8, 0, true),
        ($20, $2, $21, $22, 'quarantine', 'QH', 85, 0, true),
        ($23, $2, $24, $25, 'pick', 'PK', 7, 20, true),
        ($26, $2, $27, $28, 'pack', 'PK', 1, 0, true)
       ON CONFLICT (id) DO NOTHING`,
      [
        SYNTHETIC.receivingLocationId,
        SYNTHETIC.warehouseId,
        SYNTHETIC.receivingLocationCode,
        SYNTHETIC.receivingLocationName,
        SYNTHETIC.storageLocationId,
        SYNTHETIC.storageLocationCode,
        SYNTHETIC.storageLocationName,
        SYNTHETIC.holdLocationId,
        SYNTHETIC.holdLocationCode,
        SYNTHETIC.holdLocationName,
        SYNTHETIC.pickLocationAId,
        SYNTHETIC.pickLocationACode,
        SYNTHETIC.pickLocationAName,
        SYNTHETIC.pickLocationBId,
        SYNTHETIC.pickLocationBCode,
        SYNTHETIC.pickLocationBName,
        SYNTHETIC.storageLocationBId,
        SYNTHETIC.storageLocationBCode,
        SYNTHETIC.storageLocationBName,
        SYNTHETIC.quarantineLocationId,
        SYNTHETIC.quarantineLocationCode,
        SYNTHETIC.quarantineLocationName,
        SYNTHETIC.pickLocationCId,
        SYNTHETIC.pickLocationCCode,
        SYNTHETIC.pickLocationCName,
        SYNTHETIC.packLocationId,
        SYNTHETIC.packLocationCode,
        SYNTHETIC.packLocationName,
      ],
    );
    await this.query(
      `INSERT INTO inbound_shipments (
         id, warehouse_id, client_id, sku_id, receiving_location_id, target_location_id,
         code, status, expected_qty, received_qty
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'prepared', $8, NULL)
       ON CONFLICT (id) DO NOTHING`,
      [
        SYNTHETIC.shipmentId,
        SYNTHETIC.warehouseId,
        SYNTHETIC.clientId,
        SYNTHETIC.skuId,
        SYNTHETIC.receivingLocationId,
        SYNTHETIC.storageLocationId,
        SYNTHETIC.shipmentCode,
        SYNTHETIC.expectedQty,
      ],
    );
    await this.query(
      `INSERT INTO fbs_orders (id, warehouse_id, client_id, code, status)
       VALUES ($1, $2, $3, $4, 'open')
       ON CONFLICT (id) DO NOTHING`,
      [SYNTHETIC.fbsOrderId, SYNTHETIC.warehouseId, SYNTHETIC.clientId, SYNTHETIC.fbsOrderCode],
    );
    await this.query(
      `INSERT INTO fbs_order_lines (id, order_id, sku_id, requested_qty, reserved_qty)
       VALUES ($1, $2, $3, $4, 0)
       ON CONFLICT (id) DO NOTHING`,
      [SYNTHETIC.fbsOrderLineId, SYNTHETIC.fbsOrderId, SYNTHETIC.skuId, SYNTHETIC.fbsRequestedQty],
    );
    await this.query(
      `INSERT INTO fbs_orders (id, warehouse_id, client_id, code, status)
       VALUES ($1, $2, $3, $4, 'open')
       ON CONFLICT (id) DO NOTHING`,
      [
        SYNTHETIC.secondOrderId,
        SYNTHETIC.warehouseId,
        SYNTHETIC.clientId,
        SYNTHETIC.secondOrderCode,
      ],
    );
    await this.query(
      `INSERT INTO fbs_order_lines (id, order_id, sku_id, requested_qty, reserved_qty)
       VALUES ($1, $2, $3, $4, 0)
       ON CONFLICT (id) DO NOTHING`,
      [
        SYNTHETIC.secondOrderLineId,
        SYNTHETIC.secondOrderId,
        SYNTHETIC.skuId,
        SYNTHETIC.secondOrderRequestedQty,
      ],
    );
    await this.query(
      `INSERT INTO sku_replenishment_rules (sku_id, mode, min_qty, target_qty, source_strategy)
       VALUES ($1, 'below_min', $2, $3, 'fixed_priority')
       ON CONFLICT (sku_id) DO NOTHING`,
      [SYNTHETIC.skuId, SYNTHETIC.replenishmentMinQty, SYNTHETIC.replenishmentTargetQty],
    );
    await this.query(
      `INSERT INTO fbs_orders (id, warehouse_id, client_id, code, status)
       VALUES ($1, $2, $3, $4, 'open')
       ON CONFLICT (id) DO NOTHING`,
      [SYNTHETIC.pickOrderId, SYNTHETIC.warehouseId, SYNTHETIC.clientId, SYNTHETIC.pickOrderCode],
    );
    await this.query(
      `INSERT INTO fbs_order_lines (id, order_id, sku_id, requested_qty, reserved_qty)
       VALUES ($1, $2, $3, $4, 0), ($5, $2, $6, $7, 0)
       ON CONFLICT (id) DO NOTHING`,
      [
        SYNTHETIC.pickOrderLine1Id,
        SYNTHETIC.pickOrderId,
        SYNTHETIC.skuId,
        SYNTHETIC.pickOrderSku1Qty,
        SYNTHETIC.pickOrderLine2Id,
        SYNTHETIC.sku2Id,
        SYNTHETIC.pickOrderSku2Qty,
      ],
    );
    await this.query(
      `INSERT INTO sku_pick_priorities (sku_id, location_id, priority) VALUES
        ($1, $2, 1),
        ($1, $3, 2),
        ($1, $4, 3),
        ($5, $2, 1),
        ($5, $3, 2),
        ($5, $4, 3)
       ON CONFLICT (sku_id, location_id) DO NOTHING`,
      [
        SYNTHETIC.skuId,
        SYNTHETIC.pickLocationAId,
        SYNTHETIC.pickLocationBId,
        SYNTHETIC.pickLocationCId,
        SYNTHETIC.sku2Id,
      ],
    );
    await this.query(
      `INSERT INTO sku_source_priorities (sku_id, location_id, priority) VALUES
        ($1, $2, 1),
        ($1, $3, 2)
       ON CONFLICT (sku_id, location_id) DO NOTHING`,
      [SYNTHETIC.skuId, SYNTHETIC.storageLocationId, SYNTHETIC.storageLocationBId],
    );
    await this.query(
      `INSERT INTO sku_pick_compat (sku_id, location_id) VALUES
        ($1, $2),
        ($1, $3),
        ($1, $4),
        ($5, $2),
        ($5, $3),
        ($5, $4)
       ON CONFLICT (sku_id, location_id) DO NOTHING`,
      [
        SYNTHETIC.skuId,
        SYNTHETIC.pickLocationAId,
        SYNTHETIC.pickLocationBId,
        SYNTHETIC.pickLocationCId,
        SYNTHETIC.sku2Id,
      ],
    );
  }

  async resetSyntheticState(): Promise<void> {
    assertDisposableTestDatabaseUrl(this.connectionString ?? process.env.DATABASE_URL);
    await this.query(
      `TRUNCATE picking_commands, picking_tasks, reserve_commands, replenishment_commands, replenishment_tasks,
                pick_reservations, stock_lots, sku_pick_compat, sku_pick_priorities, sku_source_priorities,
                sku_replenishment_rules, stock_reservations, fbs_order_lines, fbs_orders, operations,
                stock_balances, inbound_shipments, locations, skus, operators, clients, warehouses
       RESTART IDENTITY CASCADE`,
    );
    await this.seed();
  }
}
