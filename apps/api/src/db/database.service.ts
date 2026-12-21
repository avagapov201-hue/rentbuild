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
       ADD CONSTRAINT locations_kind_check CHECK (kind IN ('receiving', 'storage', 'hold'))`,
    );
    await this.query(
      `INSERT INTO schema_migrations (id) VALUES ($1) ON CONFLICT (id) DO NOTHING`,
      ['001_inbound_stock_slice'],
    );
    await this.query(
      `INSERT INTO schema_migrations (id) VALUES ($1) ON CONFLICT (id) DO NOTHING`,
      ['002_test_order_reservation'],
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
      `INSERT INTO locations (id, warehouse_id, code, name, kind) VALUES
        ($1, $2, $3, $4, 'receiving'),
        ($5, $2, $6, $7, 'storage'),
        ($8, $2, $9, $10, 'hold')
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
  }

  async resetSyntheticState(): Promise<void> {
    assertDisposableTestDatabaseUrl(this.connectionString ?? process.env.DATABASE_URL);
    await this.query(
      'TRUNCATE stock_reservations, fbs_order_lines, fbs_orders, operations, stock_balances, inbound_shipments, locations, skus, operators, clients, warehouses RESTART IDENTITY CASCADE',
    );
    await this.seed();
  }
}
